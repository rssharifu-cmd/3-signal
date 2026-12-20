/**
 * Sharflow — First-Party Tracking Pixel Shared Library
 *
 * Pure helpers for domain normalization, strict payload validation,
 * bot filtering, daily-rotating privacy-safe visitor hashing,
 * lightweight in-memory rate limiting, and idempotent daily aggregation.
 */

const crypto = require("crypto");
const { getEntitlements } = require("./plans");

const SITES_COLLECTION = "sites";
const EVENTS_COLLECTION = "events";
const DAILY_STATS_COLLECTION = "dailyStats";

const EVENT_RETENTION_DAYS = 90;
const EVENT_TTL_SECONDS = EVENT_RETENTION_DAYS * 86400;
const MAX_COLLECT_BODY_BYTES = 4096;
const MIN_HASH_SALT_LENGTH = 16;

// Designed so a single optional custom event type can be added later without breaking schema.
const ALLOWED_EVENT_TYPES = new Set(["pageview"]);
const ALLOWED_DEVICES = new Set(["mobile", "tablet", "desktop", "unknown"]);
const ALLOWED_SCREEN_BUCKETS = new Set(["<640", "640-1023", "1024-1439", "1440+", "unknown"]);
const ALLOWED_COLLECT_KEYS = new Set([
  "siteKey",
  "eventId",
  "type",
  "path",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "device",
  "lang",
  "screenBucket",
]);

/**
 * Required MongoDB indexes for Phase 1 collections.
 * Exported declaratively; runtime handlers do not mutate production indexes.
 */
const PIXEL_INDEX_SPECS = {
  [SITES_COLLECTION]: [
    { key: { siteKey: 1 }, name: "sites_siteKey_unique", unique: true },
    { key: { ownerId: 1, domain: 1 }, name: "sites_owner_domain_unique", unique: true },
  ],
  [EVENTS_COLLECTION]: [
    { key: { siteId: 1, eventId: 1 }, name: "events_site_eventId_unique", unique: true },
    { key: { siteId: 1, date: 1 }, name: "events_site_date" },
    {
      key: { createdAt: 1 },
      name: "events_createdAt_ttl_90d",
      expireAfterSeconds: EVENT_TTL_SECONDS,
    },
  ],
  [DAILY_STATS_COLLECTION]: [
    { key: { siteId: 1, date: 1 }, name: "dailyStats_site_date_unique", unique: true },
  ],
};

// Known bots, crawlers, link-preview fetchers, monitoring probes, and headless clients.
const BOT_UA_PATTERN = new RegExp(
  [
    "\\bbot\\b",
    "\\bcrawl",
    "\\bspider",
    "\\bslurp\\b",
    "bingpreview",
    "mediapartners-google",
    "adsbot-google",
    "lighthouse",
    "pagespeed",
    "gtmetrix",
    "pingdom",
    "uptimerobot",
    "statuscake",
    "headlesschrome",
    "phantomjs",
    "playwright",
    "puppeteer",
    "selenium",
    "curl/",
    "wget/",
    "python-requests",
    "python-urllib",
    "aiohttp",
    "httpx/",
    "axios/",
    "node-fetch",
    "undici",
    "go-http-client",
    "java/",
    "libwww-perl",
    "scrapy",
    "facebookexternalhit",
    "twitterbot",
    "linkedinbot",
    "whatsapp",
    "telegrambot",
    "discordbot",
    "slackbot",
    "applebot",
    "semrush",
    "ahrefs",
    "mj12bot",
    "dotbot",
    "yandex",
    "baiduspider",
    "duckduckbot",
    "petalbot",
    "bytespider",
    "claudebot",
    "gptbot",
    "oai-searchbot",
    "ccbot",
    "perplexitybot",
  ].join("|"),
  "i"
);

const DOMAIN_LABEL_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SITE_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const EVENT_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;
const LANG_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function stripControlChars(str) {
  return str.replace(/[\u0000-\u001F\u007F]/g, "");
}

/**
 * Normalizes a customer-supplied domain (e.g. "https://www.Example.com/shop?a=1" -> "example.com").
 * Rejects invalid hostnames, wildcards, IP literals, localhost, and non-HTTP schemes.
 */
function normalizeDomain(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 253 || /\s/.test(trimmed) || trimmed.includes("*") || trimmed.includes("@")) {
    return null;
  }

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    if (!/^https?:\/\//i.test(candidate)) return null;
  } else if (candidate.includes("://")) {
    return null;
  } else {
    candidate = `https://${candidate}`;
  }

  let hostname;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    hostname = parsed.hostname;
  } catch {
    return null;
  }

  hostname = hostname.toLowerCase().replace(/\.$/, "");
  if (hostname.startsWith("www.")) {
    hostname = hostname.slice(4);
  }
  if (!hostname || hostname.length > 253) return null;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return null;
  if (IPV4_PATTERN.test(hostname) || hostname.includes(":")) return null;
  if (!DOMAIN_LABEL_PATTERN.test(hostname)) return null;

  const tld = hostname.split(".").pop();
  if (!tld || tld.length < 2 || /^\d+$/.test(tld)) return null;

  return hostname;
}

function generateSiteKey() {
  return crypto.randomBytes(16).toString("base64url");
}

function isValidSiteKey(raw) {
  return typeof raw === "string" && SITE_KEY_PATTERN.test(raw);
}

/**
 * Extracts hostname from Origin (preferred) or Referer header.
 */
function extractRequestOriginHost(headers = {}) {
  const originRaw = typeof headers.origin === "string" ? headers.origin.trim() : "";
  const refererRaw = typeof headers.referer === "string" ? headers.referer.trim() : "";
  const source = originRaw && originRaw !== "null" ? originRaw : refererRaw;
  if (!source) return null;
  try {
    const parsed = new URL(source);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return host || null;
  } catch {
    return null;
  }
}

/**
 * Checks whether a request Origin/Referer host is permitted for a site's registered domain.
 * Allows exact domain, "www." prefix, and subdomains of the registered domain.
 * Rejects suffix/prefix lookalikes such as "evil-example.com" or "example.com.evil.com".
 */
function isDomainAllowedForSite(requestHost, siteDomain) {
  if (typeof requestHost !== "string" || typeof siteDomain !== "string") return false;
  const host = requestHost.trim().toLowerCase().replace(/\.$/, "");
  const base = siteDomain.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (!host || !base) return false;
  return host === base || host.endsWith(`.${base}`);
}

function sanitizePath(raw) {
  if (typeof raw !== "string") return null;
  if (raw.length > 512) return null;
  const cleaned = stripControlChars(raw).trim();
  const withoutQuery = cleaned.split("?")[0].split("#")[0].trim();
  if (!withoutQuery) return "/";
  const normalized = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
  return normalized.slice(0, 256);
}

function sanitizeReferrer(raw) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string" || raw.length > 512) return null;
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned) return "";
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    // Strip query string and hash so identifying parameters are never stored.
    return `${parsed.origin}${parsed.pathname}`.slice(0, 256);
  } catch {
    return "";
  }
}

function sanitizeShortText(raw, maxLen = 100) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string" || raw.length > maxLen) return null;
  return stripControlChars(raw).trim();
}

/**
 * Validates and sanitizes an incoming /api/collect payload.
 * Rejects unknown keys, invalid types, operator objects, and oversized inputs.
 */
function validateCollectPayload(input) {
  let payload = input;
  if (Buffer.isBuffer(input)) {
    if (input.length > MAX_COLLECT_BODY_BYTES) {
      return { ok: false, error: "payload_too_large" };
    }
    try {
      payload = JSON.parse(input.toString("utf8"));
    } catch {
      return { ok: false, error: "invalid_json" };
    }
  } else if (typeof input === "string") {
    if (Buffer.byteLength(input, "utf8") > MAX_COLLECT_BODY_BYTES) {
      return { ok: false, error: "payload_too_large" };
    }
    try {
      payload = JSON.parse(input);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "invalid_payload" };
  }

  const keys = Object.keys(payload);
  for (const key of keys) {
    if (!ALLOWED_COLLECT_KEYS.has(key)) {
      return { ok: false, error: "unknown_field" };
    }
  }

  const serializedSize = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (serializedSize > MAX_COLLECT_BODY_BYTES) {
    return { ok: false, error: "payload_too_large" };
  }

  if (!isValidSiteKey(payload.siteKey)) {
    return { ok: false, error: "invalid_site_key" };
  }
  if (typeof payload.eventId !== "string" || !EVENT_ID_PATTERN.test(payload.eventId)) {
    return { ok: false, error: "invalid_event_id" };
  }

  const type = payload.type === undefined ? "pageview" : payload.type;
  if (typeof type !== "string" || !ALLOWED_EVENT_TYPES.has(type)) {
    return { ok: false, error: "unsupported_event_type" };
  }

  const path = sanitizePath(payload.path);
  if (path === null) {
    return { ok: false, error: "invalid_path" };
  }

  const referrer = sanitizeReferrer(payload.referrer);
  if (referrer === null) {
    return { ok: false, error: "invalid_referrer" };
  }

  const utm_source = sanitizeShortText(payload.utm_source, 100);
  const utm_medium = sanitizeShortText(payload.utm_medium, 100);
  const utm_campaign = sanitizeShortText(payload.utm_campaign, 100);
  if (utm_source === null || utm_medium === null || utm_campaign === null) {
    return { ok: false, error: "invalid_utm" };
  }

  const device = payload.device === undefined || payload.device === "" ? "unknown" : payload.device;
  if (typeof device !== "string" || !ALLOWED_DEVICES.has(device)) {
    return { ok: false, error: "invalid_device" };
  }

  const screenBucket =
    payload.screenBucket === undefined || payload.screenBucket === "" ? "unknown" : payload.screenBucket;
  if (typeof screenBucket !== "string" || !ALLOWED_SCREEN_BUCKETS.has(screenBucket)) {
    return { ok: false, error: "invalid_screen_bucket" };
  }

  let lang = "";
  if (payload.lang !== undefined && payload.lang !== null && payload.lang !== "") {
    if (typeof payload.lang !== "string" || !LANG_PATTERN.test(payload.lang.trim())) {
      return { ok: false, error: "invalid_lang" };
    }
    lang = payload.lang.trim();
  }

  return {
    ok: true,
    event: {
      siteKey: payload.siteKey,
      eventId: payload.eventId,
      type,
      path,
      referrer,
      utm_source,
      utm_medium,
      utm_campaign,
      device,
      lang,
      screenBucket,
    },
  };
}

function isBotUserAgent(userAgent) {
  if (typeof userAgent !== "string") return true;
  const trimmed = userAgent.trim();
  if (!trimmed || trimmed.length < 8) return true;
  return BOT_UA_PATTERN.test(trimmed);
}

function getClientIp(req) {
  const fwd = req?.headers?.["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    const first = fwd.split(",")[0].trim();
    if (first) return first;
  }
  const realIp = req?.headers?.["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  if (typeof req?.socket?.remoteAddress === "string" && req.socket.remoteAddress.trim()) {
    return req.socket.remoteAddress.trim();
  }
  return "unknown";
}

function resolveHashSalt() {
  const raw = typeof process.env.PIXEL_HASH_SALT === "string" ? process.env.PIXEL_HASH_SALT.trim() : "";
  if (raw.length < MIN_HASH_SALT_LENGTH) {
    return null;
  }
  return raw;
}

/**
 * Computes a daily-rotating HMAC visitor hash.
 * Raw IP addresses and full user agents are never persisted.
 */
function computeVisitorHash({ siteKey, ip, userAgent, dayKey, salt }) {
  if (!salt || typeof salt !== "string") {
    throw new Error("PIXEL_HASH_SALT is required for visitor hashing");
  }
  const daySalt = crypto.createHmac("sha256", salt).update(String(dayKey)).digest("hex");
  return crypto
    .createHmac("sha256", daySalt)
    .update(`${siteKey}\n${ip || "unknown"}\n${userAgent || ""}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Ephemeral bucket key for in-memory rate limiting (never persisted).
 */
function computeRateLimitKey({ siteKey, ip, salt }) {
  const key = salt || "rate-limit-ephemeral";
  return `${siteKey}:${crypto.createHmac("sha256", key).update(ip || "unknown").digest("hex").slice(0, 16)}`;
}

/**
 * Deterministic event _id for deduplication across both MongoDB and mock tests.
 */
function makeEventDocId(siteId, eventId) {
  return crypto.createHash("sha256").update(`${String(siteId)}:${eventId}`).digest("hex").slice(0, 32);
}

function normalizeTimezone(tz) {
  if (typeof tz !== "string" || !tz.trim()) return "UTC";
  const candidate = tz.trim();
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate }).format(new Date(0));
    return candidate;
  } catch {
    return "UTC";
  }
}

function dateInTimezone(date, timezone = "UTC") {
  const d = date instanceof Date ? date : new Date(date);
  const safeTz = normalizeTimezone(timezone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  return `${year}-${month}-${day}`;
}

/**
 * Lightweight bounded in-memory fixed-window rate limiter.
 * Trade-off: zero DB writes per pageview, scoped per serverless instance and resets on cold start.
 */
function createMemoryRateLimiter({ windowMs = 60_000, maxKeys = 5000 } = {}) {
  const buckets = new Map();

  function prune(nowMs) {
    if (buckets.size < maxKeys) return;
    for (const [key, entry] of buckets) {
      if (entry.resetAt <= nowMs) {
        buckets.delete(key);
      }
      if (buckets.size < maxKeys) return;
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  return {
    allow(key, limit, nowMs = Date.now()) {
      const existing = buckets.get(key);
      if (!existing || existing.resetAt <= nowMs) {
        prune(nowMs);
        buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
        return { allowed: true, remaining: Math.max(0, limit - 1) };
      }
      if (existing.count >= limit) {
        return { allowed: false, remaining: 0, retryAfterMs: Math.max(0, existing.resetAt - nowMs) };
      }
      existing.count += 1;
      return { allowed: true, remaining: Math.max(0, limit - existing.count) };
    },
    size() {
      return buckets.size;
    },
    clear() {
      buckets.clear();
    },
  };
}

function extractTrafficSource(event, siteDomain) {
  if (event.utm_source && typeof event.utm_source === "string" && event.utm_source.trim()) {
    return event.utm_source.trim().toLowerCase().slice(0, 64);
  }
  if (event.referrer && typeof event.referrer === "string" && event.referrer.trim()) {
    try {
      const host = new URL(event.referrer).hostname.toLowerCase().replace(/\.$/, "");
      if (siteDomain && isDomainAllowedForSite(host, siteDomain)) {
        return "Direct";
      }
      return host.replace(/^www\./, "") || "Direct";
    } catch {
      return "Direct";
    }
  }
  return "Direct";
}

function sortBreakdownEntries(map, keyName, limit = 10) {
  return [...map.entries()]
    .map(([key, bucket]) => ({
      [keyName]: key,
      pageviews: bucket.pageviews,
      visitors: bucket.visitors.size,
    }))
    .sort((a, b) => b.pageviews - a.pageviews || String(a[keyName]).localeCompare(String(b[keyName])))
    .slice(0, limit);
}

/**
 * Aggregates raw events for a single site and day (YYYY-MM-DD) into dailyStats.
 * Fully idempotent: computes totals from raw events and upserts with $set (never $inc).
 */
async function aggregateDailyStats({ db, site, date, now = new Date() }) {
  if (!db || !site || !site._id || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Invalid arguments for aggregateDailyStats");
  }

  const siteId = String(site._id);
  const events = await db.collection(EVENTS_COLLECTION).find({ siteId, date }).toArray();

  const visitorSet = new Set();
  const pageMap = new Map();
  const sourceMap = new Map();
  const utmMap = new Map();
  const deviceSplit = { mobile: 0, tablet: 0, desktop: 0, unknown: 0 };

  for (const ev of events) {
    if (ev.type && ev.type !== "pageview") continue;
    const visitor = ev.visitorHash || "";
    if (visitor) visitorSet.add(visitor);

    const pagePath = typeof ev.path === "string" && ev.path ? ev.path : "/";
    const pageBucket = pageMap.get(pagePath) || { pageviews: 0, visitors: new Set() };
    pageBucket.pageviews += 1;
    if (visitor) pageBucket.visitors.add(visitor);
    pageMap.set(pagePath, pageBucket);

    const source = extractTrafficSource(ev, site.domain);
    const sourceBucket = sourceMap.get(source) || { pageviews: 0, visitors: new Set() };
    sourceBucket.pageviews += 1;
    if (visitor) sourceBucket.visitors.add(visitor);
    sourceMap.set(source, sourceBucket);

    const utmSource = typeof ev.utm_source === "string" ? ev.utm_source.trim().toLowerCase() : "";
    const utmMedium = typeof ev.utm_medium === "string" ? ev.utm_medium.trim().toLowerCase() : "";
    const utmCampaign = typeof ev.utm_campaign === "string" ? ev.utm_campaign.trim().toLowerCase() : "";
    if (utmSource || utmMedium || utmCampaign) {
      const utmKey = `${utmSource}\t${utmMedium}\t${utmCampaign}`;
      const utmBucket = utmMap.get(utmKey) || {
        utm_source: utmSource,
        utm_medium: utmMedium,
        utm_campaign: utmCampaign,
        pageviews: 0,
        visitors: new Set(),
      };
      utmBucket.pageviews += 1;
      if (visitor) utmBucket.visitors.add(visitor);
      utmMap.set(utmKey, utmBucket);
    }

    const device = ALLOWED_DEVICES.has(ev.device) ? ev.device : "unknown";
    deviceSplit[device] += 1;
  }

  const utmBreakdown = [...utmMap.values()]
    .map((bucket) => ({
      utm_source: bucket.utm_source,
      utm_medium: bucket.utm_medium,
      utm_campaign: bucket.utm_campaign,
      pageviews: bucket.pageviews,
      visitors: bucket.visitors.size,
    }))
    .sort(
      (a, b) =>
        b.pageviews - a.pageviews ||
        a.utm_source.localeCompare(b.utm_source) ||
        a.utm_medium.localeCompare(b.utm_medium) ||
        a.utm_campaign.localeCompare(b.utm_campaign)
    )
    .slice(0, 10);

  const statsDoc = {
    _id: `${siteId}:${date}`,
    siteId,
    domain: site.domain,
    date,
    timezone: normalizeTimezone(site.timezone),
    pageviews: events.filter((e) => !e.type || e.type === "pageview").length,
    visitors: visitorSet.size,
    topPages: sortBreakdownEntries(pageMap, "path", 10),
    topSources: sortBreakdownEntries(sourceMap, "source", 10),
    utmBreakdown,
    deviceSplit,
    aggregatedAt: now,
  };

  await db.collection(DAILY_STATS_COLLECTION).updateOne(
    { _id: statsDoc._id },
    {
      $set: {
        siteId: statsDoc.siteId,
        domain: statsDoc.domain,
        date: statsDoc.date,
        timezone: statsDoc.timezone,
        pageviews: statsDoc.pageviews,
        visitors: statsDoc.visitors,
        topPages: statsDoc.topPages,
        topSources: statsDoc.topSources,
        utmBreakdown: statsDoc.utmBreakdown,
        deviceSplit: statsDoc.deviceSplit,
        aggregatedAt: statsDoc.aggregatedAt,
      },
    },
    { upsert: true }
  );

  return statsDoc;
}

/**
 * Proposed default site limits per plan (subject to user confirmation).
 * When PLANS_ENFORCED !== "true" or user is admin, returns null (unlimited).
 */
function getSiteLimit(user, options = {}) {
  const ent = getEntitlements(user, options);
  if (!ent.enforced || ent.status === "admin") return null;
  if (ent.status === "expired") return 0;
  if (ent.planKey === "analytics") return 1;
  return 5;
}

function buildSnippet(siteKey, baseUrl = process.env.APP_URL || "https://sharflow.online") {
  let cleanBase = "https://sharflow.online";
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      cleanBase = parsed.origin;
    }
  } catch {
    cleanBase = "https://sharflow.online";
  }
  return `<script defer src="${cleanBase}/t.js" data-site-key="${siteKey}"></script>`;
}

module.exports = {
  SITES_COLLECTION,
  EVENTS_COLLECTION,
  DAILY_STATS_COLLECTION,
  EVENT_RETENTION_DAYS,
  EVENT_TTL_SECONDS,
  MAX_COLLECT_BODY_BYTES,
  MIN_HASH_SALT_LENGTH,
  ALLOWED_EVENT_TYPES,
  ALLOWED_DEVICES,
  ALLOWED_SCREEN_BUCKETS,
  ALLOWED_COLLECT_KEYS,
  PIXEL_INDEX_SPECS,
  normalizeDomain,
  generateSiteKey,
  isValidSiteKey,
  extractRequestOriginHost,
  isDomainAllowedForSite,
  sanitizePath,
  sanitizeReferrer,
  validateCollectPayload,
  isBotUserAgent,
  getClientIp,
  resolveHashSalt,
  computeVisitorHash,
  computeRateLimitKey,
  makeEventDocId,
  normalizeTimezone,
  dateInTimezone,
  createMemoryRateLimiter,
  extractTrafficSource,
  aggregateDailyStats,
  getSiteLimit,
  buildSnippet,
};

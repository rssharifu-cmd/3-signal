/**
 * Sharflow — Public First-Party Tracking Pixel Ingestion Endpoint
 *
 * Accepts cookieless pageview beacons from customer domains.
 * Uses permissive CORS (without credentials) rather than authMiddleware.cors().
 */

const { getDb } = require("./_lib/db");
const {
  SITES_COLLECTION,
  EVENTS_COLLECTION,
  MAX_COLLECT_BODY_BYTES,
  extractRequestOriginHost,
  isDomainAllowedForSite,
  validateCollectPayload,
  isBotUserAgent,
  getClientIp,
  resolveHashSalt,
  computeVisitorHash,
  computeRateLimitKey,
  makeEventDocId,
  dateInTimezone,
  createMemoryRateLimiter,
} = require("./_lib/pixel");

// Per-instance in-memory rate limiting (zero DB writes per pageview).
// Trade-off: resets on cold start and is scoped per serverless container.
const PER_VISITOR_LIMIT = 60;
const PER_SITE_LIMIT = 2000;
const rateLimiter = createMemoryRateLimiter({ windowMs: 60_000, maxKeys: 5000 });

function setCollectCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");
}

function readRawStreamBody(req) {
  return new Promise((resolve, reject) => {
    if (!req || typeof req.on !== "function") {
      resolve(req?.body);
      return;
    }
    const chunks = [];
    let total = 0;
    let done = false;

    req.on("data", (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_COLLECT_BODY_BYTES) {
        done = true;
        reject(Object.assign(new Error("payload_too_large"), { code: "PAYLOAD_TOO_LARGE" }));
        if (typeof req.destroy === "function") req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

async function getIncomingPayload(req) {
  if (typeof req.rawBody === "string" && req.rawBody.length > 0) {
    return req.rawBody;
  }
  if (req.body !== undefined && req.body !== null) {
    // When Express receives an empty body it may set req.body to {}.
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body) && Object.keys(req.body).length > 0) {
      return req.body;
    }
    if (typeof req.body === "string" || Buffer.isBuffer(req.body)) {
      return req.body;
    }
  }
  return readRawStreamBody(req);
}

async function handler(req, res) {
  setCollectCors(res);

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  let rawBody;
  try {
    rawBody = await getIncomingPayload(req);
  } catch (err) {
    if (err?.code === "PAYLOAD_TOO_LARGE") {
      return res.status(400).json({ error: "payload_too_large" });
    }
    return res.status(400).json({ error: "invalid_payload" });
  }

  const validation = validateCollectPayload(rawBody);
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }
  const event = validation.event;

  // Drop empty/missing user agents and known bots silently without DB writes.
  const userAgent = typeof req.headers?.["user-agent"] === "string" ? req.headers["user-agent"] : "";
  if (isBotUserAgent(userAgent)) {
    return res.status(204).end();
  }

  // Require Origin or Referer host to verify domain binding before accepting events.
  const originHost = extractRequestOriginHost(req.headers);
  if (!originHost) {
    return res.status(403).json({ error: "missing_origin" });
  }

  // Fail closed if visitor hash salt is missing or too short.
  const salt = resolveHashSalt();
  if (!salt) {
    console.warn("[collect] PIXEL_HASH_SALT is not configured (minimum 16 chars required).");
    return res.status(503).json({ error: "collection_unavailable" });
  }

  // Lightweight per-instance rate limiting before database access.
  const clientIp = getClientIp(req);
  const visitorBucketKey = computeRateLimitKey({ siteKey: event.siteKey, ip: clientIp, salt });
  const visitorLimit = rateLimiter.allow(`v:${visitorBucketKey}`, PER_VISITOR_LIMIT);
  const siteLimit = rateLimiter.allow(`s:${event.siteKey}`, PER_SITE_LIMIT);
  if (!visitorLimit.allowed || !siteLimit.allowed) {
    return res.status(429).json({ error: "rate_limited" });
  }

  try {
    const db = await getDb();
    const site = await db.collection(SITES_COLLECTION).findOne({ siteKey: event.siteKey });
    if (!site) {
      return res.status(404).json({ error: "unknown_site" });
    }
    if (site.status === "disabled") {
      return res.status(403).json({ error: "site_disabled" });
    }
    if (!isDomainAllowedForSite(originHost, site.domain)) {
      return res.status(403).json({ error: "domain_mismatch" });
    }

    const now = new Date();
    const dayKey = dateInTimezone(now, site.timezone);
    const visitorHash = computeVisitorHash({
      siteKey: event.siteKey,
      ip: clientIp,
      userAgent,
      dayKey,
      salt,
    });
    const docId = makeEventDocId(site._id, event.eventId);

    const eventDoc = {
      _id: docId,
      siteId: String(site._id),
      eventId: event.eventId,
      type: event.type,
      date: dayKey,
      path: event.path,
      referrer: event.referrer,
      utm_source: event.utm_source,
      utm_medium: event.utm_medium,
      utm_campaign: event.utm_campaign,
      device: event.device,
      lang: event.lang,
      screenBucket: event.screenBucket,
      visitorHash,
      createdAt: now,
    };

    try {
      await db.collection(EVENTS_COLLECTION).insertOne(eventDoc);
    } catch (insertErr) {
      if (insertErr && insertErr.code === 11000) {
        // Deduplicate repeated eventId silently.
        return res.status(204).end();
      }
      throw insertErr;
    }

    await db.collection(SITES_COLLECTION).updateOne(
      { _id: site._id },
      { $set: { lastEventAt: now, updatedAt: now } }
    );

    return res.status(204).end();
  } catch (err) {
    console.error("[collect] Failed to store event:", err?.message || "unknown error");
    return res.status(500).json({ error: "collection_failed" });
  }
}

module.exports = handler;
module.exports._rateLimiter = rateLimiter;
module.exports._limits = { PER_VISITOR_LIMIT, PER_SITE_LIMIT };

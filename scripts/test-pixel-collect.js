const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { ROOT, mockDb, loader, call, user } = require("./test-helpers/securityHarness");

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function setupEnv() {
  process.env.JWT_SECRET = "test-jwt-secret-for-pixel-suite-123456";
  process.env.PIXEL_HASH_SALT = "test-pixel-hash-salt-for-unit-tests-1234567890";
  process.env.APP_URL = "https://sharflow.online";
  process.env.PLANS_ENFORCED = "false";
}

function makeFixtureSite(overrides = {}) {
  return {
    _id: "aaaaaaaaaaaaaaaaaaaaaaaa",
    ownerId: "111111111111111111111111",
    domain: "shop.example.com",
    siteKey: "testSiteKey_0123456789abcdef",
    timezone: "UTC",
    status: "active",
    lastEventAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

function makeValidPayload(overrides = {}) {
  return {
    siteKey: "testSiteKey_0123456789abcdef",
    eventId: "ev_0123456789abcdef",
    type: "pageview",
    path: "/products/widget",
    referrer: "https://google.com/search?q=widget",
    utm_source: "newsletter",
    utm_medium: "email",
    utm_campaign: "winter_launch",
    device: "desktop",
    lang: "en-US",
    screenBucket: "1440+",
    ...overrides,
  };
}

test("domain normalization and origin matching", () => {
  setupEnv();
  const pixel = loader({ db: mockDb() })("api/_lib/pixel.js");

  assert.equal(pixel.normalizeDomain("https://www.Example.COM/shop?x=1#top"), "example.com");
  assert.equal(pixel.normalizeDomain("app.example.co.uk"), "app.example.co.uk");
  assert.equal(pixel.normalizeDomain("localhost"), null);
  assert.equal(pixel.normalizeDomain("127.0.0.1"), null);
  assert.equal(pixel.normalizeDomain("*.example.com"), null);
  assert.equal(pixel.normalizeDomain("ftp://example.com"), null);
  assert.equal(pixel.normalizeDomain("user:pass@example.com"), null);

  assert.equal(pixel.isDomainAllowedForSite("example.com", "example.com"), true);
  assert.equal(pixel.isDomainAllowedForSite("www.example.com", "example.com"), true);
  assert.equal(pixel.isDomainAllowedForSite("blog.example.com", "example.com"), false);
  assert.equal(pixel.isDomainAllowedForSite("app.example.com", "example.com"), false);
  assert.equal(pixel.isDomainAllowedForSite("evil-example.com", "example.com"), false);
  assert.equal(pixel.isDomainAllowedForSite("example.com.evil.com", "example.com"), false);
  assert.equal(pixel.isDomainAllowedForSite("evil.com", "example.com"), false);
});

test("strict payload validation strips query strings and rejects invalid payloads", () => {
  setupEnv();
  const pixel = loader({ db: mockDb() })("api/_lib/pixel.js");

  const valid = pixel.validateCollectPayload(
    makeValidPayload({
      path: "/checkout/thanks?email=secret@example.com#done",
      referrer: "https://duckduckgo.com/results?q=private+name#frag",
    })
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.event.path, "/checkout/thanks");
  assert.equal(valid.event.referrer, "https://duckduckgo.com/results");

  // Unknown fields rejected
  assert.equal(
    pixel.validateCollectPayload(makeValidPayload({ email: "user@example.com" })).ok,
    false
  );
  assert.equal(
    pixel.validateCollectPayload(makeValidPayload({ $ne: 1 })).ok,
    false
  );

  // Oversized body / field rejected
  assert.equal(
    pixel.validateCollectPayload(makeValidPayload({ path: "/" + "a".repeat(600) })).ok,
    false
  );
  assert.equal(
    pixel.validateCollectPayload("x".repeat(pixel.MAX_COLLECT_BODY_BYTES + 10)).ok,
    false
  );

  // Unsupported custom event type rejected for MVP
  assert.equal(
    pixel.validateCollectPayload(makeValidPayload({ type: "purchase" })).ok,
    false
  );

  // Invalid siteKey, eventId, device, JSON rejected
  assert.equal(pixel.validateCollectPayload(makeValidPayload({ siteKey: "short" })).ok, false);
  assert.equal(pixel.validateCollectPayload(makeValidPayload({ eventId: "bad" })).ok, false);
  assert.equal(pixel.validateCollectPayload(makeValidPayload({ device: "smartfridge" })).ok, false);
  assert.equal(pixel.validateCollectPayload("{not-json").ok, false);
});

test("visitorHash rotates daily and is deterministic within the same day", () => {
  setupEnv();
  const pixel = loader({ db: mockDb() })("api/_lib/pixel.js");
  const salt = process.env.PIXEL_HASH_SALT;

  const h1 = pixel.computeVisitorHash({
    siteKey: "testSiteKey_0123456789abcdef",
    ip: "203.0.113.42",
    userAgent: BROWSER_UA,
    dayKey: "2026-12-19",
    salt,
  });
  const h2 = pixel.computeVisitorHash({
    siteKey: "testSiteKey_0123456789abcdef",
    ip: "203.0.113.42",
    userAgent: BROWSER_UA,
    dayKey: "2026-12-19",
    salt,
  });
  const hNextDay = pixel.computeVisitorHash({
    siteKey: "testSiteKey_0123456789abcdef",
    ip: "203.0.113.42",
    userAgent: BROWSER_UA,
    dayKey: "2026-12-20",
    salt,
  });

  assert.equal(h1, h2);
  assert.notEqual(h1, hNextDay);
  assert.equal(h1.includes("203.0.113.42"), false);
});

test("/api/collect handles CORS, method guard, text/plain sendBeacon, privacy, dedup, domain mismatch, bots, and rate limits", async () => {
  setupEnv();
  const db = mockDb({ sites: [makeFixtureSite()] });
  const collect = loader({ db })("api/collect.js");

  // OPTIONS preflight
  const optRes = await call(collect, { method: "OPTIONS", email: null, headers: { origin: "https://shop.example.com" } });
  assert.equal(optRes.statusCode, 204);
  assert.equal(optRes.headers["Access-Control-Allow-Origin"], "*");
  assert.equal(optRes.headers["Access-Control-Allow-Credentials"], undefined);

  // GET rejected
  const getRes = await call(collect, { method: "GET", email: null });
  assert.equal(getRes.statusCode, 405);

  // Missing or too-short salt fails closed without writing events
  const savedSalt = process.env.PIXEL_HASH_SALT;
  delete process.env.PIXEL_HASH_SALT;
  const noSaltRes = await call(collect, {
    method: "POST",
    email: null,
    body: makeValidPayload(),
    headers: { origin: "https://shop.example.com", "user-agent": BROWSER_UA },
  });
  assert.equal(noSaltRes.statusCode, 503);
  process.env.PIXEL_HASH_SALT = "too-short";
  const shortSaltRes = await call(collect, {
    method: "POST",
    email: null,
    body: makeValidPayload(),
    headers: { origin: "https://shop.example.com", "user-agent": BROWSER_UA },
  });
  assert.equal(shortSaltRes.statusCode, 503);
  assert.equal((db.data.events || []).length, 0);
  process.env.PIXEL_HASH_SALT = savedSalt;

  // Missing origin rejected
  const noOriginRes = await call(collect, {
    method: "POST",
    email: null,
    body: makeValidPayload(),
    headers: { "user-agent": BROWSER_UA },
  });
  assert.equal(noOriginRes.statusCode, 403);
  assert.equal(noOriginRes.body.error, "missing_origin");

  // Domain mismatch rejected (including arbitrary subdomain)
  const mismatchRes = await call(collect, {
    method: "POST",
    email: null,
    body: makeValidPayload(),
    headers: { origin: "https://evil.example.org", "user-agent": BROWSER_UA },
  });
  assert.equal(mismatchRes.statusCode, 403);
  assert.equal(mismatchRes.body.error, "domain_mismatch");

  const subdomainRes = await call(collect, {
    method: "POST",
    email: null,
    body: makeValidPayload(),
    headers: { origin: "https://sub.shop.example.com", "user-agent": BROWSER_UA },
  });
  assert.equal(subdomainRes.statusCode, 403);
  assert.equal(subdomainRes.body.error, "domain_mismatch");
  assert.equal((db.data.events || []).length, 0);

  // Bot & empty UA dropped silently with 204 and zero DB writes
  for (const botUa of [
    "",
    "Googlebot/2.1 (+http://www.google.com/bot.html)",
    "Mozilla/5.0 HeadlessChrome/125.0.0.0 Safari/537.36",
    "curl/8.4.0",
    "Mozilla/5.0 Playwright/1.44",
  ]) {
    const botRes = await call(collect, {
      method: "POST",
      email: null,
      body: makeValidPayload({ eventId: "ev_bot_" + Math.random().toString(36).slice(2, 12) }),
      headers: { origin: "https://shop.example.com", "user-agent": botUa },
    });
    assert.equal(botRes.statusCode, 204);
  }
  assert.equal((db.data.events || []).length, 0);
  assert.equal(db.data.sites[0].lastEventAt, null);

  // Valid sendBeacon (JSON string in text/plain) accepted and stripped of PII
  const rawIp = "198.51.100.77";
  const beaconBody = JSON.stringify(
    makeValidPayload({
      eventId: "ev_unique_0001",
      path: "/pricing?token=secret123",
      referrer: "https://news.ycombinator.com/item?id=999",
    })
  );
  const okRes = await call(collect, {
    method: "POST",
    email: null,
    body: beaconBody,
    headers: {
      origin: "https://www.shop.example.com",
      "user-agent": BROWSER_UA,
      "x-forwarded-for": `${rawIp}, 10.0.0.1`,
    },
  });
  assert.equal(okRes.statusCode, 204);
  assert.equal(db.data.events.length, 1);

  const stored = db.data.events[0];
  assert.equal(stored.path, "/pricing");
  assert.equal(stored.referrer, "https://news.ycombinator.com/item");
  assert.equal(JSON.stringify(stored).includes(rawIp), false);
  assert.equal(JSON.stringify(stored).includes("secret123"), false);
  assert.equal(typeof stored.visitorHash, "string");
  assert.ok(stored.createdAt instanceof Date);
  assert.ok(db.data.sites[0].lastEventAt instanceof Date);

  // Duplicate eventId is silently deduplicated
  const dupRes = await call(collect, {
    method: "POST",
    email: null,
    body: beaconBody,
    headers: {
      origin: "https://shop.example.com",
      "user-agent": BROWSER_UA,
      "x-forwarded-for": rawIp,
    },
  });
  assert.equal(dupRes.statusCode, 204);
  assert.equal(db.data.events.length, 1);

  // Rate limit triggers 429 on burst from same visitor
  collect._rateLimiter.clear();
  let got429 = false;
  for (let i = 0; i < collect._limits.PER_VISITOR_LIMIT + 5; i++) {
    const res = await call(collect, {
      method: "POST",
      email: null,
      body: makeValidPayload({ eventId: `ev_burst_${String(i).padStart(6, "0")}` }),
      headers: {
        origin: "https://shop.example.com",
        "user-agent": BROWSER_UA,
        "x-forwarded-for": "203.0.113.9",
      },
    });
    if (res.statusCode === 429) {
      got429 = true;
      break;
    }
  }
  assert.equal(got429, true);
});

test("aggregateDailyStats matches hand-counted totals and is idempotent", async () => {
  setupEnv();
  const site = makeFixtureSite({ timezone: "America/New_York" });
  const date = "2026-12-19";
  const db = mockDb({
    sites: [site],
    events: [
      { _id: "1", siteId: site._id, type: "pageview", date, path: "/", referrer: "https://google.com/search", utm_source: "", utm_medium: "", utm_campaign: "", device: "desktop", visitorHash: "v1" },
      { _id: "2", siteId: site._id, type: "pageview", date, path: "/pricing", referrer: "https://shop.example.com/", utm_source: "", utm_medium: "", utm_campaign: "", device: "desktop", visitorHash: "v1" },
      { _id: "3", siteId: site._id, type: "pageview", date, path: "/", referrer: "https://l.instagram.com/", utm_source: "Instagram", utm_medium: "social", utm_campaign: "dec_promo", device: "mobile", visitorHash: "v2" },
      { _id: "4", siteId: site._id, type: "pageview", date, path: "/blog", referrer: "", utm_source: "", utm_medium: "", utm_campaign: "", device: "tablet", visitorHash: "v3" },
      // Different day should be excluded
      { _id: "5", siteId: site._id, type: "pageview", date: "2026-12-18", path: "/old", referrer: "", utm_source: "", utm_medium: "", utm_campaign: "", device: "desktop", visitorHash: "v9" },
    ],
  });

  const pixel = loader({ db })("api/_lib/pixel.js");
  assert.equal(pixel.dateInTimezone(new Date("2026-12-20T02:00:00Z"), "America/New_York"), "2026-12-19");
  assert.equal(pixel.dateInTimezone(new Date("2026-12-20T02:00:00Z"), "UTC"), "2026-12-20");

  const run1 = await pixel.aggregateDailyStats({
    db,
    site,
    date,
    now: new Date("2026-12-20T05:00:00Z"),
  });
  const run2 = await pixel.aggregateDailyStats({
    db,
    site,
    date,
    now: new Date("2026-12-20T05:00:00Z"),
  });

  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.equal(db.data.dailyStats.length, 1);
  assert.deepEqual(plain(run1), plain(run2));
  assert.equal(run1.pageviews, 4);
  assert.equal(run1.visitors, 3);
  assert.deepEqual(plain(run1.topPages), [
    { path: "/", pageviews: 2, visitors: 2 },
    { path: "/blog", pageviews: 1, visitors: 1 },
    { path: "/pricing", pageviews: 1, visitors: 1 },
  ]);
  // Self-referral mapped to Direct; UTM source overrides referrer hostname
  assert.deepEqual(plain(run1.topSources), [
    { source: "Direct", pageviews: 2, visitors: 2 },
    { source: "google.com", pageviews: 1, visitors: 1 },
    { source: "instagram", pageviews: 1, visitors: 1 },
  ]);
  assert.deepEqual(plain(run1.utmBreakdown), [
    { utm_source: "instagram", utm_medium: "social", utm_campaign: "dec_promo", pageviews: 1, visitors: 1 },
  ]);
  assert.deepEqual(plain(run1.deviceSplit), {
    mobile: 1,
    tablet: 1,
    desktop: 2,
    unknown: 0,
  });
});

test("/api/user sites actions support create, installStatus transition, ownership isolation, plan limits, disable/enable, and update", async () => {
  setupEnv();
  const owner = user({ _id: "owner-1", email: "owner@example.com", plan: "analytics", subscriptionStatus: "active" });
  const other = user({ _id: "owner-2", email: "other@example.com" });
  const db = mockDb({ users: [owner, other], sites: [] });
  const load = loader({ db });
  const userApi = load("api/user.js");
  const collectApi = load("api/collect.js");

  // Unauthenticated rejected
  const unauth = await call(userApi, { method: "GET", url: "/api/user?action=sites", query: { action: "sites" }, email: null });
  assert.equal(unauth.statusCode, 401);

  // Create site
  const createdRes = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: owner.email,
    body: { action: "site_create", domain: "https://www.MyBrand.com/home", timezone: "America/Chicago" },
  });
  assert.equal(createdRes.statusCode, 201);
  assert.equal(createdRes.body.site.domain, "mybrand.com");
  assert.equal(createdRes.body.site.installStatus, "waiting");
  assert.ok(createdRes.body.site.snippet.includes(`data-site-key="${createdRes.body.site.siteKey}"`));

  // Duplicate domain returns 409
  const dupRes = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: owner.email,
    body: { action: "site_create", domain: "mybrand.com" },
  });
  assert.equal(dupRes.statusCode, 409);

  // Unknown site_* action returns 400
  const badActionRes = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: owner.email,
    body: { action: "site_drop_all" },
  });
  assert.equal(badActionRes.statusCode, 400);
  assert.equal(badActionRes.body.error, "invalid_action");

  // Sites actions cannot be reached via public /api/collect
  const collectProbe = await call(collectApi, {
    method: "POST",
    email: null,
    body: { action: "site_create", domain: "evil.com" },
    headers: { origin: "https://mybrand.com", "user-agent": BROWSER_UA },
  });
  assert.equal(collectProbe.statusCode, 400);

  // Plan limit enforcement (Analytics capped at 1 active site when PLANS_ENFORCED=true)
  process.env.PLANS_ENFORCED = "true";
  const overLimitRes = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: owner.email,
    body: { action: "site_create", domain: "secondsite.com" },
  });
  assert.equal(overLimitRes.statusCode, 403);
  assert.equal(overLimitRes.body.error, "site_limit_reached");
  process.env.PLANS_ENFORCED = "false";

  // Ownership isolation: other user cannot see or disable owner's site
  const otherList = await call(userApi, {
    method: "GET",
    url: "/api/user?action=sites",
    query: { action: "sites" },
    email: other.email,
  });
  assert.equal(otherList.statusCode, 200);
  assert.equal(otherList.body.sites.length, 0);

  const otherDisable = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: other.email,
    body: { action: "site_disable", siteId: createdRes.body.site.id },
  });
  assert.equal(otherDisable.statusCode, 404);

  // Receiving first event flips installStatus -> "installed"
  const evRes = await call(collectApi, {
    method: "POST",
    email: null,
    body: makeValidPayload({ siteKey: createdRes.body.site.siteKey, eventId: "ev_first_visit_01" }),
    headers: { origin: "https://mybrand.com", "user-agent": BROWSER_UA },
  });
  assert.equal(evRes.statusCode, 204);

  const listAfterEvent = await call(userApi, {
    method: "GET",
    url: "/api/user?action=sites",
    query: { action: "sites" },
    email: owner.email,
  });
  assert.equal(listAfterEvent.statusCode, 200);
  assert.equal(listAfterEvent.body.sites[0].installStatus, "installed");

  // PATCH updates timezone scoped to owner
  const patchRes = await call(userApi, {
    method: "PATCH",
    url: "/api/user",
    email: owner.email,
    body: { siteId: createdRes.body.site.id, timezone: "America/Los_Angeles" },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.body.site.timezone, "America/Los_Angeles");

  // Disable site blocks further events
  const disableRes = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: owner.email,
    body: { action: "site_disable", siteId: createdRes.body.site.id },
  });
  assert.equal(disableRes.statusCode, 200);
  assert.equal(disableRes.body.site.status, "disabled");

  const afterDisable = await call(collectApi, {
    method: "POST",
    email: null,
    body: makeValidPayload({ siteKey: createdRes.body.site.siteKey, eventId: "ev_after_disable_01" }),
    headers: { origin: "https://mybrand.com", "user-agent": BROWSER_UA },
  });
  assert.equal(afterDisable.statusCode, 403);
  assert.equal(afterDisable.body.error, "site_disabled");

  // Re-enable site works
  const enableRes = await call(userApi, {
    method: "POST",
    url: "/api/user",
    email: owner.email,
    body: { action: "site_enable", siteId: createdRes.body.site.id },
  });
  assert.equal(enableRes.statusCode, 200);
  assert.equal(enableRes.body.site.status, "active");

  // Existing GET /api/user profile response stays intact
  const profileRes = await call(userApi, { method: "GET", url: "/api/user", email: owner.email });
  assert.equal(profileRes.statusCode, 200);
  assert.equal(profileRes.body.ok, true);
  assert.equal(profileRes.body.user.email, owner.email);
});

test("PIXEL_INDEX_SPECS declares 90-day TTL and required unique indexes", () => {
  const pixel = loader({ db: mockDb() })("api/_lib/pixel.js");
  const ttlIndex = pixel.PIXEL_INDEX_SPECS.events.find((idx) => idx.expireAfterSeconds !== undefined);
  assert.ok(ttlIndex);
  assert.equal(ttlIndex.expireAfterSeconds, 90 * 86400);
  assert.ok(pixel.PIXEL_INDEX_SPECS.sites.some((idx) => idx.key.siteKey === 1 && idx.unique));
  assert.ok(pixel.PIXEL_INDEX_SPECS.events.some((idx) => idx.key.siteId === 1 && idx.key.eventId === 1 && idx.unique));
  assert.ok(pixel.PIXEL_INDEX_SPECS.dailyStats.some((idx) => idx.key.siteId === 1 && idx.key.date === 1 && idx.unique));
});

test("/t.js is cookie-free, strips query strings, and deduplicates SPA initial/repeat paths", () => {
  const scriptSrc = fs.readFileSync(path.join(ROOT, "t.js"), "utf8");
  assert.equal(scriptSrc.includes("document.cookie"), false);
  assert.equal(scriptSrc.includes("localStorage"), false);
  assert.equal(scriptSrc.includes("sessionStorage"), false);

  const sent = [];
  const listeners = {};
  const location = {
    href: "https://shop.example.com/start?email=secret@example.com&utm_source=x#top",
    pathname: "/start",
    search: "?email=secret@example.com&utm_source=x",
  };
  const history = {
    pushState(_state, _title, url) {
      const parsed = new URL(url, "https://shop.example.com");
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.href = parsed.href;
    },
    replaceState(_state, _title, url) {
      const parsed = new URL(url, "https://shop.example.com");
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.href = parsed.href;
    },
  };
  const windowObj = {
    location,
    history,
    screen: { width: 1440 },
    innerWidth: 1440,
    crypto: { randomUUID: () => `uuid-${sent.length + 1}-00000000` },
    addEventListener(name, fn) {
      listeners[name] = fn;
    },
  };
  const documentObj = {
    visibilityState: "visible",
    referrer: "https://google.com/search?q=secret",
    currentScript: {
      src: "https://sharflow.online/t.js",
      getAttribute(attr) {
        if (attr === "data-site-key") return "testSiteKey_0123456789abcdef";
        return null;
      },
    },
    querySelectorAll: () => [],
  };
  const navigatorObj = {
    userAgent: BROWSER_UA,
    language: "en-US",
    sendBeacon(url, blob) {
      sent.push({ url, body: blob.parts[0] });
      return true;
    },
  };
  class FakeBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type;
    }
  }

  vm.runInNewContext(scriptSrc, {
    window: windowObj,
    document: documentObj,
    navigator: navigatorObj,
    Blob: FakeBlob,
    URL,
    URLSearchParams,
    Uint8Array,
    Date,
    Math,
  });

  // Initial load sent once
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://sharflow.online/api/collect");
  const firstPayload = JSON.parse(sent[0].body);
  assert.equal(firstPayload.path, "/start");
  assert.equal(firstPayload.referrer, "https://google.com/search");
  assert.equal(firstPayload.utm_source, "x");
  assert.equal(sent[0].body.includes("secret@example.com"), false);
  assert.equal(sent[0].body.includes("?q=secret"), false);

  // replaceState on same path is NOT double-counted
  history.replaceState({}, "", "/start?ref=dup");
  assert.equal(sent.length, 1);

  // pushState to new path fires second pageview
  history.pushState({}, "", "/pricing");
  assert.equal(sent.length, 2);
  assert.equal(JSON.parse(sent[1].body).path, "/pricing");

  // popstate back to /start fires third pageview
  location.pathname = "/start";
  listeners.popstate();
  assert.equal(sent.length, 3);
  assert.equal(JSON.parse(sent[2].body).path, "/start");
});

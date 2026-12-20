const { requireAccount } = require("./_lib/accountSecurity");
/**
 * Vercel Node.js Serverless — /api/user
 *
 * All routes require Authorization: Bearer <token>
 *
 * POST { profile, settings, name } — save website watchdog profile & settings (plan is read-only)
 * GET — returns authenticated user + profile + settings
 */

const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { getDb } = require("./_lib/db");
const { extractEmail } = require("./_lib/authMiddleware");
const { getEntitlements, ensureTrial, TRIAL_DAYS } = require("./_lib/plans");

const { cors } = require("./_lib/authMiddleware");

function parseBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  const raw = typeof req.body === "string" ? req.body : "";
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

const { publicUser: safeUser } = require("./_lib/accountSecurity");
const {
  SITES_COLLECTION,
  normalizeDomain,
  generateSiteKey,
  normalizeTimezone,
  getSiteLimit,
  buildSnippet,
} = require("./_lib/pixel");

function serializeSite(site) {
  return {
    id: String(site._id),
    domain: site.domain,
    siteKey: site.siteKey,
    timezone: normalizeTimezone(site.timezone),
    status: site.status === "disabled" ? "disabled" : "active",
    installStatus: site.lastEventAt ? "installed" : "waiting",
    lastEventAt: site.lastEventAt || null,
    createdAt: site.createdAt || null,
    updatedAt: site.updatedAt || null,
    snippet: buildSnippet(site.siteKey),
  };
}

async function handleCreateSite(db, user, body, res) {
  const domain = normalizeDomain(body?.domain);
  if (!domain) {
    return res.status(400).json({
      error: "invalid_domain",
      message: "Please enter a valid public domain name (e.g., example.com).",
    });
  }

  const ownerId = String(user._id);
  const existing = await db.collection(SITES_COLLECTION).findOne({ ownerId, domain });
  if (existing) {
    return res.status(409).json({
      error: "site_already_exists",
      message: "This domain is already added to your account.",
    });
  }

  const limit = getSiteLimit(user);
  if (limit !== null) {
    const currentCount = await db.collection(SITES_COLLECTION).countDocuments({
      ownerId,
      status: { $ne: "disabled" },
    });
    if (limit === 0 || currentCount >= limit) {
      return res.status(403).json({
        error: "site_limit_reached",
        message: limit === 0
          ? "An active plan or trial is required to add a website."
          : `Your current plan allows up to ${limit} active website${limit === 1 ? "" : "s"}.`,
        siteLimit: limit,
      });
    }
  }

  const now = new Date();
  const timezone = normalizeTimezone(body?.timezone || user.settings?.timezone || "UTC");
  const siteDoc = {
    _id: crypto.randomBytes(12).toString("hex"),
    ownerId,
    domain,
    siteKey: generateSiteKey(),
    timezone,
    status: "active",
    lastEventAt: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await db.collection(SITES_COLLECTION).insertOne(siteDoc);
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({
        error: "site_already_exists",
        message: "This domain is already added to your account.",
      });
    }
    throw err;
  }

  return res.status(201).json({ site: serializeSite(siteDoc) });
}

async function handleToggleOrUpdateSite(db, user, body, res, forcedStatus = null) {
  const siteId = typeof (body?.siteId ?? body?.id) === "string" ? (body.siteId ?? body.id).trim() : "";
  if (!siteId || siteId.length > 64) {
    return res.status(400).json({ error: "invalid_site_id", message: "A valid siteId is required." });
  }

  const ownerId = String(user._id);
  const existing = await db.collection(SITES_COLLECTION).findOne({ _id: siteId, ownerId });
  if (!existing) {
    return res.status(404).json({ error: "site_not_found", message: "Website not found." });
  }

  const updates = { updatedAt: new Date() };
  const nextStatus = forcedStatus || (body?.status === "disabled" || body?.status === "active" ? body.status : null);

  if (nextStatus === "active" && existing.status === "disabled") {
    const limit = getSiteLimit(user);
    if (limit !== null) {
      const currentCount = await db.collection(SITES_COLLECTION).countDocuments({
        ownerId,
        status: { $ne: "disabled" },
      });
      if (limit === 0 || currentCount >= limit) {
        return res.status(403).json({
          error: "site_limit_reached",
          message: `Your current plan allows up to ${limit} active website${limit === 1 ? "" : "s"}.`,
          siteLimit: limit,
        });
      }
    }
  }

  if (nextStatus) {
    updates.status = nextStatus;
  }
  if (typeof body?.timezone === "string" && body.timezone.trim()) {
    updates.timezone = normalizeTimezone(body.timezone);
  }

  await db.collection(SITES_COLLECTION).updateOne({ _id: siteId, ownerId }, { $set: updates });
  const updated = await db.collection(SITES_COLLECTION).findOne({ _id: siteId, ownerId });
  return res.status(200).json({ site: serializeSite(updated) });
}

async function handler(req, res) {
  if (cors(req, res)) return;
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();

  const authenticatedUser = await requireAccount(req, res, { allowReview: true });
  if (!authenticatedUser) return;
  const email = authenticatedUser.email;

  try {
    const db = await getDb();
    const users = db.collection("users");

    const urlObj = new URL(req.url || "/api/user", "http://localhost");
    const queryAction = req.query?.action || urlObj.searchParams.get("action");

    const now = new Date();

    if (req.method === "GET") {
      const user = authenticatedUser;
      if (queryAction === "sites") {
        const ownerId = String(user._id);
        const sites = await db.collection(SITES_COLLECTION).find({ ownerId }).toArray();
        sites.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
        const entitlements = getEntitlements(user);
        return res.status(200).json({
          sites: sites.map(serializeSite),
          siteLimit: getSiteLimit(user),
          plansEnforced: entitlements.enforced,
        });
      }
      if (user.configurationReviewRequired && queryAction === "checkout_token") return res.status(403).json({ error: "profile_review_required" });
      if (queryAction === "checkout_token") {
        const secret = (process.env.JWT_SECRET || "").trim();
        if (!secret) {
          return res.status(500).json({ error: "Server misconfiguration: JWT_SECRET missing." });
        }
        const expiresAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);
        const checkoutToken = jwt.sign(
          {
            userId: user._id.toString(),
            email: user.email,
            purpose: "paddle_checkout_link",
            nonce: crypto.randomBytes(16).toString("hex"),
          },
          secret,
          { expiresIn: "2h" }
        );
        const checkoutTokenDoc = {
          token: checkoutToken,
          userId: user._id.toString(),
          email: user.email,
          createdAt: now,
          expiresAt,
          consumed: false,
          consumedAt: null,
          boundSubscriptionId: null,
        };
        await users.updateOne({ email }, { $set: { pendingPaddleCheckoutToken: checkoutTokenDoc, updatedAt: now } });
        return res.status(200).json({ ok: true, checkoutToken });
      }

      const entitlements = getEntitlements(user);
      return res.status(200).json({ ok: true, user: safeUser(user), entitlements });
    }

    if (req.method === "POST") {
      const body = parseBody(req);
      const user = authenticatedUser;
      const bodyAction = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";

      if (bodyAction === "site_create") {
        return await handleCreateSite(db, user, body, res);
      }
      if (bodyAction === "site_disable") {
        return await handleToggleOrUpdateSite(db, user, body, res, "disabled");
      }
      if (bodyAction === "site_enable") {
        return await handleToggleOrUpdateSite(db, user, body, res, "active");
      }
      if (bodyAction === "site_update") {
        return await handleToggleOrUpdateSite(db, user, body, res, null);
      }
      if (bodyAction.startsWith("site_")) {
        return res.status(400).json({ error: "invalid_action", message: "Unsupported action." });
      }

      if (user.configurationReviewRequired && body.action === "checkout_token") return res.status(403).json({ error: "profile_review_required" });
      if (body.action === "checkout_token") {
        const secret = (process.env.JWT_SECRET || "").trim();
        if (!secret) {
          return res.status(500).json({ error: "Server misconfiguration: JWT_SECRET missing." });
        }
        const expiresAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);
        const checkoutToken = jwt.sign(
          {
            userId: user._id.toString(),
            email: user.email,
            purpose: "paddle_checkout_link",
            nonce: crypto.randomBytes(16).toString("hex"),
          },
          secret,
          { expiresIn: "2h" }
        );
        const checkoutTokenDoc = {
          token: checkoutToken,
          userId: user._id.toString(),
          email: user.email,
          createdAt: now,
          expiresAt,
          consumed: false,
          consumedAt: null,
          boundSubscriptionId: null,
        };
        await users.updateOne({ email }, { $set: { pendingPaddleCheckoutToken: checkoutTokenDoc, updatedAt: now } });
        return res.status(200).json({ ok: true, checkoutToken });
      }

      const update = { $set: { updatedAt: now } };

      if (body.name && typeof body.name === "string" && body.name.trim()) {
        update.$set.name = body.name.trim();
      }
      // SECURITY: Disallow self-assigned plans. Plan changes can only be granted
      // via verified Paddle server-side webhook events or administrative action.
      if (body.plan !== undefined && body.plan !== user.plan) {
        console.warn(`[Security Alert] User ${email} attempted unauthorized plan modification to '${body.plan}'. Ignored.`);
      }

      // ── SAVE Watchdog Profile ───────────────────────────────────────────────
      if (body.profile && typeof body.profile === "object") {
        const existingProfile = (user && user.profile) ? user.profile : {};

        const websiteUrl = (body.profile.websiteUrl !== undefined && body.profile.websiteUrl !== "")
          ? body.profile.websiteUrl.trim()
          : (existingProfile.websiteUrl || "");

        const websiteType = (body.profile.websiteType !== undefined && body.profile.websiteType !== "")
          ? body.profile.websiteType.trim()
          : (existingProfile.websiteType || "");

        const websitePurpose = (body.profile.websitePurpose !== undefined && body.profile.websitePurpose !== "")
          ? body.profile.websitePurpose.trim()
          : (existingProfile.websitePurpose || "");

        const { normalizeMonitoringPreferences } = require("./_lib/preferences");
        const rawPriorities = Array.isArray(body.profile.monitoringPriorities)
          ? body.profile.monitoringPriorities
          : (Array.isArray(existingProfile.monitoringPriorities) ? existingProfile.monitoringPriorities : []);
        const monitoringPriorities = normalizeMonitoringPreferences(rawPriorities, websiteType);

        const importantPages = Array.isArray(body.profile.importantPages)
          ? body.profile.importantPages
          : (Array.isArray(existingProfile.importantPages) ? existingProfile.importantPages : []);

        const competitorUrls = Array.isArray(body.profile.competitorUrls)
          ? body.profile.competitorUrls
          : (Array.isArray(existingProfile.competitorUrls) ? existingProfile.competitorUrls : []);

        const summary = body.profile.summary || existingProfile.summary || "";

        const profile = {
          profileMode: "website-watchdog-onboarding",
          websiteUrl,
          websiteType,
          websitePurpose,
          monitoringPriorities,
          importantPages,
          competitorUrls,
          summary,
          savedAt: now,
        };
        update.$set.profile = profile;
        if (body.reviewConfirmed === true) update.$set.configurationReviewRequired = false;
      }

      // ── SAVE Watchdog Settings ──────────────────────────────────────────────
      if (body.settings && typeof body.settings === "object") {
        const existingSettings = user.settings || {};
        const settings = {
          notifications: typeof body.settings.notifications === "boolean"
            ? body.settings.notifications
            : (existingSettings.notifications !== undefined ? existingSettings.notifications : true),
          digestTime: (body.settings.digestTime || existingSettings.digestTime || "08:00").trim(),
          timezone: (body.settings.timezone || existingSettings.timezone || "UTC").trim(),
          digestFrequency: (body.settings.digestFrequency || existingSettings.digestFrequency || "daily").trim(),
          alertThreshold: (body.settings.alertThreshold || existingSettings.alertThreshold || "all").trim(),
          updatedAt: now,
        };
        update.$set.settings = settings;
      }

      await users.updateOne({ email }, update);

      const updatedUser = await users.findOne({ email });
      const entitlements = getEntitlements(updatedUser);
      return res.status(200).json({ ok: true, user: safeUser(updatedUser), entitlements });
    }

    if (req.method === "PATCH") {
      const body = parseBody(req);
      return await handleToggleOrUpdateSite(db, authenticatedUser, body, res, null);
    }

    res.setHeader("Allow", "GET, POST, PATCH, OPTIONS");
    return res.status(405).json({ error: "Method not allowed" });

  } catch (err) {
    console.error("user route error:", err);
    return res.status(500).json({ error: err.message || "Server error" });
  }
}

module.exports = handler;

/**
 * Sharflow — Authenticated First-Party Tracking Sites API
 *
 * Minimal Phase 1 backend CRUD for managing customer websites,
 * generating install snippets, viewing install status, and toggling active/disabled state.
 */

const crypto = require("crypto");
const { getDb } = require("./_lib/db");
const { cors } = require("./_lib/authMiddleware");
const { requireAccount } = require("./_lib/accountSecurity");
const { getEntitlements } = require("./_lib/plans");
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

async function handleToggleOrUpdate(db, user, body, res, forcedStatus = null) {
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

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const user = await requireAccount(req, res, { allowReview: true });
  if (!user) return;

  try {
    const db = await getDb();
    const ownerId = String(user._id);

    if (req.method === "GET") {
      const sites = await db.collection(SITES_COLLECTION).find({ ownerId }).toArray();
      sites.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      const entitlements = getEntitlements(user);
      return res.status(200).json({
        sites: sites.map(serializeSite),
        siteLimit: getSiteLimit(user),
        plansEnforced: entitlements.enforced,
      });
    }

    if (req.method === "POST") {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "create";
      if (action === "create") {
        return await handleCreateSite(db, user, body, res);
      }
      if (action === "disable") {
        return await handleToggleOrUpdate(db, user, body, res, "disabled");
      }
      if (action === "enable") {
        return await handleToggleOrUpdate(db, user, body, res, "active");
      }
      if (action === "update") {
        return await handleToggleOrUpdate(db, user, body, res, null);
      }
      return res.status(400).json({ error: "invalid_action", message: "Unsupported action." });
    }

    if (req.method === "PATCH") {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      return await handleToggleOrUpdate(db, user, body, res, null);
    }

    res.setHeader("Allow", "GET, POST, PATCH, OPTIONS");
    return res.status(405).json({ error: "method_not_allowed" });
  } catch (err) {
    console.error("[sites] Request failed:", err?.message || "unknown error");
    return res.status(500).json({ error: "internal_error" });
  }
}

module.exports = handler;

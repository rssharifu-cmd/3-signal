/**
 * Sharflow — Verification Suite for Routes, Legal Pages, and Compliance
 *
 * Verifies:
 * 1. Existence and integrity of all legal and public HTML pages:
 *    - /terms (terms.html)
 *    - /privacy (privacy.html)
 *    - /contact (contact.html)
 *    - /refund (refund.html)
 *    - /about (about.html)
 * 2. Presence of required legal footer links across all pages
 * 3. Absence of unapproved claims (e.g. 14-day money back guarantee)
 * 4. vercel.json routing configurations for all endpoints
 * 5. server.js Express routing for all endpoints
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    Error: ${err.message}`);
    failed++;
  }
}

console.log("\n=== 1. Checking Static HTML Files & Canonical Links ===");

const pages = [
  { file: "index.html", path: "/" },
  { file: "terms.html", path: "/terms" },
  { file: "privacy.html", path: "/privacy" },
  { file: "refund.html", path: "/refund" },
  { file: "contact.html", path: "/contact" },
  { file: "about.html", path: "/about" },
];

for (const page of pages) {
  test(`File exists: ${page.file}`, () => {
    const fullPath = path.join(__dirname, "..", page.file);
    assert.ok(fs.existsSync(fullPath), `${page.file} does not exist`);
    const content = fs.readFileSync(fullPath, "utf8");
    assert.ok(content.length > 200, `${page.file} is too short or empty`);
  });
}

console.log("\n=== 2. Verifying Refund & Legal Policy Compliance ===");

test("refund.html does not contain unapproved 14-day guarantee promises", () => {
  const content = fs.readFileSync(path.join(__dirname, "..", "refund.html"), "utf8");
  assert.strictEqual(
    content.toLowerCase().includes("14-day"),
    false,
    "refund.html must not promise a 14-day money-back guarantee without business approval"
  );
  assert.ok(content.includes("Lemon Squeezy, our Merchant of Record"), "Must identify the configured billing provider");
  assert.ok(content.includes("Cancel future renewals"), "Must describe cancellation");
  assert.ok(content.includes("starts the paid subscription immediately"), "Must disclose when paid billing begins");
  assert.ok(!content.includes("processed by Paddle"), "Must not identify unapproved Paddle as the active processor");
  assert.ok(content.includes("non-waivable statutory rights"), "Must preserve statutory consumer rights");
  assert.ok(!content.includes("Paddle.com Market Ltd"), "Must not identify unapproved Paddle as active merchant");
  assert.ok(content.includes("hello@sharflow.online"), "Must include support contact");
});

test("terms.html does not contain unapproved 14-day guarantee claims", () => {
  const content = fs.readFileSync(path.join(__dirname, "..", "terms.html"), "utf8");
  assert.strictEqual(
    content.toLowerCase().includes("14-day"),
    false,
    "terms.html must not promise a 14-day guarantee"
  );
  assert.ok(content.includes("/refund"), "terms.html must link to /refund");
});

test("Footer contains /refund link on all main HTML pages", () => {
  for (const page of ["index.html", "terms.html", "privacy.html", "contact.html", "about.html"]) {
    const content = fs.readFileSync(path.join(__dirname, "..", page), "utf8");
    assert.ok(
      content.includes('href="/refund"'),
      `${page} is missing link to /refund in footer`
    );
  }
});

console.log("\n=== 3. Verifying Routing Configurations ===");

test("Billing disclosures agree across public payment surfaces", () => {
  for (const file of ["index.html", "pricing.html", "terms.html", "refund.html"]) {
    const content = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    assert.ok(content.includes("Subscriptions are processed by Lemon Squeezy"), file + " must identify the billing provider");
    assert.ok(content.includes("Paid billing starts when you complete checkout"), file + " must disclose the charge timing");
    assert.ok(!content.includes("processed by Paddle"), file + " must not claim Paddle processing");
  }
  const pricing = fs.readFileSync(path.join(__dirname, "..", "pricing.html"), "utf8");
  assert.ok(pricing.includes("$9.99") && pricing.includes("$19.75"), "Amounts must match approved monthly prices");
});

test("Unapproved Paddle checkout stays inert even if old configuration remains", () => {
  const home = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "..", "js/app.js"), "utf8");
  assert.ok(!home.includes("cdn.paddle.com"), "Must not load unapproved checkout SDK");
  assert.ok(!app.includes("Paddle.Checkout.open(") && !app.includes("Paddle.Initialize("), "Must not initialize or open Paddle checkout");
  assert.ok(app.includes("Payments are being connected"), "Checkout actions must explain current state");
});

test("server.js defines /refund, /terms, /privacy, /contact, /about", () => {
  const serverJs = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.ok(serverJs.includes('"/refund"'), "server.js missing /refund route");
  assert.ok(serverJs.includes('"/terms"'), "server.js missing /terms route");
  assert.ok(serverJs.includes('"/privacy"'), "server.js missing /privacy route");
  assert.ok(serverJs.includes('"/contact"'), "server.js missing /contact route");
  assert.ok(serverJs.includes('"/about"'), "server.js missing /about route");
  assert.ok(serverJs.includes("req.rawBody"), "server.js must preserve req.rawBody for signature verification");
});

test("vercel.json includes all required rewrite rules", () => {
  const vercelJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8")
  );
  const rewrites = vercelJson.rewrites || [];
  const required = [
    { source: "/privacy", destination: "/privacy.html" },
    { source: "/terms", destination: "/terms.html" },
    { source: "/refund", destination: "/refund.html" },
    { source: "/contact", destination: "/contact.html" },
    { source: "/about", destination: "/about.html" },
    { source: "/api/paddle-webhook", destination: "/api/paddle-webhook.js" },
  ];

  for (const req of required) {
    const found = rewrites.find(
      (r) => r.source === req.source && r.destination === req.destination
    );
    assert.ok(found, `vercel.json missing rewrite for ${req.source} -> ${req.destination}`);
  }
  assert.ok(
    rewrites.some((r) => r.source === "/api/collect" && r.destination === "/api/collect.js"),
    "vercel.json must keep /api/collect -> /api/collect.js rewrite"
  );
  assert.ok(
    !rewrites.some((r) => r.source === "/api/sites" || r.destination === "/api/sites.js"),
    "vercel.json must not rewrite /api/sites after merging into /api/user.js"
  );
});

test("Vercel Serverless Function count does not exceed Hobby limit (12)", () => {
  const apiDir = path.join(__dirname, "..", "api");
  const entryFiles = fs
    .readdirSync(apiDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|mjs|cjs|ts)$/.test(entry.name) && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();
  assert.ok(
    entryFiles.length <= 12,
    `Expected <= 12 Serverless Functions under api/, found ${entryFiles.length}: ${entryFiles.join(", ")}`
  );
  assert.ok(!entryFiles.includes("sites.js"), "api/sites.js must be removed after merge");
  assert.ok(entryFiles.includes("collect.js"), "api/collect.js must remain a separate function");
  assert.ok(entryFiles.includes("user.js"), "api/user.js must remain present");
});

test("/t.js cache header in vercel.json uses max-age <= 3600 without stale-while-revalidate", () => {
  const vercelJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8")
  );
  const tjsHeaderBlock = (vercelJson.headers || []).find((h) => h.source === "/t.js");
  assert.ok(tjsHeaderBlock, "vercel.json must define headers for /t.js");
  const cacheHeader = (tjsHeaderBlock.headers || []).find(
    (h) => String(h.key).toLowerCase() === "cache-control"
  );
  assert.ok(cacheHeader, "vercel.json /t.js block must include Cache-Control");
  const maxAgeMatch = String(cacheHeader.value).match(/max-age=(\d+)/i);
  assert.ok(maxAgeMatch, "/t.js Cache-Control must include max-age");
  assert.ok(Number(maxAgeMatch[1]) <= 3600, `/t.js max-age must be <= 3600, got ${maxAgeMatch[1]}`);
  assert.ok(
    !/stale-while-revalidate/i.test(String(cacheHeader.value)),
    "/t.js Cache-Control should not use stale-while-revalidate while script is new"
  );
});

test("No leftover undefined SHARFLOW_PRO_PRICE_ID reference in js/app.js", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "js/app.js"), "utf8");
  assert.ok(!app.includes("SHARFLOW_PRO_PRICE_ID"), "js/app.js must not reference undefined SHARFLOW_PRO_PRICE_ID");
});

console.log("\n========================================");
console.log(`Routes & Compliance Tests Completed: ${passed} passed, ${failed} failed`);
console.log("========================================\n");

if (failed > 0) {
  process.exit(1);
}

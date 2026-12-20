const express = require("express");
const path = require("path");
require("dotenv").config();

const app = express();
const PORT = 3000;

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(express.text({ type: "text/plain", limit: "16kb" }));

// Serve frontend assets cleanly from directories
app.use("/css", express.static(path.join(__dirname, "css")));
app.use("/js", express.static(path.join(__dirname, "js")));

// Support nested oauth subroute
app.all("/api/oauth/:subroute", async (req, res) => {
  const handler = require("./api/oauth");
  return handler(req, res);
});

// Bind and route any API endpoints dynamically to their corresponding file in /api
app.all("/api/:route", async (req, res) => {
  const routeName = req.params.route;
  try {
    const handlerPath = path.join(__dirname, "api", `${routeName}.js`);
    
    // Clear cache in development mode so code changes hot-reload
    if (process.env.NODE_ENV !== "production") {
      delete require.cache[require.resolve(handlerPath)];
    }

    const handler = require(handlerPath);
    if (typeof handler === "function") {
      await handler(req, res);
    } else if (handler && typeof handler.default === "function") {
      await handler.default(req, res);
    } else {
      res.status(404).json({ error: `API route /api/${routeName} has no handler callback.` });
    }
  } catch (err) {
    if (err.code === "MODULE_NOT_FOUND") {
      res.status(404).json({ error: `API route /api/${routeName} not found.` });
    } else {
      console.error(`Error processing API route /api/${routeName}:`, err);
      res.status(500).json({ error: err.message || "Internal Server Error" });
    }
  }
});

// Public static and legal pages
app.get(["/about", "/about/"], (req, res) => {
  res.sendFile(path.join(__dirname, "about.html"));
});

app.get(["/contact", "/contact/"], (req, res) => {
  res.sendFile(path.join(__dirname, "contact.html"));
});

app.get(["/privacy", "/privacy/"], (req, res) => {
  res.sendFile(path.join(__dirname, "privacy.html"));
});

app.get(["/terms", "/terms/"], (req, res) => {
  res.sendFile(path.join(__dirname, "terms.html"));
});

app.get(["/pricing", "/pricing/"], (req, res) => {
  res.sendFile(path.join(__dirname, "pricing.html"));
});

app.get(["/refund", "/refund/"], (req, res) => {
  res.sendFile(path.join(__dirname, "refund.html"));
});

// Handle OAuth callbacks hitting root "/" (e.g. Bing Webmaster OAuth)
app.get("/", async (req, res, next) => {
  if (req.query && (req.query.code || req.query.error)) {
    const callbackHandler = require("./api/oauth-callback");
    return callbackHandler(req, res);
  }
  next();
});

// First-party tracking pixel script with explicit cache headers
app.get("/t.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
  res.sendFile(path.join(__dirname, "t.js"));
});

// Serve root-level files like favicon or specific assets
app.use(express.static(path.join(__dirname)));

// Single Page Application fallback - always route traffic to index.html
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server is running at http://localhost:${PORT}`);
});

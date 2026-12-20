/* Sharflow first-party tracking pixel — cookie-free, dependency-free */
(function () {
  "use strict";
  try {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (window.__sharflowPixelInitialized) return;

    var script = document.currentScript;
    if (!script) {
      var matches = document.querySelectorAll("script[data-site-key]");
      script = matches.length ? matches[matches.length - 1] : null;
    }
    if (!script) return;

    var siteKey = (script.getAttribute("data-site-key") || "").trim();
    if (!siteKey) return;

    var endpoint = (script.getAttribute("data-endpoint") || "").trim();
    if (!endpoint) {
      try {
        endpoint = new URL(script.src, window.location.href).origin + "/api/collect";
      } catch (_err) {
        endpoint = "/api/collect";
      }
    }

    window.__sharflowPixelInitialized = true;

    var lastSentPath = null;

    function makeEventId() {
      try {
        if (window.crypto && typeof window.crypto.randomUUID === "function") {
          return window.crypto.randomUUID();
        }
        if (window.crypto && typeof window.crypto.getRandomValues === "function") {
          var bytes = new Uint8Array(12);
          window.crypto.getRandomValues(bytes);
          var hex = "";
          for (var i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, "0");
          }
          return "ev_" + hex;
        }
      } catch (_err) {
        // Fall through to time + random fallback.
      }
      return "ev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 12);
    }

    function getScreenBucket() {
      var w = Number(window.screen && window.screen.width) || Number(window.innerWidth) || 0;
      if (!w) return "unknown";
      if (w < 640) return "<640";
      if (w < 1024) return "640-1023";
      if (w < 1440) return "1024-1439";
      return "1440+";
    }

    function getDevice() {
      var ua = (navigator.userAgent || "").toLowerCase();
      var w = Number(window.screen && window.screen.width) || Number(window.innerWidth) || 0;
      if (/ipad|tablet|playbook|silk/.test(ua) || (/android/.test(ua) && !/mobile/.test(ua))) {
        return "tablet";
      }
      if (/mobi|iphone|ipod|android|iemobile|blackberry|opera mini/.test(ua)) {
        return "mobile";
      }
      if (w && w < 640) return "mobile";
      if (w && w < 1024) return "tablet";
      return w ? "desktop" : "unknown";
    }

    function getCleanReferrer() {
      var raw = document.referrer || "";
      if (!raw) return "";
      try {
        var parsed = new URL(raw);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
        return (parsed.origin + parsed.pathname).slice(0, 256);
      } catch (_err) {
        return "";
      }
    }

    function getUtmParams() {
      var out = {};
      try {
        var params = new URLSearchParams(window.location.search || "");
        var keys = ["utm_source", "utm_medium", "utm_campaign"];
        for (var i = 0; i < keys.length; i++) {
          var key = keys[i];
          var val = params.get(key);
          if (val) {
            out[key] = String(val).trim().slice(0, 100);
          }
        }
      } catch (_err) {
        // Ignore invalid query strings.
      }
      return out;
    }

    function buildPayload(pathname) {
      var utm = getUtmParams();
      var payload = {
        siteKey: siteKey,
        eventId: makeEventId(),
        type: "pageview",
        path: (pathname || "/").slice(0, 256),
        device: getDevice(),
        screenBucket: getScreenBucket(),
      };
      var referrer = getCleanReferrer();
      if (referrer) payload.referrer = referrer;
      var lang = (navigator.language || "").trim();
      if (lang && /^[A-Za-z0-9_-]{1,32}$/.test(lang)) payload.lang = lang;
      if (utm.utm_source) payload.utm_source = utm.utm_source;
      if (utm.utm_medium) payload.utm_medium = utm.utm_medium;
      if (utm.utm_campaign) payload.utm_campaign = utm.utm_campaign;
      return payload;
    }

    function send(payload) {
      var body = JSON.stringify(payload);
      try {
        if (navigator && typeof navigator.sendBeacon === "function") {
          // Use text/plain Blob to avoid unnecessary CORS preflight on beacons.
          var blob = new Blob([body], { type: "text/plain" });
          if (navigator.sendBeacon(endpoint, blob)) return;
        }
      } catch (_err) {
        // Fall through to fetch fallback.
      }
      try {
        if (typeof fetch === "function") {
          fetch(endpoint, {
            method: "POST",
            body: body,
            headers: { "Content-Type": "text/plain" },
            keepalive: true,
            mode: "cors",
            credentials: "omit",
          }).catch(function () {});
        }
      } catch (_err) {
        // Never throw in customer pages.
      }
    }

    function trackPageview() {
      if (document.visibilityState === "prerender") return;
      var currentPath = window.location.pathname || "/";
      if (currentPath === lastSentPath) return;
      lastSentPath = currentPath;
      send(buildPayload(currentPath));
    }

    // Track SPA route changes via history API and popstate.
    if (window.history && typeof window.history.pushState === "function") {
      var origPush = window.history.pushState;
      window.history.pushState = function () {
        var result = origPush.apply(this, arguments);
        trackPageview();
        return result;
      };
    }
    if (window.history && typeof window.history.replaceState === "function") {
      var origReplace = window.history.replaceState;
      window.history.replaceState = function () {
        var result = origReplace.apply(this, arguments);
        trackPageview();
        return result;
      };
    }
    window.addEventListener("popstate", trackPageview);

    trackPageview();
  } catch (_err) {
    // Fail silently on customer websites.
  }
})();

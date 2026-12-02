"use strict";

const path = require("path");
const express = require("express");

const app = express();
const PORT = process.env.PORT || 3000;

const WEBSHARE_URL =
  "https://proxy.webshare.io/api/v2/proxy/list/?mode=direct&page=1&page_size=25";
const UPSTREAM_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 10000; // protects the upstream API from rapid refresh clicks

let cache = { at: 0, payload: null };

app.disable("x-powered-by");

// Basic security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
  );
  next();
});

function sendError(res, status, message) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ error: message });
}

app.get("/api/proxies", async (req, res) => {
  const apiKey = process.env.WEBSHARE_API_KEY;

  if (!apiKey || !apiKey.trim()) {
    return sendError(
      res,
      500,
      "Server is not configured: WEBSHARE_API_KEY environment variable is missing."
    );
  }

  const now = Date.now();
  if (cache.payload && now - cache.at < CACHE_TTL_MS) {
    res.setHeader("Cache-Control", "no-store");
    return res.json(cache.payload);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(WEBSHARE_URL, {
      method: "GET",
      headers: {
        Authorization: `Token ${apiKey.trim()}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (!upstream.ok) {
      // Never forward the upstream body or headers: keep the key and details private.
      let message = `Upstream proxy service responded with status ${upstream.status}.`;
      if (upstream.status === 401 || upstream.status === 403) {
        message =
          "Upstream rejected the credentials. Check that WEBSHARE_API_KEY is valid.";
      } else if (upstream.status === 429) {
        message = "Upstream rate limit reached. Please try again shortly.";
      }
      return sendError(res, 502, message);
    }

    let data;
    try {
      data = await upstream.json();
    } catch (e) {
      return sendError(res, 502, "Upstream returned an invalid response.");
    }

    const results = Array.isArray(data && data.results) ? data.results : [];
    const proxies = results.map((p) => ({
      ip: p.proxy_address || "",
      port: p.port,
      country: p.country_code || "",
      username: p.username || "",
      password: p.password || "",
      status: p.valid === false ? "offline" : "online",
    }));

    const payload = { count: proxies.length, proxies };
    cache = { at: Date.now(), payload };

    res.setHeader("Cache-Control", "no-store");
    return res.json(payload);
  } catch (err) {
    if (err && err.name === "AbortError") {
      return sendError(res, 504, "Upstream request timed out. Please try again.");
    }
    return sendError(res, 502, "Could not reach the upstream proxy service.");
  } finally {
    clearTimeout(timer);
  }
});

app.use("/api", (req, res) => sendError(res, 404, "Not found."));

app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m" }));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use((err, req, res, next) => {
  // eslint-disable-next-line no-unused-vars
  return sendError(res, 500, "Internal server error.");
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`FMPL Proxy listening on port ${PORT}`);
  if (!process.env.WEBSHARE_API_KEY) {
    console.warn("WARNING: WEBSHARE_API_KEY is not set. /api/proxies will return an error.");
  }
});

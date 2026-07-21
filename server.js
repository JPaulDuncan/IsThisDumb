#!/usr/bin/env node
// DejaView — minimal, dependency-free HTTP server.
// Serves the static UI and a JSON research endpoint.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname } from "node:path";
import { research, describeProvider } from "./lib/research.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
loadDotEnv(join(__dirname, ".env"));

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = join(__dirname, "public");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, engine: describeProvider() });
    }

    if (url.pathname === "/api/research") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "Use POST." });
      return await handleResearch(req, res);
    }

    if (req.method === "GET" || req.method === "HEAD") {
      return await serveStatic(url.pathname, res);
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("Unhandled error:", err);
    if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
  }
});

// ── Research endpoint: SSE progress + guardrails ─────────────────────────────
//
// The response is a Server-Sent-Events stream over the POST:
//   event: progress  data: {"type":"search","text":"searched: …"}
//   event: report    data: {…full graveyard report…}
//   event: error     data: {"error":"…"}
// Guardrails: per-IP rate limit, global concurrency cap, a 4-minute hard
// deadline, and a 24h cache keyed on the normalized idea (LLM calls are the
// expensive part — identical ideas shouldn't pay twice).

const RESEARCH_TIMEOUT_MS = 4 * 60_000;
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_MAX_RUNS = 6; // per IP per window
const MAX_CONCURRENT = 2;
const CACHE_TTL_MS = 24 * 60 * 60_000;
const CACHE_MAX_ENTRIES = 200;

const rateLog = new Map(); // ip -> [timestamps]
const reportCache = new Map(); // normalized idea -> { report, at }
let runningResearch = 0;

async function handleResearch(req, res) {
  const body = await readBody(req).catch(() => null);
  const idea = body && typeof body.idea === "string" ? body.idea.trim() : "";
  if (idea.length < 3) {
    return sendJson(res, 400, { error: "Describe your idea in a sentence or two." });
  }
  if (idea.length > 2000) {
    return sendJson(res, 400, { error: "That's a lot — keep the pitch under 2000 characters." });
  }

  const cacheKey = idea.toLowerCase().replace(/\s+/g, " ");
  const cached = cacheGet(cacheKey);

  // Guardrails apply only to runs that will actually hit an LLM — cached
  // replays and mock mode (no LLM, costs nothing) are exempt.
  const isMock = describeProvider().provider === "mock";
  if (!cached && !isMock) {
    if (!rateLimitAllow(clientIp(req))) {
      return sendJson(res, 429, {
        error: "The gravedigger needs a breather — try again in a few minutes.",
      });
    }
    if (runningResearch >= MAX_CONCURRENT) {
      return sendJson(res, 503, {
        error: "All shovels are in use right now — try again shortly.",
      });
    }
  }

  // Switch to SSE.
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const sse = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  if (cached) {
    sse("progress", { type: "stage", text: "Fresh from the archive (cached result)." });
    sse("report", { ...cached, _meta: { ...cached._meta, cached: true } });
    return res.end();
  }

  const clientGone = new AbortController();
  req.on("close", () => clientGone.abort());
  const signal = AbortSignal.any([
    clientGone.signal,
    AbortSignal.timeout(RESEARCH_TIMEOUT_MS),
  ]);

  runningResearch++;
  try {
    const report = await research(idea, {
      signal,
      onProgress: (ev) => sse("progress", ev),
    });
    cacheSet(cacheKey, report);
    sse("report", report);
  } catch (err) {
    if (clientGone.signal.aborted) return; // client hung up; nothing to say
    const msg =
      signal.aborted && !clientGone.signal.aborted
        ? "Research timed out after 4 minutes. Try a more specific pitch."
        : `Research failed: ${err.message}`;
    console.error("Research failed:", err.message);
    sse("error", { error: msg });
  } finally {
    runningResearch--;
    res.end();
  }
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function rateLimitAllow(ip) {
  const now = Date.now();
  const log = (rateLog.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (log.length >= RATE_MAX_RUNS) {
    rateLog.set(ip, log);
    return false;
  }
  log.push(now);
  rateLog.set(ip, log);
  if (rateLog.size > 5000) rateLog.clear(); // crude memory bound; fine for this scale
  return true;
}

function cacheGet(key) {
  const hit = reportCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    reportCache.delete(key);
    return null;
  }
  return hit.report;
}

function cacheSet(key, report) {
  reportCache.set(key, { report, at: Date.now() });
  while (reportCache.size > CACHE_MAX_ENTRIES) {
    reportCache.delete(reportCache.keys().next().value); // oldest insertion
  }
}

async function serveStatic(pathname, res) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  // Prevent path traversal: normalize and ensure it stays under PUBLIC_DIR.
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "Forbidden" });

  try {
    const data = await readFile(filePath);
    const type = MIME[extname(filePath)] || "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function sendJson(res, status, obj) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

// Minimal .env loader so `node server.js` "just works" without dotenv.
// Existing environment variables always win.
function loadDotEnv(path) {
  if (!existsSync(path)) return;
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith("#")) continue;
      const key = m[1];
      let val = m[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env) && val !== "") process.env[key] = val;
    }
  } catch (err) {
    console.warn("Could not read .env:", err.message);
  }
}

server.listen(PORT, () => {
  const engine = describeProvider();
  console.log(`\n  🪦  DejaView is open for business`);
  console.log(`      http://localhost:${PORT}`);
  console.log(`      engine: ${engine.label} (${engine.model})`);
  if (engine.provider === "mock") {
    console.log(`      ↳ no LLM configured — running on sample data.`);
    console.log(`        copy .env.example to .env and add a key for real research.`);
  }
  console.log("");
});

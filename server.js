#!/usr/bin/env node
// YayOrNay — minimal, dependency-free HTTP server.
// Serves the static UI and a JSON research endpoint.

import { createServer } from "node:http";
import { readFile, mkdir, writeFile, readdir, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname, sep } from "node:path";
import { research, describeProvider } from "./lib/research.js";
import {
  initSettings,
  settingsView,
  saveSettings,
  cfg,
  cfgInt,
  cfgUrl,
} from "./lib/settings.js";
import { webSearch } from "./lib/tools.js";
import { reportToMarkdown, reportFilename } from "./lib/report-md.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Loads .env, then layers saved Settings-screen values on top of it.
await initSettings({ envFile: join(__dirname, ".env") });

const PORT = Number(process.env.PORT) || 15730;
const PUBLIC_DIR = join(__dirname, "public");
const DATA_DIR = process.env.YAYORNAY_DATA_DIR || join(__dirname, "data");
const REPORTS_DIR = join(DATA_DIR, "reports");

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

    if (url.pathname === "/api/settings") {
      if (req.method === "GET") {
        return sendJson(res, 200, { port: PORT, settings: settingsView() });
      }
      if (req.method === "POST") {
        try {
          const body = await readBody(req);
          const settings = await saveSettings(body);
          return sendJson(res, 200, { ok: true, settings, engine: describeProvider() });
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
      }
      return sendJson(res, 405, { error: "Use GET or POST." });
    }

    if (url.pathname === "/api/settings/test") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "Use POST." });
      const body = await readBody(req).catch(() => ({}));
      return sendJson(res, 200, await testConnection(String(body.target || "")));
    }

    if (url.pathname === "/api/recent") {
      return sendJson(res, 200, { reports: reportIndex.slice(0, 12) });
    }

    // /api/report/<id>        → JSON record (the SPA's data source)
    // /api/report/<id>.md     → downloadable Markdown "final report"
    // /api/report/<id>.json   → downloadable raw JSON
    const reportMatch = url.pathname.match(
      /^\/api\/report\/([A-Za-z0-9_-]{4,24})(\.md|\.json)?$/
    );
    if (reportMatch) {
      const [, id, ext] = reportMatch;
      const record = await loadReport(id);
      if (!record) return sendJson(res, 404, { error: "No such report." });
      if (ext === ".md") {
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename="${reportFilename(record, "md")}"`,
        });
        return res.end(reportToMarkdown(record));
      }
      if (ext === ".json") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="${reportFilename(record, "json")}"`,
        });
        return res.end(JSON.stringify(record, null, 2));
      }
      return sendJson(res, 200, record);
    }

    if (req.method === "GET" || req.method === "HEAD") {
      // Permalink pages are the SPA — the client reads the id from the path.
      if (/^\/r\/[A-Za-z0-9_-]{4,24}$/.test(url.pathname)) {
        return await serveStatic("/index.html", res);
      }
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

// Guardrails read config at call time so the Settings screen can change them
// without a restart. Defaults live in lib/settings.js SETTING_DEFS — only.
const researchTimeoutMs = () => cfgInt("YAYORNAY_TIMEOUT_SEC") * 1000;
const rateWindowMs = () => cfgInt("YAYORNAY_RATE_WINDOW_MIN") * 60_000;
const rateMaxRuns = () => cfgInt("YAYORNAY_RATE_MAX");
const maxConcurrent = () => cfgInt("YAYORNAY_MAX_CONCURRENT");
const cacheTtlMs = () => cfgInt("YAYORNAY_CACHE_TTL_HOURS") * 60 * 60_000;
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
    if (runningResearch >= maxConcurrent()) {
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
    AbortSignal.timeout(researchTimeoutMs()),
  ]);

  runningResearch++;
  try {
    const report = await research(idea, {
      signal,
      onProgress: (ev) => sse("progress", ev),
    });
    const id = await saveReport(idea, report);
    if (id) report._meta.report_id = id;
    cacheSet(cacheKey, report);
    sse("report", report);
  } catch (err) {
    if (clientGone.signal.aborted) return; // client hung up; nothing to say
    const msg =
      signal.aborted && !clientGone.signal.aborted
        ? `Research timed out after ${Math.round(researchTimeoutMs() / 60000)} minutes. Try a more specific pitch.`
        : `Research failed: ${err.message}`;
    console.error("Research failed:", err.message);
    sse("error", { error: msg });
  } finally {
    runningResearch--;
    res.end();
  }
}

// ── Settings connection tests ────────────────────────────────────────────────
// Cheap live checks so the Settings screen can verify credentials/endpoints
// without burning a full research run.

async function testConnection(target) {
  try {
    if (target === "anthropic") {
      const key = process.env.ANTHROPIC_API_KEY;
      if (!key) return { ok: false, detail: "No API key configured — save one first." };
      const res = await fetch(`${cfgUrl("ANTHROPIC_BASE_URL")}/v1/models?limit=1`, {
        signal: AbortSignal.timeout(10_000),
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      });
      if (res.status === 401) return { ok: false, detail: "Key rejected (401)." };
      if (!res.ok) return { ok: false, detail: `API answered HTTP ${res.status}.` };
      return { ok: true, detail: "Key accepted — Claude is reachable." };
    }
    if (target === "ollama") {
      const res = await fetch(`${cfgUrl("OLLAMA_HOST")}/api/tags`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return { ok: false, detail: `Ollama answered HTTP ${res.status}.` };
      const data = await res.json().catch(() => ({}));
      const model = cfg("OLLAMA_MODEL");
      const names = (data.models || []).map((m) => m.name || "");
      const found = names.some((n) => n === model || n.startsWith(`${model}:`));
      return {
        ok: true,
        detail: found
          ? `Ollama reachable — model "${model}" is installed.`
          : `Ollama reachable, but "${model}" isn't pulled yet (ollama pull ${model}).`,
      };
    }
    if (target === "search") {
      const results = await webSearch("startup shutdown history");
      return results.length
        ? { ok: true, detail: `Search chain working — ${results.length} results.` }
        : { ok: false, detail: "Search chain returned no results." };
    }
    return { ok: false, detail: `Unknown test target "${target}".` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function rateLimitAllow(ip) {
  const now = Date.now();
  const windowMs = rateWindowMs();
  const log = (rateLog.get(ip) || []).filter((t) => now - t < windowMs);
  if (log.length >= rateMaxRuns()) {
    rateLog.set(ip, log);
    return false;
  }
  log.push(now);
  rateLog.set(ip, log);
  if (rateLog.size > 5000) {
    // Memory bound: drop IPs with no activity inside the window (instead of
    // wiping everyone's counters, which would let an attacker reset theirs).
    for (const [k, ts] of rateLog) {
      if (!ts.some((t) => now - t < windowMs)) rateLog.delete(k);
    }
  }
  return true;
}

// ── Permalink store ──────────────────────────────────────────────────────────
// Every completed report is written to data/reports/<id>.json and gets a
// stable /r/<id> permalink. reportIndex (newest first) powers /api/recent.

const REPORTS_MAX_FILES = 500;
let reportIndex = []; // [indexEntry, …] newest first

// The /api/recent summary shape, derived from a stored record exactly one way.
function indexEntry(record) {
  return {
    id: record.id,
    idea_summary: record.report?.idea_summary || record.idea || "",
    graveyard_score: record.report?.graveyard_score ?? null,
    created_at: record.created_at,
  };
}

async function initReportStore() {
  await mkdir(REPORTS_DIR, { recursive: true });
  const entries = [];
  for (const file of await readdir(REPORTS_DIR)) {
    if (!file.endsWith(".json")) continue;
    try {
      entries.push(indexEntry(JSON.parse(await readFile(join(REPORTS_DIR, file), "utf8"))));
    } catch {
      /* skip corrupt files */
    }
  }
  entries.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  reportIndex = entries;
}

async function saveReport(idea, report) {
  try {
    const id = randomBytes(6).toString("base64url");
    const record = { id, idea, created_at: new Date().toISOString(), report };
    await writeFile(join(REPORTS_DIR, `${id}.json`), JSON.stringify(record));
    reportIndex.unshift(indexEntry(record));
    while (reportIndex.length > REPORTS_MAX_FILES) {
      const evicted = reportIndex.pop();
      unlink(join(REPORTS_DIR, `${evicted.id}.json`)).catch(() => {});
    }
    return id;
  } catch (err) {
    console.warn("Could not persist report:", err.message);
    return null; // permalinks are a bonus, never a blocker
  }
}

async function loadReport(id) {
  try {
    return JSON.parse(await readFile(join(REPORTS_DIR, `${id}.json`), "utf8"));
  } catch {
    return null;
  }
}

function cacheGet(key) {
  const ttl = cacheTtlMs();
  if (ttl === 0) return null; // caching disabled from Settings
  const hit = reportCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > ttl) {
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
  // Prevent path traversal: normalize and require the result to stay strictly
  // under PUBLIC_DIR (the + sep stops sibling-dir prefix matches like
  // /path/public-evil passing a bare startsWith(/path/public) check).
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + sep)) return sendJson(res, 403, { error: "Forbidden" });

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
      if (raw.length > 1_000_000) {
        reject(new Error("Body too large"));
        req.destroy(); // stop consuming — don't buffer the rest of the flood
      }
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

await initReportStore().catch((err) =>
  console.warn("Report store unavailable:", err.message)
);

server.listen(PORT, () => {
  const engine = describeProvider();
  console.log(`\n  🪦  YayOrNay is open for business`);
  console.log(`      http://localhost:${PORT}`);
  console.log(`      engine: ${engine.label} (${engine.model})`);
  if (engine.provider === "mock") {
    console.log(`      ↳ no LLM configured — running on sample data.`);
    console.log(`        copy .env.example to .env and add a key for real research.`);
  }
  console.log("");
});

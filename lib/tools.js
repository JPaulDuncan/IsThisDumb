// Client-side research tools for local models.
//
// The frontier engine gets Anthropic's server-side web_search / web_fetch
// tools for free. Local models (Ollama) have no such luxury, so we give them
// the same capabilities client-side, with zero dependencies:
//
//   • web_search — keyless search via DuckDuckGo's HTML endpoint
//   • web_fetch  — fetch a URL and reduce it to readable text
//
// Both are exposed to the model in Ollama's (OpenAI-style) function-tool
// format and executed here by runTool().

const FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_CHARS = 6_000; // keep pages from flooding a small context window
const MAX_RESULTS = 8;
const USER_AGENT =
  "Mozilla/5.0 (compatible; YayOrNay/1.0; +https://github.com/yayornay) research-agent";

// ── Tool definitions (what the model sees) ──────────────────────────────────

export const TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the web. Use this to find companies that previously attempted an idea, their founding/shutdown dates, funding, and outcomes. Returns a list of results with title, url, and snippet.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              'The search query, e.g. "grocery delivery startup shut down site:techcrunch.com"',
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "Fetch a web page by URL and return its readable text (truncated). Use this to read an article found via web_search for dates, outcomes, and details.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "The absolute http(s) URL to fetch." },
        },
        required: ["url"],
      },
    },
  },
];

// ── Execution ───────────────────────────────────────────────────────────────

export async function runTool(name, args, { signal } = {}) {
  try {
    if (name === "web_search") {
      const query = String(args?.query ?? "").trim();
      if (!query) return "error: web_search requires a non-empty 'query'.";
      return formatResults(await webSearch(query, { signal }));
    }
    if (name === "web_fetch") {
      const url = String(args?.url ?? "").trim();
      if (!/^https?:\/\//i.test(url)) {
        return "error: web_fetch requires an absolute http(s) 'url'.";
      }
      return await webFetch(url, { signal });
    }
    return `error: unknown tool "${name}".`;
  } catch (err) {
    // Tools never throw at the loop level — the model gets the error text and
    // can adapt (retry, rephrase, or answer from what it has).
    return `error: ${err.message}`;
  }
}

// ── web_search — a fallback chain of backends ───────────────────────────────
//
// Keyless DDG scraping is a single point of failure (rate limits, CAPTCHAs,
// markup drift), so search runs through a chain and returns the first backend
// that produces results:
//
//   1. Brave Search API   — only if BRAVE_API_KEY is set (most reliable)
//   2. DuckDuckGo HTML    — keyless, default
//   3. DuckDuckGo Lite    — keyless, different endpoint + markup
//   4. SearXNG            — only if SEARXNG_URL points at an instance
//
// A backend "fails" by throwing or returning zero results; the chain moves on.

export async function webSearch(query, { signal } = {}) {
  let lastErr = null;
  for (const backend of searchBackends()) {
    try {
      const results = await backend.run(query, signal);
      if (results.length) return results.slice(0, MAX_RESULTS);
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw new Error(`all search backends failed (last: ${lastErr.message})`);
  return [];
}

function searchBackends() {
  const chain = [];
  if (process.env.BRAVE_API_KEY) chain.push({ name: "brave", run: braveSearch });
  chain.push({ name: "ddg-html", run: ddgHtmlSearch });
  chain.push({ name: "ddg-lite", run: ddgLiteSearch });
  if (process.env.SEARXNG_URL) chain.push({ name: "searxng", run: searxngSearch });
  return chain;
}

async function ddgHtmlSearch(query, signal) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    signal: withTimeout(signal),
    headers: { "user-agent": USER_AGENT, accept: "text/html" },
  });
  if (!res.ok) throw new Error(`ddg-html HTTP ${res.status}`);
  return parseDuckDuckGoHtml(await res.text());
}

async function ddgLiteSearch(query, signal) {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    signal: withTimeout(signal),
    headers: { "user-agent": USER_AGENT, accept: "text/html" },
  });
  if (!res.ok) throw new Error(`ddg-lite HTTP ${res.status}`);
  return parseDdgLiteHtml(await res.text());
}

async function braveSearch(query, signal) {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}`;
  const res = await fetch(url, {
    signal: withTimeout(signal),
    headers: {
      accept: "application/json",
      "x-subscription-token": process.env.BRAVE_API_KEY,
    },
  });
  if (!res.ok) throw new Error(`brave HTTP ${res.status}`);
  const data = await res.json();
  return (data?.web?.results || []).map((r) => ({
    title: htmlToText(r.title || ""),
    url: r.url,
    snippet: htmlToText(r.description || ""),
  }));
}

async function searxngSearch(query, signal) {
  const base = process.env.SEARXNG_URL.replace(/\/$/, "");
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`;
  const res = await fetch(url, {
    signal: withTimeout(signal),
    headers: { accept: "application/json", "user-agent": USER_AGENT },
  });
  if (!res.ok) throw new Error(`searxng HTTP ${res.status}`);
  const data = await res.json();
  return (data?.results || []).map((r) => ({
    title: r.title || "",
    url: r.url,
    snippet: r.content || "",
  }));
}

// Both DDG endpoints render hits as an anchor (title + possibly-redirect
// href) with a snippet element nearby; only the markup details differ. This
// shared pairer walks anchors in order and matches snippets positionally.
function pairSearchResults(html, anchorRe, snippetRe, pick) {
  const snippets = [];
  for (const m of html.matchAll(snippetRe)) snippets.push(htmlToText(m[1]));

  const results = [];
  let i = 0;
  for (const m of html.matchAll(anchorRe)) {
    const { href, title } = pick(m);
    const url = decodeDdgHref(href);
    const text = htmlToText(title);
    if (!url || !text) continue;
    results.push({ title: text, url, snippet: snippets[i] || "" });
    i++;
  }
  return results;
}

// Exported for tests. DDG's HTML endpoint: class "result__a" anchors with
// sibling "result__snippet" elements.
export function parseDuckDuckGoHtml(html) {
  return pairSearchResults(
    html,
    /<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g,
    /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div|span)>/g,
    (m) => ({ href: m[1], title: m[2] })
  );
}

// Exported for tests. DDG *Lite*: table markup, "result-link" anchors with
// either quote style and either attribute order, "result-snippet" cells.
export function parseDdgLiteHtml(html) {
  return pairSearchResults(
    html,
    /<a[^>]*class=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>|<a[^>]*href=['"]([^'"]+)['"][^>]*class=['"][^'"]*\bresult-link\b[^'"]*['"][^>]*>([\s\S]*?)<\/a>/g,
    /class=['"][^'"]*\bresult-snippet\b[^'"]*['"][^>]*>([\s\S]*?)<\/(?:td|div|span)>/g,
    (m) => ({ href: m[1] ?? m[3], title: m[2] ?? m[4] })
  );
}

// DDG hrefs are redirects like //duckduckgo.com/l/?uddg=<encoded-url>&rut=…
function decodeDdgHref(href) {
  try {
    const abs = href.startsWith("//") ? `https:${href}` : href;
    const u = new URL(abs, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return decodeURIComponent(uddg);
    if (/^https?:$/.test(u.protocol) && !u.hostname.endsWith("duckduckgo.com")) {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function formatResults(results) {
  if (!results.length) return "No results found. Try a different query.";
  return results
    .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`.trim())
    .join("\n\n");
}

// ── web_fetch ───────────────────────────────────────────────────────────────

const MAX_FETCH_BYTES = 5_000_000; // refuse to buffer huge downloads

export async function webFetch(url, { signal } = {}) {
  const res = await fetch(url, {
    signal: withTimeout(signal),
    redirect: "follow",
    headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,*/*" },
  });
  if (!res.ok) throw new Error(`fetch failed (HTTP ${res.status}) for ${url}`);

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_FETCH_BYTES) {
    throw new Error(`page too large (${Math.round(declared / 1e6)}MB) — pick a smaller source`);
  }

  const type = res.headers.get("content-type") || "";
  const body = await readCapped(res, MAX_FETCH_BYTES);
  const text = type.includes("html") || /^\s*</.test(body) ? htmlToText(body) : body;
  const trimmed = text.trim();
  if (!trimmed) return "(page fetched but contained no readable text)";
  return trimmed.length > MAX_FETCH_CHARS
    ? `${trimmed.slice(0, MAX_FETCH_CHARS)}\n…[truncated]`
    : trimmed;
}

// ── helpers ─────────────────────────────────────────────────────────────────

// Read a response body but stop buffering past `cap` bytes — a chunked
// response with no content-length can't flood memory.
async function readCapped(res, cap) {
  const reader = res.body?.getReader?.();
  if (!reader) return res.text(); // non-stream body (tests, exotic fetch impls)
  const decoder = new TextDecoder();
  let out = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (bytes > cap) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  return out + decoder.decode();
}

export function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => safeFromCharCode(n))
    .replace(/[ \t\r\f]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safeFromCharCode(n) {
  const code = Number(n);
  return Number.isFinite(code) && code > 8 && code < 0x10ffff
    ? String.fromCodePoint(code)
    : " ";
}

function withTimeout(signal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

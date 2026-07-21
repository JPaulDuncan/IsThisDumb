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
  "Mozilla/5.0 (compatible; DejaView/1.0; +https://github.com/dejaview) research-agent";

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

// ── web_search ──────────────────────────────────────────────────────────────

export async function webSearch(query, { signal } = {}) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    signal: withTimeout(signal),
    headers: { "user-agent": USER_AGENT, accept: "text/html" },
  });
  if (!res.ok) throw new Error(`search failed (HTTP ${res.status})`);
  return parseDuckDuckGoHtml(await res.text()).slice(0, MAX_RESULTS);
}

// Exported for tests. DDG's HTML endpoint renders each hit as an anchor with
// class "result__a" (title + redirect href) and a sibling "result__snippet".
export function parseDuckDuckGoHtml(html) {
  const results = [];
  const anchorRe =
    /<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe =
    /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div|span)>/g;

  const snippets = [];
  for (const m of html.matchAll(snippetRe)) snippets.push(htmlToText(m[1]));

  let i = 0;
  for (const m of html.matchAll(anchorRe)) {
    const href = decodeDdgHref(m[1]);
    const title = htmlToText(m[2]);
    if (!href || !title) continue;
    results.push({ title, url: href, snippet: snippets[i] || "" });
    i++;
  }
  return results;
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

export async function webFetch(url, { signal } = {}) {
  const res = await fetch(url, {
    signal: withTimeout(signal),
    redirect: "follow",
    headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,*/*" },
  });
  if (!res.ok) throw new Error(`fetch failed (HTTP ${res.status}) for ${url}`);

  const type = res.headers.get("content-type") || "";
  const body = await res.text();
  const text = type.includes("html") || /^\s*</.test(body) ? htmlToText(body) : body;
  const trimmed = text.trim();
  if (!trimmed) return "(page fetched but contained no readable text)";
  return trimmed.length > MAX_FETCH_CHARS
    ? `${trimmed.slice(0, MAX_FETCH_CHARS)}\n…[truncated]`
    : trimmed;
}

// ── helpers ─────────────────────────────────────────────────────────────────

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

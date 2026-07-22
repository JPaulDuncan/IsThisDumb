// YayOrNay research engine.
//
// Given a startup idea, produce a structured "graveyard report": the real
// companies that tried it before, when they operated, when they died, and who
// survived. Three interchangeable backends:
//
//   • anthropic — a frontier Claude model with the live web-search tool. This
//                 is the only one that finds *real, current* predecessors.
//   • ollama    — a local model with the SAME research toolkit, provided
//                 client-side (lib/tools.js): keyless web_search + web_fetch
//                 driven through Ollama's tool-calling loop. Models without
//                 tool support fall back to offline reasoning automatically.
//   • mock      — no LLM at all. Returns a plausible, clearly-labelled sample
//                 so the UI is fully explorable with zero setup.

import { TOOL_DEFS, runTool } from "./tools.js";
import { cfg, cfgInt, cfgUrl } from "./settings.js";

const SCHEMA_DOC = `Return ONLY a single JSON object (no markdown, no prose before or after) with this exact shape:
{
  "idea_summary": string,          // one crisp sentence restating the idea
  "verdict": string,               // a punchy 1-2 sentence take on how crowded this graveyard is
  "graveyard_score": number,       // 0-100. 0 = wide open, virgin territory. 100 = a mass grave of failed attempts.
  "predecessors": [
    {
      "name": string,              // company / product name
      "what_they_did": string,     // one sentence on what they actually built
      "founded": number | null,    // year founded (integer) or null if unknown
      "ended": number | null,      // year they shut down / were acquired, or null if still operating
      "status": "dead" | "acquired" | "pivoted" | "alive",
      "outcome": string,           // what happened — shutdown reason, acquirer + price, pivot, or current state
      "lesson": string,            // the one thing this attempt teaches the new founder
      "sources": [ string ]        // 1-3 URLs of the sources you actually used to verify this company; [] if none
    }
  ],
  "takeaways": [ string ],         // 2-4 hard-won lessons distilled across all the attempts
  "why_now": string,               // 1-3 sentences: what has materially changed since those attempts (cost curves, platform shifts, behavior, regulation) that could make this time different — or an empty string if honestly nothing has
  "differentiators": [             // 2-4 concrete pivots that would make THIS attempt unique
    {
      "angle": string,             // the differentiator in one short, specific phrase (a positioning, model, wedge, or constraint — not generic advice)
      "why": string                // why this dodges the specific failure(s) in the graveyard above — name the predecessor(s) it learns from
    }
  ]
}
Order predecessors roughly by relevance. Include survivors (status "alive" or "acquired") as well as the dead — knowing who won matters as much as who died. Aim for 4-8 predecessors when the space is well-trodden; fewer (or an empty array) if the idea is genuinely novel, and say so in the verdict. Never invent companies: if you are not confident a company was real, leave it out. Differentiators must be earned from the evidence: each one should neutralize a failure mode that actually killed a predecessor (or exploit a gap the survivors left open) — no "focus on quality" filler.`;

const SYSTEM_PROMPT = `You are YayOrNay, a research analyst who specializes in startup post-mortems. A founder describes an idea and you dig up its real-world predecessors — the companies that already tried this, when they operated, when they died, and who is still standing. You are blunt, specific, and allergic to hype. You care about dates, outcomes, and the actual reasons things failed or won. ${SCHEMA_DOC}`;

function buildUserPrompt(idea) {
  return `The founder's idea:\n\n"""${idea}"""\n\nResearch its real-world predecessors and return the graveyard report as JSON.`;
}

// ── Provider selection ──────────────────────────────────────────────────────

export function resolveProvider() {
  const explicit = cfg("YAYORNAY_PROVIDER").toLowerCase();
  if (explicit && explicit !== "auto") return explicit;
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.OLLAMA_HOST) return "ollama";
  return "mock";
}

export function describeProvider() {
  const provider = resolveProvider();
  switch (provider) {
    case "anthropic":
      return {
        provider,
        label: "Claude + live web search",
        model: cfg("ANTHROPIC_MODEL"),
        web: true,
      };
    case "ollama": {
      const tools = localToolsEnabled();
      return {
        provider,
        label: tools
          ? "Local Ollama + web tools"
          : "Local Ollama (offline reasoning)",
        model: cfg("OLLAMA_MODEL"),
        web: tools,
      };
    }
    default:
      return {
        provider: "mock",
        label: "Mock (no LLM configured)",
        model: "sample-data",
        web: false,
      };
  }
}

// ── Public entry point ──────────────────────────────────────────────────────
//
// onProgress (optional) receives {type, text} events as the research runs:
//   type: "stage" (phase change) | "search" (query issued) | "fetch" (page read)

export async function research(idea, { signal, onProgress } = {}) {
  const emit = makeEmitter(onProgress);
  const provider = resolveProvider();
  const started = Date.now();
  let report;
  if (provider === "anthropic") report = await researchWithAnthropic(idea, signal, emit);
  else if (provider === "ollama") report = await researchWithOllama(idea, signal, emit);
  else report = await mockReport(idea, emit);

  const meta = describeProvider();
  return {
    ...normalizeReport(report, idea),
    _meta: { ...meta, elapsed_ms: Date.now() - started },
  };
}

function makeEmitter(onProgress) {
  if (typeof onProgress !== "function") return () => {};
  return (type, text) => {
    try {
      onProgress({ type, text });
    } catch {
      /* progress is best-effort; never let a listener kill the research */
    }
  };
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return String(url).slice(0, 60);
  }
}

// ── Anthropic (frontier + web search) ───────────────────────────────────────

async function researchWithAnthropic(idea, signal, emit = () => {}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const baseUrl = cfgUrl("ANTHROPIC_BASE_URL");
  const model = cfg("ANTHROPIC_MODEL");

  const messages = [{ role: "user", content: buildUserPrompt(idea) }];
  // The 2026 web tools include dynamic filtering and run server-side. Same
  // tool surface as the local engine — and the same Settings-screen budget:
  // "max tool calls" caps each web tool's server-side usage here too.
  const maxUses = maxToolCalls();
  const tools = [
    { type: "web_search_20260209", name: "web_search", max_uses: maxUses },
    { type: "web_fetch_20260209", name: "web_fetch", max_uses: maxUses },
  ];

  let final = null;
  // The server runs its own search loop; if it hits its iteration cap it returns
  // stop_reason "pause_turn" and we resend to let it continue.
  for (let turn = 0; turn < 6; turn++) {
    emit(
      "stage",
      turn === 0
        ? "Claude is digging (live web search)…"
        : `Still digging — research round ${turn + 1}…`
    );
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 6000,
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        system: SYSTEM_PROMPT,
        tools,
        messages,
      }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Anthropic API ${res.status}: ${detail.slice(0, 500)}`);
    }
    const data = await res.json();

    // Report the searches/fetches Claude actually performed this round.
    for (const block of data.content || []) {
      if (block.type !== "server_tool_use") continue;
      if (block.name === "web_search" && block.input?.query) {
        emit("search", `searched: ${block.input.query}`);
      } else if (block.name === "web_fetch" && block.input?.url) {
        emit("fetch", `read: ${hostOf(block.input.url)}`);
      }
    }

    if (data.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: data.content });
      continue;
    }
    if (data.stop_reason === "refusal") {
      throw new Error("The model declined to research this idea.");
    }
    final = data;
    break;
  }

  if (!final) throw new Error("Research did not converge (too many search rounds).");
  const text = (final.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  return parseJsonObject(text);
}

// ── Ollama (local, with the same research toolkit as the frontier path) ─────
//
// Local models get web_search + web_fetch as client-side tools (lib/tools.js)
// through Ollama's tool-calling protocol, so a llama3.1/qwen2.5-class model
// can do real web research just like Claude does. Models that don't support
// tool calling fall back to a plain offline completion automatically.

function localToolsEnabled() {
  return cfg("YAYORNAY_LOCAL_TOOLS").toLowerCase() !== "off";
}

const LOCAL_TOOLS_NOTE = `\n\nYou have two tools: web_search (find sources) and web_fetch (read a page). USE THEM — search for the idea's category plus words like "startup", "shut down", "acquired", "competitors", then fetch the most promising results to confirm names, dates, and outcomes before writing the report. Do not rely on memory alone. Record the URLs you actually used in each predecessor's "sources" array. When you have enough evidence (or the tool budget note appears), stop calling tools and output the final JSON object.`;

// Budgets are read at call time so the Settings screen can adjust them live.
const maxToolRounds = () => cfgInt("YAYORNAY_TOOL_ROUNDS"); // model turns that may contain tool calls
const maxToolCalls = () => cfgInt("YAYORNAY_TOOL_CALLS"); // total tool executions per run

// Ollama's default context window (2-4K tokens) is far too small for a
// research loop that feeds multi-page tool results back in — early evidence
// would silently fall out of context. 16K is a safe floor for tool work.
function ollamaOptions(temperature) {
  return { temperature, num_ctx: cfgInt("OLLAMA_NUM_CTX") };
}

async function researchWithOllama(idea, signal, emit = () => {}) {
  const host = cfgUrl("OLLAMA_HOST");
  const model = cfg("OLLAMA_MODEL");

  if (localToolsEnabled()) {
    try {
      return await ollamaToolLoop(host, model, idea, signal, emit);
    } catch (err) {
      if (!isNoToolSupportError(err)) throw err;
      console.warn(
        `[yayornay] ${model} does not support tool calling — falling back to offline reasoning.`
      );
      emit("stage", "This model can't use tools — reasoning from memory instead…");
    }
  }
  return ollamaPlain(host, model, idea, signal);
}

async function ollamaToolLoop(host, model, idea, signal, emit = () => {}) {
  const messages = [
    { role: "system", content: SYSTEM_PROMPT + LOCAL_TOOLS_NOTE },
    { role: "user", content: buildUserPrompt(idea) },
  ];

  let toolCalls = 0;
  for (let round = 0; round < maxToolRounds(); round++) {
    emit(
      "stage",
      round === 0 ? `Local model (${model}) is thinking…` : `Research round ${round + 1}…`
    );
    const msg = await ollamaChat(host, signal, {
      model,
      stream: false,
      options: ollamaOptions(0.4),
      tools: TOOL_DEFS,
      messages,
    });
    messages.push(msg);

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length === 0) {
      // Model is done researching — its content should be (or contain) the report.
      try {
        return parseJsonObject(msg.content || "");
      } catch {
        return finalizeOllamaJson(host, model, messages, signal);
      }
    }

    for (const call of calls) {
      const name = call?.function?.name || "";
      const args = coerceArgs(call?.function?.arguments);
      let result;
      if (toolCalls >= maxToolCalls()) {
        result =
          "Tool budget exhausted. Stop calling tools and output the final JSON report now, using the evidence gathered so far.";
      } else {
        toolCalls++;
        if (name === "web_search") emit("search", `searched: ${args?.query ?? ""}`);
        else if (name === "web_fetch") emit("fetch", `read: ${hostOf(args?.url)}`);
        result = await runTool(name, args, { signal });
      }
      messages.push({ role: "tool", tool_name: name, content: result });
    }
  }

  // Ran out of rounds while the model was still digging — force the report.
  return finalizeOllamaJson(host, model, messages, signal);
}

// One last constrained call: no tools, format:"json", so we always land on
// a parseable report even if the model rambled during research.
async function finalizeOllamaJson(host, model, messages, signal) {
  const msg = await ollamaChat(host, signal, {
    model,
    stream: false,
    format: "json",
    options: ollamaOptions(0.2),
    messages: [
      ...messages,
      {
        role: "user",
        content:
          "Research is over. Using the evidence above, return the final graveyard report now as the single JSON object described in the system prompt. JSON only — no prose, no tool calls.",
      },
    ],
  });
  return parseJsonObject(msg.content || "");
}

async function ollamaPlain(host, model, idea, signal) {
  const msg = await ollamaChat(host, signal, {
    model,
    stream: false,
    format: "json",
    options: ollamaOptions(0.4),
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt(idea) },
    ],
  });
  return parseJsonObject(msg.content || "");
}

async function ollamaChat(host, signal, body) {
  const res = await fetch(`${host}/api/chat`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Ollama ${res.status}: ${detail.slice(0, 500)}`);
  }
  const data = await res.json();
  if (!data?.message) throw new Error("Ollama returned no message.");
  return data.message;
}

// Ollama rejects `tools` for models that weren't trained on tool calling,
// e.g. `{"error":"registry.ollama.ai/... does not support tools"}`.
function isNoToolSupportError(err) {
  return /does not support tools/i.test(String(err?.message || ""));
}

// Tool-call arguments usually arrive as a parsed object, but some models/
// versions send a JSON string.
function coerceArgs(args) {
  if (args && typeof args === "object") return args;
  if (typeof args === "string") {
    try {
      return JSON.parse(args);
    } catch {
      return {};
    }
  }
  return {};
}

// ── Mock (no LLM) ───────────────────────────────────────────────────────────

async function mockReport(idea, emit = () => {}) {
  // YAYORNAY_MOCK_FAST=1 skips the staged delays (CI / smoke tests).
  const fast = process.env.YAYORNAY_MOCK_FAST === "1";
  const sleep = (ms) => (fast ? null : new Promise((r) => setTimeout(r, ms)));
  emit("stage", "No LLM configured — staging a sample dig…");
  await sleep(350);
  emit("search", "searched: (sample) grocery delivery startups that shut down");
  await sleep(350);
  emit("fetch", "read: (sample) en.wikipedia.org");
  await sleep(300);
  const trimmed = (idea || "your idea").trim();
  return {
    idea_summary: `A take on: ${trimmed}`,
    verdict:
      "This is sample data — no LLM is configured, so YayOrNay can't actually research your idea yet. Set ANTHROPIC_API_KEY (or point it at a local Ollama) to exhume the real graveyard.",
    graveyard_score: 62,
    predecessors: [
      {
        name: "Webvan",
        what_they_did: "1990s online grocery delivery with its own warehouses and fleet.",
        founded: 1996,
        ended: 2001,
        status: "dead",
        outcome: "Burned ~$800M building infrastructure ahead of demand; filed for bankruptcy.",
        lesson: "Don't pour capital into physical infrastructure before demand is proven.",
        sources: ["https://en.wikipedia.org/wiki/Webvan"],
      },
      {
        name: "Instacart",
        what_they_did: "Asset-light grocery delivery using a shopper marketplace instead of warehouses.",
        founded: 2012,
        ended: null,
        status: "alive",
        outcome: "The same category done capital-light; went public in 2023.",
        lesson: "Timing and a lighter model beat being first with a heavy one.",
        sources: ["https://en.wikipedia.org/wiki/Instacart"],
      },
      {
        name: "Kozmo.com",
        what_they_did: "On-demand delivery of small goods with no minimum order.",
        founded: 1998,
        ended: 2001,
        status: "dead",
        outcome: "Unit economics never worked; shut down in the dot-com bust.",
        lesson: "Free/instant delivery with no minimums quietly destroys margins.",
        sources: ["https://en.wikipedia.org/wiki/Kozmo.com"],
      },
    ],
    takeaways: [
      "Being early is not the same as being right — the winner usually shows up later and lighter.",
      "Most graveyards are full of correct ideas with broken unit economics or bad timing.",
      "Configure a real LLM to replace this sample with your idea's actual predecessors.",
    ],
    why_now:
      "Sample answer: smartphone ubiquity, mature gig-labor marketplaces, and cheap routing software mean the delivery economics of 2001 no longer apply — the question is whether they apply well enough.",
    differentiators: [
      {
        angle: "Pre-committed subscription routes instead of on-demand chaos",
        why: "Webvan and Kozmo died on unpredictable demand against fixed capacity. Weekly scheduled deliveries invert that — demand is known before a single van rolls.",
      },
      {
        angle: "Start asset-light in one dense zip code",
        why: "Instacart won the category by refusing to build infrastructure until demand proved itself. Copy the sequencing, not just the idea.",
      },
      {
        angle: "Charge for delivery from day one",
        why: "Kozmo's free-delivery-no-minimums promise was the actual cause of death. A visible fee filters for customers whose economics work.",
      },
    ],
  };
}

// ── Normalization + parsing helpers ─────────────────────────────────────────

function parseJsonObject(text) {
  if (!text) throw new Error("The model returned an empty response.");
  // Strip common code-fence wrappers, then grab the outermost {...}.
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("Could not find a JSON object in the model's response.");
  }
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new Error(`The model returned invalid JSON: ${err.message}`);
  }
}

function toIntOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = parseInt(String(v).match(/\d{4}/)?.[0] ?? v, 10);
  return Number.isFinite(n) ? n : null;
}

const VALID_STATUS = new Set(["dead", "acquired", "pivoted", "alive"]);

const MAX_PREDECESSORS = 12;
const MAX_TAKEAWAYS = 6;
const MAX_DIFFERENTIATORS = 4;

// Accepts objects ({angle, why} — with title/reason aliases) or bare strings;
// drops anything without an angle.
function normalizeDifferentiators(v) {
  if (!Array.isArray(v)) return [];
  return v
    .map((d) => {
      if (typeof d === "string") return { angle: d.trim(), why: "" };
      if (d && typeof d === "object") {
        return {
          angle: String(d.angle || d.title || "").trim(),
          why: String(d.why || d.reason || "").trim(),
        };
      }
      return null;
    })
    .filter((d) => d && d.angle)
    .slice(0, MAX_DIFFERENTIATORS);
}

function normalizeReport(raw, idea) {
  const r = raw && typeof raw === "object" ? raw : {};
  const predecessors = Array.isArray(r.predecessors) ? r.predecessors : [];
  const clean = predecessors
    .filter((p) => p && p.name)
    .slice(0, MAX_PREDECESSORS)
    .map((p) => {
      const status = VALID_STATUS.has(p.status) ? p.status : inferStatus(p);
      return {
        name: String(p.name).trim(),
        what_they_did: String(p.what_they_did || "").trim(),
        founded: toIntOrNull(p.founded),
        ended: toIntOrNull(p.ended),
        status,
        outcome: String(p.outcome || "").trim(),
        lesson: String(p.lesson || "").trim(),
        sources: normalizeSources(p.sources ?? p.source),
      };
    });

  let score = Number(r.graveyard_score);
  if (!Number.isFinite(score)) score = Math.min(100, clean.length * 15);
  score = Math.max(0, Math.min(100, Math.round(score)));

  return {
    idea_summary: String(r.idea_summary || idea || "").trim(),
    verdict: String(r.verdict || "").trim(),
    graveyard_score: score,
    predecessors: clean,
    takeaways: Array.isArray(r.takeaways)
      ? r.takeaways.map((t) => String(t).trim()).filter(Boolean).slice(0, MAX_TAKEAWAYS)
      : [],
    why_now: String(r.why_now || "").trim(),
    differentiators: normalizeDifferentiators(r.differentiators),
  };
}

// Only well-formed http(s) URLs survive — a hostile or confused model can't
// smuggle javascript: links into the UI. Deduped, capped at 3.
function normalizeSources(v) {
  const arr = Array.isArray(v) ? v : v ? [v] : [];
  const out = [];
  for (const s of arr) {
    const u = String(s).trim();
    if (/^https?:\/\/[^\s]+$/i.test(u) && !out.includes(u)) out.push(u);
    if (out.length >= 3) break;
  }
  return out;
}

function inferStatus(p) {
  if (p.ended == null) return "alive";
  const o = String(p.outcome || "").toLowerCase();
  if (o.includes("acqui") || o.includes("bought")) return "acquired";
  if (o.includes("pivot")) return "pivoted";
  return "dead";
}

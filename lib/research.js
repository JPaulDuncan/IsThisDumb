// DejaView research engine.
//
// Given a startup idea, produce a structured "graveyard report": the real
// companies that tried it before, when they operated, when they died, and who
// survived. Three interchangeable backends:
//
//   • anthropic — a frontier Claude model with the live web-search tool. This
//                 is the only one that finds *real, current* predecessors.
//   • ollama    — a local model. No web access, so it reasons from the model's
//                 own training memory. Private and free, but can hallucinate.
//   • mock      — no LLM at all. Returns a plausible, clearly-labelled sample
//                 so the UI is fully explorable with zero setup.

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
      "lesson": string             // the one thing this attempt teaches the new founder
    }
  ],
  "takeaways": [ string ]          // 2-4 hard-won lessons distilled across all the attempts
}
Order predecessors roughly by relevance. Include survivors (status "alive" or "acquired") as well as the dead — knowing who won matters as much as who died. Aim for 4-8 predecessors when the space is well-trodden; fewer (or an empty array) if the idea is genuinely novel, and say so in the verdict. Never invent companies: if you are not confident a company was real, leave it out.`;

const SYSTEM_PROMPT = `You are DejaView, a research analyst who specializes in startup post-mortems. A founder describes an idea and you dig up its real-world predecessors — the companies that already tried this, when they operated, when they died, and who is still standing. You are blunt, specific, and allergic to hype. You care about dates, outcomes, and the actual reasons things failed or won. ${SCHEMA_DOC}`;

function buildUserPrompt(idea) {
  return `The founder's idea:\n\n"""${idea}"""\n\nResearch its real-world predecessors and return the graveyard report as JSON.`;
}

// ── Provider selection ──────────────────────────────────────────────────────

export function resolveProvider() {
  const explicit = (process.env.DEJAVIEW_PROVIDER || "auto").toLowerCase();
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
        model: process.env.ANTHROPIC_MODEL || "claude-opus-4-8",
        web: true,
      };
    case "ollama":
      return {
        provider,
        label: "Local Ollama (offline reasoning)",
        model: process.env.OLLAMA_MODEL || "llama3.1",
        web: false,
      };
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

export async function research(idea, { signal } = {}) {
  const provider = resolveProvider();
  const started = Date.now();
  let report;
  if (provider === "anthropic") report = await researchWithAnthropic(idea, signal);
  else if (provider === "ollama") report = await researchWithOllama(idea, signal);
  else report = mockReport(idea);

  const meta = describeProvider();
  return {
    ...normalizeReport(report, idea),
    _meta: { ...meta, elapsed_ms: Date.now() - started },
  };
}

// ── Anthropic (frontier + web search) ───────────────────────────────────────

async function researchWithAnthropic(idea, signal) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const baseUrl = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  const model = process.env.ANTHROPIC_MODEL || "claude-opus-4-8";

  const messages = [{ role: "user", content: buildUserPrompt(idea) }];
  // The 2026 web-search tool includes dynamic filtering and runs server-side.
  const tools = [{ type: "web_search_20260209", name: "web_search", max_uses: 8 }];

  let final = null;
  // The server runs its own search loop; if it hits its iteration cap it returns
  // stop_reason "pause_turn" and we resend to let it continue.
  for (let turn = 0; turn < 6; turn++) {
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

// ── Ollama (local, offline) ─────────────────────────────────────────────────

async function researchWithOllama(idea, signal) {
  const host = (process.env.OLLAMA_HOST || "http://localhost:11434").replace(/\/$/, "");
  const model = process.env.OLLAMA_MODEL || "llama3.1";

  const res = await fetch(`${host}/api/chat`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      format: "json",
      options: { temperature: 0.4 },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(idea) },
      ],
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Ollama ${res.status}: ${detail.slice(0, 500)}`);
  }
  const data = await res.json();
  const text = data?.message?.content || "";
  return parseJsonObject(text);
}

// ── Mock (no LLM) ───────────────────────────────────────────────────────────

function mockReport(idea) {
  const trimmed = (idea || "your idea").trim();
  return {
    idea_summary: `A take on: ${trimmed}`,
    verdict:
      "This is sample data — no LLM is configured, so DejaView can't actually research your idea yet. Set ANTHROPIC_API_KEY (or point it at a local Ollama) to exhume the real graveyard.",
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
      },
      {
        name: "Instacart",
        what_they_did: "Asset-light grocery delivery using a shopper marketplace instead of warehouses.",
        founded: 2012,
        ended: null,
        status: "alive",
        outcome: "The same category done capital-light; went public in 2023.",
        lesson: "Timing and a lighter model beat being first with a heavy one.",
      },
      {
        name: "Kozmo.com",
        what_they_did: "On-demand delivery of small goods with no minimum order.",
        founded: 1998,
        ended: 2001,
        status: "dead",
        outcome: "Unit economics never worked; shut down in the dot-com bust.",
        lesson: "Free/instant delivery with no minimums quietly destroys margins.",
      },
    ],
    takeaways: [
      "Being early is not the same as being right — the winner usually shows up later and lighter.",
      "Most graveyards are full of correct ideas with broken unit economics or bad timing.",
      "Configure a real LLM to replace this sample with your idea's actual predecessors.",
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

function normalizeReport(raw, idea) {
  const r = raw && typeof raw === "object" ? raw : {};
  const predecessors = Array.isArray(r.predecessors) ? r.predecessors : [];
  const clean = predecessors
    .filter((p) => p && p.name)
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
      ? r.takeaways.map((t) => String(t).trim()).filter(Boolean)
      : [],
  };
}

function inferStatus(p) {
  if (p.ended == null) return "alive";
  const o = String(p.outcome || "").toLowerCase();
  if (o.includes("acqui") || o.includes("bought")) return "acquired";
  if (o.includes("pivot")) return "pivoted";
  return "dead";
}

# 🪦 YayOrNay

> Every "new" idea has three dead startups behind it. Pitch yours — meet the ghosts.

You describe a startup idea. YayOrNay researches its **real-world predecessors** —
the companies that already tried it, when they were founded, when they shut down
(or got acquired, or pivoted), and **who survived** — and lays them out as a
graveyard with the hard-won lesson from each attempt.

It runs on a **frontier LLM with live web search** (Anthropic Claude) for real,
current research, or a **local LLM** (Ollama) for private, offline reasoning.
No key at all? It still runs, on clearly-labelled sample data.

```
  ┌─ your idea ──────────────────────────────┐   graveyard density ▓▓▓▓▓▓▓░░░ 62/100
  │ 15-minute grocery delivery from dark     │
  │ stores                                   │   ┌─ Webvan ──── shut down ┐  ┌─ Gorillas ── acquired ┐
  └──────────────────────────────────────────┘   │ 1996 — 2001 (5 yrs)   │  │ 2020 — 2022 (2 yrs)   │
                                                  │ Lesson: don't pour    │  │ Lesson: burn rate is  │
     [ Exhume the graveyard ]                     │ capital into infra    │  │ the real product      │
                                                  └───────────────────────┘  └───────────────────────┘
```


---

## Quick start

Requires **Node.js 20+**. No dependencies to install.

```bash
git clone <this-repo>
cd yayornay
cp .env.example .env      # optional — add a key for real research
npm start                 # → http://localhost:15730
```

Open http://localhost:15730, type an idea, and hit **Exhume the graveyard**.

Without a `.env`, YayOrNay boots in **mock mode** so you can see the whole
experience immediately. To get real research, configure an engine — either in
`.env` or **straight from the site**.

## ⚙️ The Settings screen

Click the gear (top-right) to configure **everything in the browser** — no
file editing, no restart:

- **Engine** — auto / Claude / local Ollama / mock
- **Credentials & endpoints** — Anthropic API key + model + base URL, Ollama
  host + model + context window, Brave key, SearXNG URL
- **Research tools & budgets** — web tools on/off, max tool rounds/calls
- **Guardrails** — rate limit, concurrency, run timeout, cache TTL

Each provider section has a **save & test** button that live-checks the
credentials/endpoint (Claude key, Ollama reachability + model presence, the
search fallback chain). Values persist in `data/settings.json` and **override
the environment**; clearing a field falls back to `.env`/defaults. Secrets are
write-only — the API reports only *whether* a key is saved, never the key.

> The settings endpoints have no authentication — YayOrNay is built for
> local/self-hosting. If you expose it beyond localhost, put it behind a
> reverse proxy with auth.

---

## Engines

YayOrNay picks an engine automatically (`YAYORNAY_PROVIDER=auto`), or you can pin one.

### 1. Claude + live web search  _(recommended)_

The only engine that finds **real, current** predecessors — it searches the web
as it researches.

```bash
# in .env
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-opus-4-8   # optional
```

Get a key at <https://console.anthropic.com>.

### 2. Local LLM via Ollama _(private, with the same toolkit)_

The local brain gets the **same research tools** as the frontier one:
`web_search` (keyless, via DuckDuckGo's HTML endpoint) and `web_fetch`
(page → readable text), implemented client-side in `lib/tools.js` and driven
through Ollama's tool-calling loop. A llama3.1/qwen2.5-class model will
actually search the web, read sources, and cite real dates — your idea never
leaves your machine; only the model's search queries touch the network.

```bash
# install from https://ollama.com, then:
ollama pull llama3.1          # any tool-capable model works

# in .env
YAYORNAY_PROVIDER=ollama
OLLAMA_HOST=http://localhost:11434
OLLAMA_MODEL=llama3.1
```

- Models **without** tool support (Ollama rejects the request) automatically
  fall back to offline reasoning from training memory.
- Want it fully offline on purpose? Set `YAYORNAY_LOCAL_TOOLS=off`.
- Budgets: max 8 tool rounds / 12 tool executions per run, then the model is
  forced to emit the report from the evidence it has (a final `format:"json"`
  pass guarantees parseable output).

### 3. Mock

No LLM. Returns a fixed, labelled sample. Automatic when nothing else is
configured, or force it with `YAYORNAY_PROVIDER=mock`.

---

## How it works

```
browser  ──POST /api/research { idea }──►  server.js
                                              │
                                              ▼
                                        lib/research.js
                             ┌────────────────┼────────────────┐
                          anthropic         ollama            mock
                      (server-side       (tool loop w/       (sample)
                       web_search +       client-side
                       web_fetch)         lib/tools.js:
                                          web_search +
                                          web_fetch)
                             └────────────────┼────────────────┘
                                              ▼
                              normalized JSON graveyard report
                                              │
                          ◄───────────────────┘
                     tombstone cards · lifespans · survivors · lessons
```

Both LLM engines see the **same two tools** — search and fetch. Claude's run
server-side on Anthropic's infra; Ollama's are executed locally by
`lib/tools.js` inside a bounded agentic loop (search → read → repeat → JSON).

Every backend returns the same JSON contract, so the front-end doesn't care which
one produced it:

```jsonc
{
  "idea_summary": "…",
  "verdict": "…",              // how crowded this graveyard is
  "graveyard_score": 0-100,    // density of prior attempts
  "predecessors": [
    {
      "name": "Webvan",
      "what_they_did": "…",
      "founded": 1996,
      "ended": 2001,           // null if still operating
      "status": "dead",        // dead | acquired | pivoted | alive
      "outcome": "…",
      "lesson": "…",
      "sources": ["https://…"]  // 1-3 URLs the engine actually used
    }
  ],
  "takeaways": ["…"],
  "why_now": "…",              // what changed since those attempts died
  "differentiators": [         // escape routes: pivots that would make THIS attempt unique
    { "angle": "…", "why": "…" }  // each grounded in a specific predecessor's failure
  ]
}
```

The frontier engine uses Claude's server-side `web_search` tool with adaptive
thinking; the loop resends on `pause_turn` so long research runs complete. All
model output is rendered via `textContent`, so a hostile response can't inject
HTML.

---

## Configuration reference

| Variable             | Default                   | Purpose                                        |
| -------------------- | ------------------------- | ---------------------------------------------- |
| `YAYORNAY_PROVIDER`  | `auto`                    | `auto` \| `anthropic` \| `ollama` \| `mock`    |
| `PORT`               | `15730`                    | HTTP port                                      |
| `ANTHROPIC_API_KEY`  | —                         | Enables the Claude engine                      |
| `ANTHROPIC_MODEL`    | `claude-opus-4-8`         | Model id                                       |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | API base URL override                        |
| `OLLAMA_HOST`        | `http://localhost:11434`  | Ollama server                                  |
| `OLLAMA_MODEL`       | `llama3.1`                | Local model tag (tool-capable recommended)     |
| `OLLAMA_NUM_CTX`     | `16384`                   | Context window for the local research loop     |
| `YAYORNAY_LOCAL_TOOLS` | `on`                    | `off` = keep the local model fully offline     |
| `BRAVE_API_KEY`      | —                         | Prefer Brave Search API for local web_search   |
| `SEARXNG_URL`        | —                         | SearXNG instance as a search fallback          |
| `YAYORNAY_TOOL_ROUNDS` | `8`                     | Local loop: max model turns with tool calls    |
| `YAYORNAY_TOOL_CALLS` | `12`                     | Local loop: max tool executions per run        |
| `YAYORNAY_RATE_MAX`  | `6`                       | Research runs allowed per IP per window        |
| `YAYORNAY_RATE_WINDOW_MIN` | `10`                | Rate-limit window (minutes)                    |
| `YAYORNAY_MAX_CONCURRENT` | `2`                  | Concurrent LLM research runs                   |
| `YAYORNAY_TIMEOUT_SEC` | `240`                   | Hard deadline per research run (seconds)       |
| `YAYORNAY_CACHE_TTL_HOURS` | `24`                | Idea-cache lifetime (`0` disables)             |
| `YAYORNAY_DATA_DIR`  | `./data`                  | Where reports + settings.json persist          |

Everything except `PORT` and `YAYORNAY_DATA_DIR` is also editable live from
the ⚙️ Settings screen, which takes precedence over the environment.

## Run in Docker

```bash
cp .env.example .env      # optional — add a key for real research
docker compose up --build # → http://localhost:15730
```

Reports persist in the `yayornay-data` volume. `docker-compose.yml` also
contains a commented-out **Ollama sidecar** — uncomment it (plus the
`YAYORNAY_PROVIDER`/`OLLAMA_HOST`/`depends_on` lines) to run the local-LLM
engine entirely inside compose, then pull a model once:

```bash
docker compose exec ollama ollama pull llama3.1
```

Plain Docker works too:

```bash
docker build -t yayornay .
docker run -p 15730:15730 --env-file .env -v yayornay-data:/app/data yayornay
```

## Receipts, progress, and guardrails

- **Citations** — every predecessor carries a `sources` array (1–3 URLs the
  engine actually used), rendered as chips on each tombstone. Sources are
  normalized server-side: only well-formed `http(s)` URLs survive, deduped.
- **Live progress** — `/api/research` responds with a Server-Sent-Events
  stream: `progress` events narrate the dig in real time (*"searched: …"*,
  *"read: techcrunch.com"*), then a single `report` (or `error`) event.
- **Guardrails** — per-IP rate limit (6 runs / 10 min), a global cap of 2
  concurrent LLM runs, a 4-minute hard deadline per run, and a 24-hour cache
  keyed on the normalized idea so identical pitches never pay twice. Cached
  replays and mock mode are exempt from the limits.
- **Local context window** — the Ollama tool loop sets `num_ctx` to 16K
  (Ollama's 2–4K default would silently drop early evidence mid-research);
  tune with `OLLAMA_NUM_CTX`.
- **Deep links** — `/?idea=your+pitch` prefills the box; add `&dig=1` to
  auto-run it.
- **Permalinks & history** — every completed report is saved to `data/reports/`
  and gets a stable `/r/<id>` link (shown with a copy button on the verdict
  card; the address bar updates automatically). The landing page lists the
  most recently exhumed ideas. The store survives restarts and self-prunes
  past 500 reports.
- **Timeline of attempts** — predecessors with known founding years render as
  lifespan bars on a shared axis, so the *waves* of attempts (dot-com wave,
  ZIRP wave) are visible at a glance.
- **"Why now might be different"** — the report includes the question founders
  actually care about: what has materially changed since those attempts died —
  honest emptiness allowed when nothing has.
- **Escape routes (differentiators)** — 2–4 concrete pivots that would make
  *your* attempt unique, each required to neutralize a failure mode that
  actually killed a predecessor (or exploit a gap the survivors left open) —
  the prompt explicitly bans "focus on quality" filler.
- **The business case** — a facts-only diligence block rendered in one
  consistent format: market sizing (TAM/SAM/SOM + CAGR with sources), a
  severity-ranked risk register where every risk must cite the predecessor or
  sourced fact that proves it, investment requirements (MVP cost, capital to
  break-even, burn, months to revenue), and a return profile (gross margin,
  CAC payback, factual exit landscape). The prompt bans platitudes outright,
  and numbers the research can't support come back as `null` and render as
  **unknown** — never invented. Unit strings from sloppy models ("$2.4B",
  "250k", "25%") are coerced server-side; bad enums fall back safely.
- **Save the final report** — every report gets 💾 **save report (.md)** and
  **.json** buttons (also plain links: `/api/report/<id>.md` /
  `/api/report/<id>.json`, served with attachment headers and slugged
  filenames). The Markdown export is a self-contained business-plan-style
  document: verdict, business-case tables, the graveyard, why-now, escape
  routes, and takeaways.
- **Search resilience** — local `web_search` runs through a fallback chain:
  Brave API (if `BRAVE_API_KEY`) → DuckDuckGo HTML → DuckDuckGo Lite →
  SearXNG (if `SEARXNG_URL`). First backend with results wins.

## API

- `GET /api/health` → `{ ok, engine: { provider, label, model, web } }`
- `GET /api/report/:id` → a stored report record `{ id, idea, created_at, report }`
- `GET /api/report/:id.md` → the final report as downloadable Markdown
- `GET /api/report/:id.json` → the record as a downloadable JSON file
- `GET /api/recent` → `{ reports: [{ id, idea_summary, graveyard_score, created_at }] }`
- `GET /r/:id` → the app, pre-loaded with that report
- `POST /api/research` with `{ "idea": "…" }` → an SSE stream:
  ```
  event: progress   data: {"type":"stage"|"search"|"fetch","text":"…"}
  event: report     data: { …graveyard report… }
  event: error      data: {"error":"…"}
  ```
  Pre-stream rejections (validation 400, rate limit 429, busy 503) are plain
  JSON — branch on the response `content-type`.

## License

MIT

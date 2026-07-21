# 🪦 DejaView

> Every "new" idea has three dead startups behind it. Pitch yours — meet the ghosts.

You describe a startup idea. DejaView researches its **real-world predecessors** —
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
cd dejaview
cp .env.example .env      # optional — add a key for real research
npm start                 # → http://localhost:3000
```

Open http://localhost:3000, type an idea, and hit **Exhume the graveyard**.

Without a `.env`, DejaView boots in **mock mode** so you can see the whole
experience immediately. To get real research, configure one of the engines below.

---

## Engines

DejaView picks an engine automatically (`DEJAVIEW_PROVIDER=auto`), or you can pin one.

### 1. Claude + live web search  _(recommended)_

The only engine that finds **real, current** predecessors — it searches the web
as it researches.

```bash
# in .env
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-opus-4-8   # optional
```

Get a key at <https://console.anthropic.com>.

### 2. Local LLM via Ollama _(private & offline)_

Reasons from the model's own training memory — no web access, so treat dates and
company names as leads to verify, not gospel.

```bash
# install from https://ollama.com, then:
ollama pull llama3.1

# in .env
DEJAVIEW_PROVIDER=ollama
OLLAMA_HOST=http://localhost:11434
OLLAMA_MODEL=llama3.1
```

### 3. Mock

No LLM. Returns a fixed, labelled sample. Automatic when nothing else is
configured, or force it with `DEJAVIEW_PROVIDER=mock`.

---

## How it works

```
browser  ──POST /api/research { idea }──►  server.js
                                              │
                                              ▼
                                        lib/research.js
                             ┌────────────────┼────────────────┐
                          anthropic         ollama            mock
                       (web-search loop)  (local /api/chat)  (sample)
                             └────────────────┼────────────────┘
                                              ▼
                              normalized JSON graveyard report
                                              │
                          ◄───────────────────┘
                     tombstone cards · lifespans · survivors · lessons
```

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
      "lesson": "…"
    }
  ],
  "takeaways": ["…"]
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
| `DEJAVIEW_PROVIDER`  | `auto`                    | `auto` \| `anthropic` \| `ollama` \| `mock`    |
| `PORT`               | `3000`                    | HTTP port                                      |
| `ANTHROPIC_API_KEY`  | —                         | Enables the Claude engine                      |
| `ANTHROPIC_MODEL`    | `claude-opus-4-8`         | Model id                                       |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | API base URL override                        |
| `OLLAMA_HOST`        | `http://localhost:11434`  | Ollama server                                  |
| `OLLAMA_MODEL`       | `llama3.1`                | Local model tag                                |

## API

- `GET /api/health` → `{ ok, engine: { provider, label, model, web } }`
- `POST /api/research` with `{ "idea": "…" }` → the graveyard report JSON above.

## License

MIT

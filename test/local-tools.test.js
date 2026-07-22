// Tests for the local (Ollama) research path and its client-side tools.
// Dependency-free: fakes an Ollama server + a web page with node:http.
//
//   node test/local-tools.test.js
//
// Covers:
//   1. DuckDuckGo HTML parsing (fixture)
//   2. Tool loop: model calls web_fetch → tool result fed back → finalize
//      pass produces JSON when the model's last turn wasn't parseable
//   3. Fallback: model without tool support → plain offline completion

import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { parseDuckDuckGoHtml, parseDdgLiteHtml, htmlToText } from "../lib/tools.js";

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ✓ ${name}`);
}

// ── 1. DDG parser fixture ───────────────────────────────────────────────────

{
  const fixture = `
    <div class="result results_links results_links_deep web-result">
      <h2 class="result__title">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fwebvan&amp;rut=abc">Webvan &amp; the dot-com bust</a>
      </h2>
      <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fwebvan">Webvan burned $800M before shutting down in 2001.</a>
    </div>
    <div class="result">
      <a rel="nofollow" class="result__a" href="https://example.org/kozmo">Kozmo.com history</a>
      <a class="result__snippet" href="#">Free delivery, no minimums, dead by 2001.</a>
    </div>`;

  const results = parseDuckDuckGoHtml(fixture);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, "https://example.com/webvan");
  assert.equal(results[0].title, "Webvan & the dot-com bust");
  assert.match(results[0].snippet, /800M/);
  assert.equal(results[1].url, "https://example.org/kozmo");
  ok("parseDuckDuckGoHtml extracts titles, decoded urls, snippets");

  assert.equal(
    htmlToText("<p>a &amp; b</p><script>x()</script><p>c</p>"),
    "a & b\nc"
  );
  ok("htmlToText strips tags/scripts and decodes entities");

  // DDG *Lite* uses table markup and single-quoted classes.
  const liteFixture = `
    <tr>
      <td><a rel='nofollow' href='https://example.com/gorillas' class='result-link'>Gorillas shuts down</a></td>
    </tr>
    <tr><td class='result-snippet'>Getir acquired Gorillas in 2022.</td></tr>
    <tr>
      <td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fgetir" class="result-link">Getir exits</a></td>
    </tr>
    <tr><td class="result-snippet">Getir left US and European markets.</td></tr>`;
  const lite = parseDdgLiteHtml(liteFixture);
  assert.equal(lite.length, 2);
  assert.equal(lite[0].url, "https://example.com/gorillas");
  assert.match(lite[0].snippet, /2022/);
  assert.equal(lite[1].url, "https://example.org/getir");
  ok("parseDdgLiteHtml handles lite markup (both quote styles, redirects)");
}

// ── Fake servers for the loop tests ─────────────────────────────────────────

const REPORT = {
  idea_summary: "Grocery delivery, again",
  verdict: "Crowded plot.",
  graveyard_score: 70,
  predecessors: [
    {
      name: "Webvan",
      what_they_did: "Online grocery with warehouses.",
      founded: 1996,
      ended: 2001,
      status: "dead",
      outcome: "Bankrupt.",
      lesson: "Demand first, infra second.",
      // Normalization must keep only well-formed http(s) URLs, deduped:
      sources: [
        "https://example.com/webvan",
        "javascript:alert(1)",
        "https://example.com/webvan",
        "not a url",
      ],
    },
  ],
  takeaways: ["Timing beats being first."],
  why_now: "Gig-labor marketplaces changed the cost structure.",
  // Normalization must accept objects, alias keys, and bare strings — and
  // drop junk entries and anything without an angle.
  differentiators: [
    { angle: "B2B-only routes", why: "Webvan died on consumer demand volatility." },
    { title: "Charge for delivery", reason: "Kozmo's free delivery was fatal." },
    "Start in one dense zip code",
    { why: "no angle, should be dropped" },
    42,
  ],
  // Coercion cases: string amounts with units, "%"/"months" suffixes, bad
  // enums falling back, junk risk entries dropped.
  business: {
    market: {
      tam_usd: "$2.4B",
      sam_usd: 40000000000,
      som_usd: "150m",
      cagr_pct: "4.5%",
      summary: "US grocery moves online at mid-single-digit growth.",
      sources: ["https://example.com/market", "javascript:alert(1)"],
    },
    risks: [
      {
        risk: "Unit economics go negative at scale.",
        category: "unit_economics",
        severity: "critical",
        evidence: "Webvan burned $800M.",
      },
      { risk: "Weird enums fall back.", category: "vibes", severity: "apocalyptic" },
      { notrisk: true },
    ],
    investment: {
      mvp_usd: "250k",
      to_breakeven_usd: null,
      monthly_burn_usd: 150000,
      months_to_revenue: "6 months",
      assumptions: "One dark store.",
    },
    roi: {
      gross_margin_pct: "25%",
      payback_months: 36,
      exit_landscape: "Getir bought Gorillas ~$1.2B (2022).",
      assumptions: "",
    },
  },
};

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = createServer(handler);
    srv.listen(0, "127.0.0.1", () =>
      resolve({ srv, port: srv.address().port })
    );
  });
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw ? JSON.parse(raw) : {}));
  });
}

function send(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

// ── 2. Tool loop: fetch → tool result → finalize ────────────────────────────

{
  // A page the fake model will "read" via web_fetch.
  const { srv: pageSrv, port: pagePort } = await startServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      "<html><body><h1>Webvan post-mortem</h1><p>Webvan died in 2001 after burning $800M.</p></body></html>"
    );
  });
  const pageUrl = `http://127.0.0.1:${pagePort}/article`;

  const calls = [];
  const { srv: ollamaSrv, port: ollamaPort } = await startServer(
    async (req, res) => {
      const body = await readJson(req);
      calls.push(body);
      const n = calls.length;

      if (n === 1) {
        // Model decides to research: asks for the page.
        assert.ok(Array.isArray(body.tools) && body.tools.length === 2);
        // The context-window fix must ride along on every tool-loop call.
        assert.ok(
          body.options.num_ctx >= 16384,
          "expected num_ctx to be raised for tool research"
        );
        return send(res, 200, {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { function: { name: "web_fetch", arguments: { url: pageUrl } } },
            ],
          },
        });
      }
      if (n === 2) {
        // The tool result must have come back as a role:"tool" message.
        const toolMsg = body.messages.find((m) => m.role === "tool");
        assert.ok(toolMsg, "expected a role:'tool' message in round 2");
        assert.match(toolMsg.content, /died in 2001/);
        assert.match(toolMsg.content, /\$800M/);
        // Model replies with prose (NOT valid JSON) and no tool calls →
        // the loop must run the finalize pass.
        return send(res, 200, {
          message: { role: "assistant", content: "Great, I read the article!" },
        });
      }
      // n === 3: finalize pass — constrained JSON, no tools.
      assert.equal(body.format, "json");
      assert.equal(body.tools, undefined);
      assert.match(body.messages.at(-1).content, /JSON only/);
      return send(res, 200, {
        message: { role: "assistant", content: JSON.stringify(REPORT) },
      });
    }
  );

  process.env.YAYORNAY_PROVIDER = "ollama";
  process.env.YAYORNAY_LOCAL_TOOLS = "on";
  process.env.OLLAMA_HOST = `http://127.0.0.1:${ollamaPort}`;
  process.env.OLLAMA_MODEL = "fake-tools";

  const { research, describeProvider } = await import("../lib/research.js");

  const engine = describeProvider();
  assert.equal(engine.web, true);
  assert.match(engine.label, /web tools/);
  ok("describeProvider reports local engine as web-capable");

  const progress = [];
  const report = await research("15-minute grocery delivery", {
    onProgress: (ev) => progress.push(ev),
  });
  assert.equal(calls.length, 3);
  assert.equal(report.graveyard_score, 70);
  assert.equal(report.predecessors[0].name, "Webvan");
  assert.equal(report.predecessors[0].status, "dead");
  assert.equal(report._meta.provider, "ollama");
  ok("tool loop executes web_fetch, feeds result back, finalizes to JSON");

  // Progress events: at least one stage + the web_fetch we executed.
  assert.ok(progress.some((e) => e.type === "stage"), "expected stage events");
  const fetchEv = progress.find((e) => e.type === "fetch");
  assert.ok(fetchEv, "expected a fetch progress event");
  assert.match(fetchEv.text, /read: 127\.0\.0\.1/);
  ok("progress callback reports stages and tool activity");

  // Source normalization: junk and dupes dropped, only clean https kept.
  assert.deepEqual(report.predecessors[0].sources, ["https://example.com/webvan"]);
  ok("sources are normalized to unique http(s) URLs");

  assert.equal(report.why_now, "Gig-labor marketplaces changed the cost structure.");
  ok("why_now survives normalization");

  assert.deepEqual(report.differentiators, [
    { angle: "B2B-only routes", why: "Webvan died on consumer demand volatility." },
    { angle: "Charge for delivery", why: "Kozmo's free delivery was fatal." },
    { angle: "Start in one dense zip code", why: "" },
  ]);
  ok("differentiators normalize objects, alias keys, and strings; junk dropped");

  // Business case: unit strings coerced to numbers, enums guarded, junk dropped.
  const biz = report.business;
  assert.equal(biz.market.tam_usd, 2_400_000_000); // "$2.4B"
  assert.equal(biz.market.som_usd, 150_000_000); // "150m"
  assert.equal(biz.market.cagr_pct, 4.5); // "4.5%"
  assert.deepEqual(biz.market.sources, ["https://example.com/market"]); // js: URL dropped
  assert.equal(biz.investment.mvp_usd, 250_000); // "250k"
  assert.equal(biz.investment.months_to_revenue, 6); // "6 months"
  assert.equal(biz.roi.gross_margin_pct, 25); // "25%"
  assert.equal(biz.risks.length, 2); // junk entry dropped
  assert.equal(biz.risks[0].severity, "critical");
  assert.equal(biz.risks[1].category, "other"); // "vibes" fell back
  assert.equal(biz.risks[1].severity, "medium"); // "apocalyptic" fell back
  ok("business case coerces units, guards enums, drops junk");

  ollamaSrv.close();
  pageSrv.close();
}

// ── 3. Fallback when the model lacks tool support ───────────────────────────

{
  const calls = [];
  const { srv, port } = await startServer(async (req, res) => {
    const body = await readJson(req);
    calls.push(body);
    if (body.tools) {
      return send(res, 400, {
        error: "registry.ollama.ai/library/fake:latest does not support tools",
      });
    }
    // Plain offline path: format json, no tools.
    assert.equal(body.format, "json");
    return send(res, 200, {
      message: { role: "assistant", content: JSON.stringify(REPORT) },
    });
  });

  process.env.OLLAMA_HOST = `http://127.0.0.1:${port}`;
  process.env.OLLAMA_MODEL = "fake-notools";

  const { research } = await import("../lib/research.js");
  const report = await research("another idea");
  assert.equal(calls.length, 2, "tools attempt + plain fallback");
  assert.equal(report.predecessors.length, 1);
  ok("models without tool support fall back to offline reasoning");

  srv.close();
}

console.log(`\n${passed} checks passed ✔\n`);

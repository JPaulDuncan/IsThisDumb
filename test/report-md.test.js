// Tests for the Markdown "final report" exporter.

import { strict as assert } from "node:assert";
import { reportToMarkdown, reportFilename, fmtUsd } from "../lib/report-md.js";

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ✓ ${name}`);
}

// ── USD formatting ──────────────────────────────────────────────────────────

{
  assert.equal(fmtUsd(null), "unknown");
  assert.equal(fmtUsd(950), "$950");
  assert.equal(fmtUsd(250_000), "$250K");
  assert.equal(fmtUsd(2_400_000_000), "$2.4B");
  assert.equal(fmtUsd(1_100_000_000_000), "$1.1T");
  ok("fmtUsd renders compact amounts and 'unknown' for null");
}

// ── full document ───────────────────────────────────────────────────────────

const record = {
  id: "abc123XY",
  idea: "15-minute grocery delivery",
  created_at: "2026-07-22T10:00:00.000Z",
  report: {
    idea_summary: "Instant grocery delivery, again",
    verdict: "Crowded plot.",
    graveyard_score: 70,
    _meta: { label: "Mock", model: "sample-data" },
    predecessors: [
      {
        name: "Webvan",
        status: "dead",
        founded: 1996,
        ended: 2001,
        what_they_did: "Online grocery with warehouses.",
        outcome: "Bankrupt.",
        lesson: "Demand first | infra second.",
        sources: ["https://example.com/webvan"],
      },
      { name: "Instacart", status: "alive", founded: 2012, ended: null, sources: [] },
    ],
    why_now: "Gig labor changed the cost base.",
    differentiators: [{ angle: "Charge for delivery", why: "Kozmo died free." }],
    takeaways: ["Timing beats being first."],
    business: {
      market: {
        tam_usd: 1_100_000_000_000,
        sam_usd: 40_000_000_000,
        som_usd: null,
        cagr_pct: 4.5,
        summary: "US grocery is huge.",
        sources: ["https://example.com/market"],
      },
      risks: [
        {
          risk: "Margins | at scale.",
          category: "unit_economics",
          severity: "critical",
          evidence: "Webvan.",
        },
      ],
      investment: {
        mvp_usd: 250_000,
        to_breakeven_usd: null,
        monthly_burn_usd: 150_000,
        months_to_revenue: 6,
        assumptions: "One store.",
      },
      roi: {
        gross_margin_pct: 25,
        payback_months: 36,
        exit_landscape: "Getir bought Gorillas ~$1.2B (2022).",
        assumptions: "",
      },
    },
  },
};

{
  const md = reportToMarkdown(record);

  for (const expected of [
    "# 🪦 YayOrNay report — Instant grocery delivery, again",
    "> Crowded plot.",
    "**Graveyard density:** 70/100",
    "**Permalink:** /r/abc123XY",
    "## Business case",
    "| TAM | $1.1T |",
    "| SAM | $40B |",
    "| SOM (~5 yr) | unknown |", // nulls render as unknown, never invented
    "| Market growth (CAGR) | 4.5% |",
    "### Risk assessment",
    "| critical | unit economics | Margins \\| at scale. | Webvan. |", // pipes escaped
    "| MVP build | $250K |",
    "| Capital to break-even | unknown |",
    "| Achievable gross margin | 25% |",
    "Exit landscape: Getir bought Gorillas ~$1.2B (2022).",
    "### Webvan — dead (1996–2001)",
    "### Instacart — alive (2012 → today)",
    "## Why now might be different",
    "## Escape routes — what would make yours unique",
    "1. **Charge for delivery** — Kozmo died free.",
    "## What the ghosts want you to know",
    "- Timing beats being first.",
  ]) {
    assert.ok(md.includes(expected), `missing: ${expected}`);
  }
  ok("markdown document contains every section in the consistent format");
}

// ── minimal record (no business block) ──────────────────────────────────────

{
  const md = reportToMarkdown({
    id: "x1y2z3",
    idea: "something",
    created_at: "2026-07-22",
    report: { idea_summary: "Something", verdict: "", predecessors: [] },
  });
  assert.ok(!md.includes("## Business case"), "business section must be absent");
  assert.ok(md.includes("## The graveyard (0 predecessors)"));
  ok("business-less reports omit the section instead of rendering empties");
}

// ── filenames ───────────────────────────────────────────────────────────────

{
  assert.equal(
    reportFilename(record, "md"),
    "yayornay-instant-grocery-delivery-again-abc123XY.md"
  );
  assert.equal(
    reportFilename({ id: "q1w2e3", idea: "!!!", report: {} }, "json"),
    "yayornay-report-q1w2e3.json"
  );
  ok("filenames slugify the idea and fall back cleanly");
}

console.log(`\n${passed} checks passed ✔\n`);

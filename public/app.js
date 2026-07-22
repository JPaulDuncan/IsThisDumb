// YayOrNay front-end. Talks to /api/research and renders the graveyard.

const form = document.getElementById("idea-form");
const ideaEl = document.getElementById("idea");
const digBtn = document.getElementById("dig");
const engineEl = document.getElementById("engine");
const footEngine = document.getElementById("foot-engine");
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("results");

const STATUS_ORDER = { alive: 0, acquired: 1, pivoted: 2, dead: 3 };
const STATUS_LABEL = {
  dead: "shut down",
  acquired: "acquired",
  pivoted: "pivoted",
  alive: "still alive",
};

const PROGRESS_ICON = { stage: "🕯️", search: "🔎", fetch: "📜" };

// Fetch JSON, throwing the server's error message on non-2xx.
async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function postJson(url, body) {
  return fetchJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Show which engine is running (re-called after settings changes).
function applyEngineBadge(engine) {
  if (!engine) return;
  engineEl.textContent = engine.label;
  engineEl.className = `engine ${engine.web ? "live" : "mock"}`;
  footEngine.textContent = `powered by ${engine.label} · ${engine.model}`;
}
function refreshEngineBadge() {
  fetchJson("/api/health")
    .then(({ engine }) => applyEngineBadge(engine))
    .catch(() => {});
}
refreshEngineBadge();

// Example chips fill the box.
document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    ideaEl.value = chip.dataset.idea;
    ideaEl.focus();
  });
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const idea = ideaEl.value.trim();
  if (idea.length < 3) return;

  setLoading(true);
  showDigging();
  resultsEl.hidden = true;

  try {
    let gotReport = false;
    await streamResearch(idea, {
      onProgress: (ev) => logProgress(ev),
      onReport: (data) => {
        gotReport = true;
        render(data);
      },
    });
    if (!gotReport) throw new Error("The stream ended without a report. Try again.");
  } catch (err) {
    showError(err.message);
  } finally {
    setLoading(false);
  }
});

// POST /api/research responds with a Server-Sent-Events stream:
// progress events while the engine digs, then a single report (or error).
async function streamResearch(idea, handlers) {
  const res = await fetch("/api/research", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idea }),
  });

  const ctype = res.headers.get("content-type") || "";
  if (!ctype.includes("text/event-stream")) {
    // Pre-stream rejection (validation, rate limit, busy) arrives as JSON.
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let event = "message";
      let data = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data) continue;
      let payload;
      try {
        payload = JSON.parse(data);
      } catch {
        continue;
      }
      if (event === "progress") handlers.onProgress?.(payload);
      else if (event === "report") handlers.onReport?.(payload);
      else if (event === "error") throw new Error(payload.error || "Research failed");
    }
  }
}

function setLoading(on) {
  digBtn.classList.toggle("loading", on);
  digBtn.disabled = on;
}

function showDigging() {
  statusEl.className = "status digging";
  statusEl.hidden = false;
  statusEl.innerHTML = `
    <div class="dig-head">⛏️ <span class="dots">Exhuming the graveyard</span></div>
    <ul class="dig-log" id="dig-log"></ul>`;
}

function logProgress(ev) {
  const log = document.getElementById("dig-log");
  if (!log) return;
  const li = document.createElement("li");
  li.textContent = `${PROGRESS_ICON[ev.type] || "•"} ${ev.text || ""}`;
  log.appendChild(li);
  while (log.children.length > 7) log.removeChild(log.firstChild);
}

function showError(msg) {
  statusEl.className = "status error";
  statusEl.hidden = false;
  statusEl.textContent = `⚰️ ${msg}`;
}

function render(data) {
  statusEl.hidden = true;

  // Verdict card
  document.getElementById("idea-summary").textContent = data.idea_summary || "";
  document.getElementById("verdict").textContent = data.verdict || "";

  const score = clamp(Number(data.graveyard_score) || 0, 0, 100);
  document.getElementById("meter-fill").style.width = `${score}%`;
  animateNumber(document.getElementById("score-num"), score);

  // Graves
  const graves = [...(data.predecessors || [])].sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
  );
  const countEl = document.getElementById("grave-count");
  const deadCount = graves.filter((g) => g.status !== "alive").length;
  if (graves.length === 0) {
    countEl.textContent = "An empty plot — no clear predecessors found";
  } else {
    const survivors = graves.length - deadCount;
    countEl.textContent = `${graves.length} who came before · ${deadCount} in the ground · ${survivors} still standing`;
  }

  const gy = document.getElementById("graves");
  gy.innerHTML = "";
  graves.forEach((g, idx) => gy.appendChild(graveCard(g, idx)));

  // The business case
  renderBusiness(data.business);

  // Timeline of attempts
  renderTimeline(graves);

  // Why now might be different
  const whyWrap = document.getElementById("why-now-wrap");
  if (data.why_now) {
    document.getElementById("why-now").textContent = data.why_now;
    whyWrap.hidden = false;
  } else {
    whyWrap.hidden = true;
  }

  // Differentiators — the escape routes out of this graveyard
  const diffs = data.differentiators || [];
  const diffWrap = document.getElementById("diff-wrap");
  const diffList = document.getElementById("diff-list");
  diffList.innerHTML = "";
  if (diffs.length) {
    for (const d of diffs) {
      const li = document.createElement("li");
      const angle = document.createElement("strong");
      angle.textContent = d.angle;
      li.appendChild(angle);
      if (d.why) {
        const why = document.createElement("p");
        why.textContent = d.why;
        li.appendChild(why);
      }
      diffList.appendChild(li);
    }
    diffWrap.hidden = false;
  } else {
    diffWrap.hidden = true;
  }

  // Takeaways
  const takeaways = data.takeaways || [];
  const wrap = document.getElementById("takeaways-wrap");
  const list = document.getElementById("takeaways");
  list.innerHTML = "";
  if (takeaways.length) {
    takeaways.forEach((t) => {
      const li = document.createElement("li");
      li.textContent = t;
      list.appendChild(li);
    });
    wrap.hidden = false;
  } else {
    wrap.hidden = true;
  }

  // Permalink + save buttons (server-side .md/.json export)
  const reportId = data._meta?.report_id;
  const shareRow = document.getElementById("share-row");
  if (reportId) {
    const path = `/r/${reportId}`;
    if (location.pathname !== path) history.replaceState(null, "", path);
    document.getElementById("permalink").href = path;
    document.getElementById("save-md").href = `/api/report/${reportId}.md`;
    document.getElementById("save-json").href = `/api/report/${reportId}.json`;
    shareRow.hidden = false;
  } else {
    shareRow.hidden = true;
  }

  resultsEl.hidden = false;
  resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ── The business case ─────────────────────────────────────────────────────
// Consistent format: stat tiles for numbers ("—" never rendered; a tile only
// appears when the engine produced a figure), prose for context, a severity-
// sorted risk list with evidence.

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

function fmtUsd(n) {
  if (n == null) return null;
  if (n >= 1e12) return `$${trimNum(n / 1e12)}T`;
  if (n >= 1e9) return `$${trimNum(n / 1e9)}B`;
  if (n >= 1e6) return `$${trimNum(n / 1e6)}M`;
  if (n >= 1e3) return `$${trimNum(n / 1e3)}K`;
  return `$${n}`;
}
function trimNum(x) {
  return (Math.round(x * 10) / 10).toString().replace(/\.0$/, "");
}

function statTile(label, value) {
  const tile = document.createElement("div");
  tile.className = "stat";
  const v = document.createElement("span");
  v.className = "stat-val";
  v.textContent = value;
  const l = document.createElement("span");
  l.className = "stat-label";
  l.textContent = label;
  tile.appendChild(v);
  tile.appendChild(l);
  return tile;
}

function fillStats(elId, entries) {
  const row = document.getElementById(elId);
  row.innerHTML = "";
  let count = 0;
  for (const [label, value] of entries) {
    if (value == null) continue;
    row.appendChild(statTile(label, value));
    count++;
  }
  return count;
}

function setText(elId, text) {
  const el = document.getElementById(elId);
  el.textContent = text || "";
  el.hidden = !text;
  return Boolean(text);
}

function renderBusiness(b) {
  const wrap = document.getElementById("biz-wrap");
  if (!b) {
    wrap.hidden = true;
    return;
  }

  // Market
  const marketStats = fillStats("market-stats", [
    ["TAM", fmtUsd(b.market.tam_usd)],
    ["SAM", fmtUsd(b.market.sam_usd)],
    ["SOM ~5yr", fmtUsd(b.market.som_usd)],
    ["CAGR", b.market.cagr_pct != null ? `${b.market.cagr_pct}%` : null],
  ]);
  const hasSummary = setText("market-summary", b.market.summary);
  const srcRow = document.getElementById("market-sources");
  srcRow.innerHTML = "";
  for (const url of b.market.sources || []) {
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = `☍ ${hostname(url)}`;
    a.title = url;
    srcRow.appendChild(a);
  }
  document.getElementById("biz-market").hidden =
    marketStats === 0 && !hasSummary && !b.market.sources?.length;

  // Investment
  const investStats = fillStats("invest-stats", [
    ["MVP build", fmtUsd(b.investment.mvp_usd)],
    ["To break-even", fmtUsd(b.investment.to_breakeven_usd)],
    ["Monthly burn", fmtUsd(b.investment.monthly_burn_usd)],
    [
      "To revenue",
      b.investment.months_to_revenue != null ? `${b.investment.months_to_revenue} mo` : null,
    ],
  ]);
  const hasInvestNotes = setText("invest-notes", b.investment.assumptions);
  document.getElementById("biz-invest").hidden = investStats === 0 && !hasInvestNotes;

  // Return profile
  const roiStats = fillStats("roi-stats", [
    ["Gross margin", b.roi.gross_margin_pct != null ? `${b.roi.gross_margin_pct}%` : null],
    ["CAC payback", b.roi.payback_months != null ? `${b.roi.payback_months} mo` : null],
  ]);
  const hasExits = setText("roi-exits", b.roi.exit_landscape ? `Exit landscape: ${b.roi.exit_landscape}` : "");
  const hasRoiNotes = setText("roi-notes", b.roi.assumptions);
  document.getElementById("biz-roi").hidden = roiStats === 0 && !hasExits && !hasRoiNotes;

  // Risks
  const riskCard = document.getElementById("biz-risks");
  const riskList = document.getElementById("risk-list");
  riskList.innerHTML = "";
  const risks = [...(b.risks || [])].sort(
    (a, c) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[c.severity] ?? 9)
  );
  for (const r of risks) {
    const row = document.createElement("div");
    row.className = `risk-row sev-${r.severity}`;

    const sev = document.createElement("span");
    sev.className = "risk-sev";
    sev.textContent = r.severity;

    const body = document.createElement("div");
    body.className = "risk-body";
    const text = document.createElement("div");
    text.className = "risk-text";
    text.textContent = r.risk;
    body.appendChild(text);
    if (r.evidence) {
      const ev = document.createElement("div");
      ev.className = "risk-evidence";
      ev.textContent = `Evidence: ${r.evidence}`;
      body.appendChild(ev);
    }

    const cat = document.createElement("span");
    cat.className = "risk-cat";
    cat.textContent = r.category.replace(/_/g, " ");

    row.appendChild(sev);
    row.appendChild(body);
    row.appendChild(cat);
    riskList.appendChild(row);
  }
  riskCard.hidden = risks.length === 0;

  wrap.hidden =
    document.getElementById("biz-market").hidden &&
    document.getElementById("biz-invest").hidden &&
    document.getElementById("biz-roi").hidden &&
    riskCard.hidden;
}

// ── Timeline of attempts ──────────────────────────────────────────────────
// A horizontal lifespan bar per predecessor — shows the *waves* of attempts
// (dot-com wave vs ZIRP wave) at a glance. Needs founded years to plot.

function renderTimeline(graves) {
  const wrap = document.getElementById("timeline-wrap");
  const tl = document.getElementById("timeline");
  tl.innerHTML = "";

  const nowYear = new Date().getFullYear();
  const entries = graves
    .filter((g) => Number.isFinite(g.founded))
    .map((g) => ({ ...g, end: Number.isFinite(g.ended) ? g.ended : nowYear }))
    .sort((a, b) => a.founded - b.founded);

  if (entries.length < 2) {
    wrap.hidden = true;
    return;
  }

  const minY = Math.min(...entries.map((e) => e.founded));
  const maxY = Math.max(...entries.map((e) => e.end), nowYear);
  const span = Math.max(maxY - minY, 1);
  const pct = (year) => ((year - minY) / span) * 100;

  for (const e of entries) {
    const row = document.createElement("div");
    row.className = "tl-row";

    const name = document.createElement("span");
    name.className = "tl-name";
    name.textContent = e.name;

    const track = document.createElement("div");
    track.className = "tl-track";

    const bar = document.createElement("div");
    bar.className = `tl-bar ${e.status}`;
    const left = pct(e.founded);
    const width = Math.max(pct(e.end) - left, 2);
    bar.style.left = `${left}%`;
    bar.style.width = `${width}%`;
    bar.title = `${e.name}: ${e.founded}–${e.status === "alive" ? "today" : e.end}`;

    const label = document.createElement("span");
    label.className = "tl-years";
    label.textContent =
      e.status === "alive" ? `${e.founded}→` : `${e.founded}–${e.end}`;
    bar.appendChild(label);

    track.appendChild(bar);
    row.appendChild(name);
    row.appendChild(track);
    tl.appendChild(row);
  }

  // Axis: first year, midpoint, last year.
  const axis = document.createElement("div");
  axis.className = "tl-axis";
  const mid = Math.round(minY + span / 2);
  for (const y of [minY, mid, maxY]) {
    const s = document.createElement("span");
    s.textContent = y;
    axis.appendChild(s);
  }
  tl.appendChild(axis);
  wrap.hidden = false;
}

function graveCard(g, idx) {
  const el = document.createElement("article");
  el.className = `grave ${g.status}`;
  el.style.animationDelay = `${Math.min(idx * 60, 400)}ms`;

  const lifespan = formatLifespan(g);
  el.innerHTML = `
    <div class="grave-head">
      <span class="grave-name"></span>
      <span class="badge"></span>
    </div>
    <div class="lifespan">${lifespan}</div>
    <p class="grave-did"></p>
    ${g.outcome ? `<p class="grave-outcome"></p>` : ""}
    ${g.lesson ? `<div class="grave-lesson"><span class="key">Lesson</span><span class="lesson-txt"></span></div>` : ""}
  `;
  // textContent assignments avoid HTML injection from model output.
  el.querySelector(".grave-name").textContent = g.name;
  el.querySelector(".badge").textContent = STATUS_LABEL[g.status] || g.status;
  el.querySelector(".grave-did").textContent = g.what_they_did || "";
  if (g.outcome) el.querySelector(".grave-outcome").textContent = g.outcome;
  if (g.lesson) el.querySelector(".lesson-txt").textContent = g.lesson;

  // Receipts: the server already restricts sources to http(s) URLs; belt and
  // suspenders here anyway before turning them into anchors.
  const sources = (g.sources || []).filter((u) => /^https?:\/\//i.test(u));
  if (sources.length) {
    const row = document.createElement("div");
    row.className = "grave-sources";
    for (const url of sources) {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = `☍ ${hostname(url)}`;
      a.title = url;
      row.appendChild(a);
    }
    el.appendChild(row);
  }
  return el;
}

function hostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "source";
  }
}

function formatLifespan(g) {
  const born = g.founded ? String(g.founded) : "?";
  if (g.status === "alive") {
    return `🌱 <span>${born} → today</span>`;
  }
  const died = g.ended ? String(g.ended) : "?";
  const years =
    g.founded && g.ended && g.ended >= g.founded ? ` <span class="rip">(${g.ended - g.founded} yrs)</span>` : "";
  return `<span>${born}</span> <span class="rip">—</span> <span>${died}</span>${years}`;
}

function animateNumber(el, target) {
  const dur = 700;
  const start = performance.now();
  const step = (now) => {
    const t = Math.min((now - start) / dur, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = Math.round(eased * target);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

// Copy-permalink button.
document.getElementById("copy-link").addEventListener("click", async (e) => {
  try {
    await navigator.clipboard.writeText(location.href);
    e.target.textContent = "copied ✓";
    setTimeout(() => (e.target.textContent = "copy link"), 1600);
  } catch {
    /* clipboard unavailable (http, permissions) — the permalink is still visible */
  }
});

// ── Boot: permalinks, deep links, recent digs ─────────────────────────────

// Permalink page: /r/<id> loads a stored report instead of digging.
async function loadPermalink(id) {
  try {
    const record = await fetchJson(`/api/report/${id}`).catch(() => {
      throw new Error("That report has crumbled to dust (not found).");
    });
    ideaEl.value = record.idea || "";
    const report = record.report || {};
    report._meta = { ...(report._meta || {}), report_id: record.id };
    render(report);
  } catch (err) {
    showError(err.message);
  }
}

// Recently exhumed list on the landing page.
async function loadRecent() {
  try {
    const { reports } = await fetchJson("/api/recent");
    if (!Array.isArray(reports) || reports.length === 0) return;
    const list = document.getElementById("recent-list");
    for (const r of reports) {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = `/r/${r.id}`;
      a.textContent = r.idea_summary || "(untitled idea)";
      const score = document.createElement("span");
      score.className = "recent-score";
      score.textContent =
        r.graveyard_score == null ? "" : `${r.graveyard_score}/100`;
      li.appendChild(a);
      li.appendChild(score);
      list.appendChild(li);
    }
    document.getElementById("recent-wrap").hidden = false;
  } catch {
    /* recent list is decorative */
  }
}

// ── Settings screen ───────────────────────────────────────────────────────
// Everything the server reads from the environment is editable here; values
// persist server-side (data/settings.json) and apply immediately — no restart.

const settingsOverlay = document.getElementById("settings-overlay");
const settingsForm = document.getElementById("settings-form");
const settingsStatus = document.getElementById("settings-status");

document.getElementById("open-settings").addEventListener("click", openSettings);
document.getElementById("close-settings").addEventListener("click", closeSettings);
settingsOverlay.addEventListener("click", (e) => {
  if (e.target === settingsOverlay) closeSettings();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !settingsOverlay.hidden) closeSettings();
});

function closeSettings() {
  settingsOverlay.hidden = true;
}

function setSettingsStatus(text, ok) {
  settingsStatus.textContent = text;
  settingsStatus.className = ok === undefined ? "" : ok ? "status-ok" : "status-bad";
}

async function openSettings() {
  settingsOverlay.hidden = false;
  setSettingsStatus("Loading…");
  try {
    const { port, settings } = await fetchJson("/api/settings");
    for (const input of settingsForm.querySelectorAll("[data-key]")) {
      const s = settings[input.dataset.key];
      if (!s) continue;
      if (input.hasAttribute("data-secret")) {
        input.value = "";
        if (s.set) input.placeholder = "•••••••• saved — leave blank to keep";
      } else {
        input.value = s.value ?? "";
      }
    }
    settingsForm.querySelectorAll("[data-clear]").forEach((c) => (c.checked = false));
    document.getElementById("port-display").textContent = String(port);
    setSettingsStatus("");
  } catch {
    setSettingsStatus("Could not load settings.", false);
  }
}

function collectSettingsPatch() {
  const patch = {};
  for (const input of settingsForm.querySelectorAll("[data-key]")) {
    const key = input.dataset.key;
    const value = input.value.trim();
    if (input.hasAttribute("data-secret")) {
      if (value) patch[key] = value; // typed a new secret
    } else {
      patch[key] = value; // "" clears the override → env/default applies
    }
  }
  for (const box of settingsForm.querySelectorAll("[data-clear]")) {
    if (box.checked) patch[box.dataset.clear] = null; // explicit secret clear
  }
  return patch;
}

async function saveSettingsForm() {
  const data = await postJson("/api/settings", collectSettingsPatch());
  applyEngineBadge(data.engine);
  return data;
}

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  setSettingsStatus("Saving…");
  try {
    await saveSettingsForm();
    setSettingsStatus("Saved ✓ — changes apply immediately.", true);
  } catch (err) {
    setSettingsStatus(err.message, false);
  }
});

// "save & test" buttons: persist the current form, then live-check the target.
settingsForm.querySelectorAll(".test-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const target = btn.dataset.test;
    btn.disabled = true;
    setSettingsStatus(`Testing ${target}…`);
    try {
      await saveSettingsForm();
      const { ok, detail } = await postJson("/api/settings/test", { target });
      setSettingsStatus(detail, ok);
    } catch (err) {
      setSettingsStatus(err.message, false);
    } finally {
      btn.disabled = false;
    }
  });
});

{
  const permalink = location.pathname.match(/^\/r\/([A-Za-z0-9_-]{4,24})$/);
  if (permalink) {
    loadPermalink(permalink[1]);
  } else {
    // Deep-link: /?idea=<text> prefills the pitch; add &dig=1 to auto-run it.
    const params = new URLSearchParams(location.search);
    const preIdea = params.get("idea");
    if (preIdea) {
      ideaEl.value = preIdea.slice(0, 2000);
      if (params.get("dig") === "1") form.requestSubmit();
    }
    loadRecent();
  }
  // Deep-link straight to settings: /#settings
  if (location.hash === "#settings") openSettings();
}

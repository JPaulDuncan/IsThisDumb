// DejaView front-end. Talks to /api/research and renders the graveyard.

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

const DIGGING_LINES = [
  "Exhuming the graveyard",
  "Reading the tombstones",
  "Interviewing the ghosts",
  "Cross-checking the death certificates",
  "Following the money to the survivors",
];

// Show which engine is running.
fetch("/api/health")
  .then((r) => r.json())
  .then(({ engine }) => {
    if (!engine) return;
    engineEl.textContent = engine.label;
    engineEl.classList.add(engine.web ? "live" : "mock");
    footEngine.textContent = `powered by ${engine.label} · ${engine.model}`;
  })
  .catch(() => {});

// Example chips fill the box.
document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    ideaEl.value = chip.dataset.idea;
    ideaEl.focus();
  });
});

let diggingTimer = null;

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const idea = ideaEl.value.trim();
  if (idea.length < 3) return;

  setLoading(true);
  showDigging();
  resultsEl.hidden = true;

  try {
    const res = await fetch("/api/research", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idea }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    render(data);
  } catch (err) {
    showError(err.message);
  } finally {
    setLoading(false);
  }
});

function setLoading(on) {
  digBtn.classList.toggle("loading", on);
  digBtn.disabled = on;
}

function showDigging() {
  let i = 0;
  statusEl.className = "status digging";
  statusEl.hidden = false;
  const paint = () => {
    statusEl.innerHTML = `🕯️ <span class="dots">${DIGGING_LINES[i % DIGGING_LINES.length]}</span>`;
    i++;
  };
  paint();
  clearInterval(diggingTimer);
  diggingTimer = setInterval(paint, 2600);
}

function stopDigging() {
  clearInterval(diggingTimer);
  diggingTimer = null;
}

function showError(msg) {
  stopDigging();
  statusEl.className = "status error";
  statusEl.hidden = false;
  statusEl.textContent = `⚰️ ${msg}`;
}

function render(data) {
  stopDigging();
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

  resultsEl.hidden = false;
  resultsEl.scrollIntoView({ behavior: "smooth", block: "start" });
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
  return el;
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

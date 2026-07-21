// YayOrNay runtime settings.
//
// Everything the app reads from the environment can also be configured from
// the site's Settings screen. Saved values live in data/settings.json and
// are applied ON TOP of the boot environment:
//
//   settings.json  >  .env / process environment  >  built-in defaults
//
// The rest of the codebase reads process.env at call time, so "applying"
// settings simply means writing them into process.env (and restoring the
// boot value when an override is cleared). No other module changes needed.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

function dataDir() {
  return process.env.YAYORNAY_DATA_DIR || join(__dirname, "..", "data");
}
const settingsPath = () => join(dataDir(), "settings.json");

// Snapshot of the environment at boot — the fallback when an override is
// cleared. Captured once, before any override is applied.
const BOOT_ENV = { ...process.env };

// Every user-configurable knob. `def` values mirror the hardcoded fallbacks
// in server.js / lib/research.js so the Settings UI shows the truth.
export const SETTING_DEFS = {
  // Engine selection
  YAYORNAY_PROVIDER: { kind: "enum", options: ["auto", "anthropic", "ollama", "mock"], def: "auto" },

  // Frontier: Anthropic Claude
  ANTHROPIC_API_KEY: { kind: "secret" },
  ANTHROPIC_MODEL: { kind: "string", def: "claude-opus-4-8" },
  ANTHROPIC_BASE_URL: { kind: "url", def: "https://api.anthropic.com" },

  // Local: Ollama
  OLLAMA_HOST: { kind: "url", def: "http://localhost:11434" },
  OLLAMA_MODEL: { kind: "string", def: "llama3.1" },
  OLLAMA_NUM_CTX: { kind: "int", def: 16384, min: 1024, max: 1048576 },
  YAYORNAY_LOCAL_TOOLS: { kind: "enum", options: ["on", "off"], def: "on" },

  // Search backends for the local tool chain
  BRAVE_API_KEY: { kind: "secret" },
  SEARXNG_URL: { kind: "url" },

  // Research budgets (local tool loop)
  YAYORNAY_TOOL_ROUNDS: { kind: "int", def: 8, min: 1, max: 32 },
  YAYORNAY_TOOL_CALLS: { kind: "int", def: 12, min: 1, max: 64 },

  // Server guardrails
  YAYORNAY_RATE_MAX: { kind: "int", def: 6, min: 1, max: 1000 },
  YAYORNAY_RATE_WINDOW_MIN: { kind: "int", def: 10, min: 1, max: 1440 },
  YAYORNAY_MAX_CONCURRENT: { kind: "int", def: 2, min: 1, max: 64 },
  YAYORNAY_TIMEOUT_SEC: { kind: "int", def: 240, min: 30, max: 3600 },
  YAYORNAY_CACHE_TTL_HOURS: { kind: "int", def: 24, min: 0, max: 8760 },
};

let overrides = {};

export async function initSettings() {
  try {
    const parsed = JSON.parse(await readFile(settingsPath(), "utf8"));
    overrides = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    overrides = {}; // no file yet, or unreadable — env/defaults apply
  }
  for (const key of Object.keys(overrides)) {
    if (!SETTING_DEFS[key]) delete overrides[key];
  }
  applyToEnv();
}

function applyToEnv() {
  for (const key of Object.keys(SETTING_DEFS)) {
    const val = overrides[key];
    if (val !== undefined && val !== null && val !== "") {
      process.env[key] = String(val);
    } else if (BOOT_ENV[key] !== undefined) {
      process.env[key] = BOOT_ENV[key];
    } else {
      delete process.env[key];
    }
  }
}

// What the Settings UI sees. Secrets are never echoed — only whether one is
// set and where it came from.
export function settingsView() {
  const out = {};
  for (const [key, def] of Object.entries(SETTING_DEFS)) {
    const effective = process.env[key] ?? "";
    const source =
      overrides[key] !== undefined
        ? "settings"
        : BOOT_ENV[key] !== undefined && BOOT_ENV[key] !== ""
          ? "env"
          : "default";
    if (def.kind === "secret") {
      out[key] = { secret: true, set: effective !== "", source };
    } else {
      out[key] = {
        value: effective !== "" ? effective : def.def != null ? String(def.def) : "",
        source,
        ...(def.options ? { options: def.options } : {}),
      };
    }
  }
  return out;
}

// Apply a patch of {KEY: value} pairs. null or "" clears the override (the
// boot environment / default takes back over). Unknown keys and out-of-range
// values are rejected with a 400-flavored error.
export async function saveSettings(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw invalid("Settings body must be a JSON object.");
  }
  const next = { ...overrides };
  for (const [key, raw] of Object.entries(patch)) {
    const def = SETTING_DEFS[key];
    if (!def) throw invalid(`Unknown setting "${key}".`);
    if (raw === null || raw === "") {
      delete next[key];
      continue;
    }
    next[key] = validateValue(key, def, raw);
  }
  await mkdir(dataDir(), { recursive: true });
  await writeFile(settingsPath(), JSON.stringify(next, null, 2));
  overrides = next;
  applyToEnv();
  return settingsView();
}

function validateValue(key, def, raw) {
  const s = String(raw).trim();
  switch (def.kind) {
    case "enum":
      if (!def.options.includes(s)) {
        throw invalid(`${key} must be one of: ${def.options.join(", ")}.`);
      }
      return s;
    case "int": {
      const n = Number(s);
      if (!Number.isInteger(n) || n < def.min || n > def.max) {
        throw invalid(`${key} must be an integer between ${def.min} and ${def.max}.`);
      }
      return n;
    }
    case "url":
      if (!/^https?:\/\/[^\s]+$/i.test(s) || s.length > 500) {
        throw invalid(`${key} must be an http(s) URL.`);
      }
      return s.replace(/\/$/, "");
    case "secret":
      if (s.length > 500) throw invalid(`${key} is too long.`);
      return s;
    default:
      if (s.length > 200) throw invalid(`${key} is too long.`);
      return s;
  }
}

function invalid(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

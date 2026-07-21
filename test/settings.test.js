// Tests for lib/settings.js — the Settings-screen persistence layer.
// Precedence: settings.json > boot environment > built-in defaults.

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ✓ ${name}`);
}

// Isolate persistence in a temp dir, and seed a boot-env value BEFORE the
// module snapshots the environment.
const dir = mkdtempSync(join(tmpdir(), "yayornay-settings-"));
process.env.YAYORNAY_DATA_DIR = dir;
process.env.OLLAMA_MODEL = "model-from-env";
delete process.env.ANTHROPIC_API_KEY;

const { initSettings, settingsView, saveSettings, SETTING_DEFS } = await import(
  "../lib/settings.js"
);

// ── init + sources ──────────────────────────────────────────────────────────

await initSettings();
{
  const view = settingsView();
  assert.equal(view.OLLAMA_MODEL.value, "model-from-env");
  assert.equal(view.OLLAMA_MODEL.source, "env");
  assert.equal(view.OLLAMA_NUM_CTX.value, "16384");
  assert.equal(view.OLLAMA_NUM_CTX.source, "default");
  assert.equal(view.ANTHROPIC_API_KEY.secret, true);
  assert.equal(view.ANTHROPIC_API_KEY.set, false);
  assert.equal(view.YAYORNAY_PROVIDER.options.length, 4);
  ok("initSettings exposes env values, defaults, and sources");
}

// ── overrides win, persist, and apply to process.env ────────────────────────

{
  const view = await saveSettings({ OLLAMA_MODEL: "qwen2.5", YAYORNAY_RATE_MAX: 20 });
  assert.equal(process.env.OLLAMA_MODEL, "qwen2.5");
  assert.equal(process.env.YAYORNAY_RATE_MAX, "20");
  assert.equal(view.OLLAMA_MODEL.value, "qwen2.5");
  assert.equal(view.OLLAMA_MODEL.source, "settings");

  const onDisk = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(onDisk.OLLAMA_MODEL, "qwen2.5");
  assert.equal(onDisk.YAYORNAY_RATE_MAX, 20);
  ok("saved settings override env, hit process.env, and persist to disk");
}

// ── clearing falls back to the boot env ─────────────────────────────────────

{
  const view = await saveSettings({ OLLAMA_MODEL: null });
  assert.equal(process.env.OLLAMA_MODEL, "model-from-env");
  assert.equal(view.OLLAMA_MODEL.source, "env");
  ok("clearing an override restores the boot-env value");
}

// ── secrets are stored but never echoed ─────────────────────────────────────

{
  const view = await saveSettings({ ANTHROPIC_API_KEY: "sk-ant-test-123" });
  assert.equal(process.env.ANTHROPIC_API_KEY, "sk-ant-test-123");
  assert.equal(view.ANTHROPIC_API_KEY.set, true);
  assert.equal("value" in view.ANTHROPIC_API_KEY, false);
  ok("secrets apply to env but are masked in the view");

  const cleared = await saveSettings({ ANTHROPIC_API_KEY: null });
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(cleared.ANTHROPIC_API_KEY.set, false);
  ok("clearing a secret with no env fallback unsets it entirely");
}

// ── validation ──────────────────────────────────────────────────────────────

{
  for (const [patch, why] of [
    [{ NOT_A_SETTING: "x" }, "unknown key"],
    [{ YAYORNAY_PROVIDER: "skynet" }, "bad enum"],
    [{ YAYORNAY_RATE_MAX: "many" }, "non-integer"],
    [{ YAYORNAY_RATE_MAX: 0 }, "below min"],
    [{ OLLAMA_HOST: "not-a-url" }, "bad url"],
  ]) {
    await assert.rejects(
      () => saveSettings(patch),
      (err) => err.status === 400,
      `expected 400 for ${why}`
    );
  }
  ok("invalid patches are rejected with 400s");
}

// ── re-init reloads persisted overrides ─────────────────────────────────────

{
  await saveSettings({ YAYORNAY_TOOL_ROUNDS: 5 });
  process.env.YAYORNAY_TOOL_ROUNDS = "trampled"; // simulate external mutation
  await initSettings(); // fresh boot re-reads the file
  assert.equal(process.env.YAYORNAY_TOOL_ROUNDS, "5");
  ok("initSettings re-applies persisted overrides on restart");
}

// Every SETTING_DEF appears in the view (Settings UI can render everything).
{
  const view = settingsView();
  for (const key of Object.keys(SETTING_DEFS)) {
    assert.ok(view[key], `missing ${key} in settings view`);
  }
  ok("every defined setting is exposed to the UI");
}

console.log(`\n${passed} checks passed ✔\n`);

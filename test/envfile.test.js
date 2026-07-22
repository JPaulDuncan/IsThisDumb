// Regression test: .env-file values must survive settings initialization.
//
// The original bug: lib/settings.js snapshotted the boot environment at
// module-import time, but the .env file was loaded by server.js *after*
// imports evaluated — so applyToEnv() erased every .env-configured value.
// initSettings({envFile}) now owns the dotenv load and snapshots afterwards.

import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ✓ ${name}`);
}

const dir = mkdtempSync(join(tmpdir(), "yayornay-envfile-"));
process.env.YAYORNAY_DATA_DIR = dir;
delete process.env.OLLAMA_MODEL;
delete process.env.ANTHROPIC_API_KEY;

const envFile = join(dir, ".env");
writeFileSync(
  envFile,
  [
    "# comment line",
    "OLLAMA_MODEL=env-file-model",
    "ANTHROPIC_API_KEY='sk-from-file'",
    "EMPTY=",
    "",
  ].join("\n")
);

// Import AFTER the env is staged — mirrors the real server boot sequence.
const { initSettings, saveSettings, settingsView, cfg, cfgInt, cfgUrl } =
  await import("../lib/settings.js");
await initSettings({ envFile });

{
  assert.equal(process.env.OLLAMA_MODEL, "env-file-model");
  assert.equal(process.env.ANTHROPIC_API_KEY, "sk-from-file");
  ok(".env values survive settings init (regression: boot-snapshot ordering)");

  const view = settingsView();
  assert.equal(view.OLLAMA_MODEL.source, "env");
  assert.equal(view.ANTHROPIC_API_KEY.set, true);
  ok(".env values are reported with source=env");
}

{
  await saveSettings({ OLLAMA_MODEL: "override-model" });
  assert.equal(process.env.OLLAMA_MODEL, "override-model");
  await saveSettings({ OLLAMA_MODEL: null });
  assert.equal(process.env.OLLAMA_MODEL, "env-file-model");
  ok("clearing an override falls back to the .env-file value");
}

// cfg helpers: env wins, defaults fill, urls get trimmed.
{
  assert.equal(cfg("OLLAMA_MODEL"), "env-file-model");
  assert.equal(cfg("ANTHROPIC_MODEL"), "claude-opus-4-8"); // default
  assert.equal(cfgInt("OLLAMA_NUM_CTX"), 16384); // default
  process.env.YAYORNAY_TOOL_ROUNDS = "0"; // below min → default
  assert.equal(cfgInt("YAYORNAY_TOOL_ROUNDS"), 8);
  delete process.env.YAYORNAY_TOOL_ROUNDS;
  await saveSettings({ OLLAMA_HOST: "http://box:11434/" });
  assert.equal(cfgUrl("OLLAMA_HOST"), "http://box:11434"); // trailing slash trimmed
  ok("cfg/cfgInt/cfgUrl resolve env → defaults with validation");
}

console.log(`\n${passed} checks passed ✔\n`);

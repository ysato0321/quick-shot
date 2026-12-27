import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SESSION_SECRETS_KEY, SETTINGS_STORAGE_KEY } from "./secretStorage.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const config = JSON.parse(read("src-tauri/tauri.conf.json"));

test("shows QuickShot as the app name", () => {
  assert.equal(config.productName, "QuickShot");
  assert.equal(config.app.windows[0].title, "QuickShot");
  assert.match(read("index.html"), /<title>QuickShot<\/title>/);
});

test("keeps storage and updater identities from before the rename", () => {
  assert.equal(config.identifier, "app.quickshot.desktop");
  assert.match(read("src-tauri/src/secrets.rs"), /SERVICE: &str = "app\.quickshot\.desktop"/);
  assert.equal(SETTINGS_STORAGE_KEY, "quick-shot-settings");
  assert.equal(SESSION_SECRETS_KEY, "quick-shot-session-secrets");
  assert.deepEqual(config.plugins.updater.endpoints, [
    "https://github.com/ysato0321/quick-shot/releases/latest/download/latest.json",
  ]);
});

test("migrates Windows installs made under the former product name", () => {
  const { nsis, wix } = config.bundle.windows;
  const hooks = read(join("src-tauri", nsis.installerHooks));
  assert.match(hooks, /!define LEGACY_PRODUCTNAME "quick-shot"/);
  assert.match(hooks, /!macro NSIS_HOOK_POSTINSTALL/);
  assert.match(read("src-tauri/Cargo.toml"), /^name = "quick-shot"$/m);
  assert.equal(wix.upgradeCode, "aa5f1ebc-aa12-538f-b80b-b021d8722d60");
});

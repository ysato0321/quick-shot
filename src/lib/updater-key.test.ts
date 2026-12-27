import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decodePublicKey, verifySignature } from "../../scripts/check-updater-key.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts/check-updater-key.mjs");
const tauriCli = join(root, "node_modules/@tauri-apps/cli/tauri.js");
const password = "test-password";

let dir: string;
let first: { secret: string; pubkey: string };
let second: { secret: string; pubkey: string };

function generateKey(name: string) {
  const path = join(dir, `${name}.key`);
  const result = spawnSync(process.execPath, [tauriCli, "signer", "generate", "--ci", "-w", path, "-p", password], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return { secret: readFileSync(path, "utf8"), pubkey: readFileSync(`${path}.pub`, "utf8") };
}

function check(pubkey: string, secret: string, secretPassword = password) {
  const config = join(dir, "tauri.conf.json");
  writeFileSync(config, JSON.stringify({ version: "1.0.0", plugins: { updater: { pubkey } } }));
  return spawnSync(process.execPath, [script, config], {
    encoding: "utf8",
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: secret, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: secretPassword },
  });
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "updater-key-test-"));
  first = generateKey("first");
  second = generateKey("second");
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the app ships a valid updater public key", () => {
  const config = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
  assert.equal(decodePublicKey(config.plugins.updater.pubkey).length, 42);
});

test("accepts a signing key that matches the public key", () => {
  const result = check(first.pubkey, first.secret);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /matches plugins\.updater\.pubkey/);
});

test("rejects a signing key for another public key", () => {
  const result = check(second.pubkey, first.secret);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::TAURI_SIGNING_PRIVATE_KEY .* does not match plugins\.updater\.pubkey/);
});

test("rejects a public key whose key bytes differ under the same key ID", () => {
  const [comment, line] = Buffer.from(first.pubkey, "base64").toString().split("\n");
  const bytes = Buffer.from(line, "base64");
  const other = decodePublicKey(second.pubkey) as Buffer;
  other.copy(bytes, 10, 10);
  const forged = Buffer.from(`${comment}\n${bytes.toString("base64")}\n`).toString("base64");
  const result = check(forged, first.secret);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot verify/);
});

test("rejects a wrong password and missing secrets", () => {
  const wrong = check(first.pubkey, first.secret, "wrong-password");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Could not sign/);
  const missing = check(first.pubkey, "");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing TAURI_SIGNING_PRIVATE_KEY/);
});

test("rejects a malformed public key or signature", () => {
  assert.throws(() => decodePublicKey(`${first.pubkey}\n`), /not valid base64/);
  assert.throws(() => decodePublicKey(first.secret), /not a Tauri updater public key/);
  assert.throws(() => verifySignature(Buffer.from("x"), first.pubkey, first.pubkey));
});

test("the release prepare job runs the key check", () => {
  const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  const prepare = workflow.slice(workflow.indexOf("  prepare:"), workflow.indexOf("  publish:"));
  assert.match(prepare, /run: node scripts\/check-updater-key\.mjs/);
});

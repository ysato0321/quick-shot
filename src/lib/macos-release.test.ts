import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildEnv,
  checkNotaryAccess,
  installIntermediate,
  intermediatePath,
  normalizePrivateKey,
  parseTarget,
  requiredSecrets,
  verifyApp,
} from "../../scripts/build-macos-release.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts/build-macos-release.mjs");
const unixOnly = { skip: process.platform === "win32" };
const fakeKey = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";

let dir: string;
let bin: string;
let app: string;
let env: NodeJS.ProcessEnv;

function stub(name: string, body: string) {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function stubSignedApp({
  authority = "Developer ID Application: Example (TEAM123456)",
  staple = 0,
} = {}) {
  stub("codesign", `echo "Authority=${authority}" >&2`);
  stub("xcrun", `exit ${staple}`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "macos-release-test-"));
  bin = join(dir, "bin");
  app = join(dir, "QuickShot.app");
  mkdirSync(bin);
  mkdirSync(app);
  env = { PATH: `${bin}${delimiter}${process.env.PATH}`, APPLE_API_KEY_PATH: "/tmp/AuthKey.p8" };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("accepts only the build command with a target", () => {
  assert.equal(parseTarget(["build", "--target", "aarch64-apple-darwin"]), "aarch64-apple-darwin");
  assert.throws(() => parseTarget(["build"]), /Usage/);
  assert.throws(() => parseTarget(["build", "--target", "aarch64-apple-darwin", "--no-sign"]), /Usage/);
});

test("normalizes the .p8 private key", () => {
  assert.equal(normalizePrivateKey(fakeKey.replaceAll("\n", "\r\n")), `${fakeKey}\n`);
  assert.equal(normalizePrivateKey(fakeKey.replaceAll("\n", "\\n")), `${fakeKey}\n`);
  assert.throws(() => normalizePrivateKey("not a key"), /APPLE_API_PRIVATE_KEY/);
});

test("passes only the API key path to Tauri", () => {
  const next = buildEnv(
    { APPLE_API_PRIVATE_KEY: fakeKey, APPLE_API_KEY: "KEYID", APPLE_ID: "id", APPLE_SIGNING_IDENTITY: "-" },
    "/tmp/AuthKey.p8",
  );
  assert.deepEqual(next, { APPLE_API_KEY: "KEYID", APPLE_API_KEY_PATH: "/tmp/AuthKey.p8" });
});

test("stops before building when secrets are missing", () => {
  const result = spawnSync(process.execPath, [script, "build", "--target", "aarch64-apple-darwin"], {
    env: { PATH: process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::Missing APPLE_CERTIFICATE, /);
});

test("reports rejected notary credentials without the history", unixOnly, () => {
  stub("xcrun", `[ "$1" = "--find" ] && exit 0; echo "secret-history"; echo "HTTP status code: 401" >&2; exit 1`);
  assert.throws(
    () => checkNotaryAccess(env),
    (error: Error) => error.message.includes("401") && !error.message.includes("secret-history"),
  );
});

test("installs the Developer ID G2 intermediate when it is missing", unixOnly, () => {
  const cert = new X509Certificate(readFileSync(intermediatePath));
  assert.match(cert.subject, /CN=Developer ID Certification Authority/);
  const hash = cert.fingerprint.replaceAll(":", "");
  const marker = join(dir, "installed");
  stub(
    "security",
    `case "$1" in
  find-certificate) [ -f "${marker}" ] && echo "SHA-1 hash: ${hash}"; exit 0 ;;
  default-keychain) echo '    "/tmp/login.keychain-db"' ;;
  add-certificates) [ "$3" = "/tmp/login.keychain-db" ] && touch "${marker}" ;;
esac`,
  );
  installIntermediate(env, dir);
  assert.equal(readFileSync(marker, "utf8"), "");
});

test("accepts a notarized Developer ID app", unixOnly, () => {
  stubSignedApp();
  verifyApp(app, env);
});

test("rejects apps that are not signed and notarized", unixOnly, () => {
  assert.throws(() => verifyApp(join(dir, "Missing.app"), env), /Missing app bundle/);
  stubSignedApp({ authority: "Apple Development: Example (TEAM123456)" });
  assert.throws(() => verifyApp(app, env), /not signed with a Developer ID Application/);
  stubSignedApp({ staple: 65 });
  assert.throws(() => verifyApp(app, env), /stapled notarization ticket/);
  stub("codesign", "exit 1");
  assert.throws(() => verifyApp(app, env), /code signature is invalid/);
});

test("the release workflow signs and notarizes the macOS build", () => {
  const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  const prepare = workflow.slice(workflow.indexOf("  prepare:"), workflow.indexOf("  publish:"));
  const publish = workflow.slice(workflow.indexOf("  publish:"));
  assert.doesNotMatch(workflow, /APPLE_SIGNING_IDENTITY/);
  assert.match(publish, /tauriScript: "node scripts\/build-macos-release\.mjs"/);
  for (const name of requiredSecrets) {
    assert.ok(prepare.includes(`${name}: \${{ secrets.${name} }}`), name);
    assert.ok(publish.includes(`${name}: \${{ runner.os == 'macOS' && secrets.${name} || '' }}`), name);
  }
});

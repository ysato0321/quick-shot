import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = "scripts/bump-bundle-version.mjs";
const configFile = "src-tauri/tauri.conf.json";

function withFixture(config: string, run: (bump: () => ReturnType<typeof spawnSync>, read: () => string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "bundle-version-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "src-tauri"));
    copyFileSync(join(root, script), join(dir, script));
    writeFileSync(join(dir, configFile), config);
    run(
      () => spawnSync(process.execPath, [join(dir, script)], { encoding: "utf8" }),
      () => readFileSync(join(dir, configFile), "utf8"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixture(bundleVersion: unknown): string {
  return `${JSON.stringify({ version: "1.0.0", bundle: { macOS: { bundleVersion } } }, null, 2)}\n`;
}

test("only npm run bump:bundle changes bundleVersion", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const bumping = Object.keys(pkg.scripts).filter((name) => /bump/.test(pkg.scripts[name]));
  assert.deepEqual(bumping, ["bump:bundle"]);
  assert.equal(pkg.scripts["bump:bundle"], `node ${script}`);
});

test("bundleVersion is an integer string", () => {
  const config = JSON.parse(readFileSync(join(root, configFile), "utf8"));
  assert.equal(typeof config.bundle.macOS.bundleVersion, "string");
  assert.match(config.bundle.macOS.bundleVersion, /^[1-9]\d*$/);
});

test("bump increments bundleVersion and leaves the rest of the file unchanged", () => {
  const original = readFileSync(join(root, configFile), "utf8");
  const current = JSON.parse(original).bundle.macOS.bundleVersion as string;
  withFixture(original, (bump, read) => {
    assert.equal(bump().status, 0);
    assert.equal(bump().status, 0);
    const expected = original.replace(
      `"bundleVersion": "${current}"`,
      `"bundleVersion": "${Number(current) + 2}"`,
    );
    assert.equal(read(), expected);
  });
});

test("bump keeps CRLF line endings", () => {
  const original = fixture("9").replace(/\n/g, "\r\n");
  withFixture(original, (bump, read) => {
    assert.equal(bump().status, 0);
    assert.equal(read(), fixture("10").replace(/\n/g, "\r\n"));
  });
});

test("bump rejects missing or non-integer values without rewriting the file", () => {
  for (const value of [undefined, 1, "0", "1.0.0", "abc", ""]) {
    const original = fixture(value);
    withFixture(original, (bump, read) => {
      assert.notEqual(bump().status, 0);
      assert.equal(read(), original);
    });
  }
});

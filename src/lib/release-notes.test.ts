import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("the current version has release notes", () => {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const notes = readFileSync(join(root, `docs/releases/v${version}.md`), "utf8");
  assert.notEqual(notes.trim(), "");
  assert.doesNotMatch(notes, /TODO/, "リリースノートにひな形の TODO が残っています");
});

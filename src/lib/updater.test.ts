import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDownloadProgress } from "./updater.ts";

test("formats download progress as a percentage when the total is known", () => {
  assert.equal(formatDownloadProgress(25, 100), "25%");
  assert.equal(formatDownloadProgress(200, 100), "100%");
});

test("falls back to a byte count when the total is unknown", () => {
  assert.equal(formatDownloadProgress(42), "42 B");
  assert.equal(formatDownloadProgress(42, 0), "42 B");
});

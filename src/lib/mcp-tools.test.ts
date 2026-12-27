import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canFetchMcpTools,
  isToolAllowed,
  mergeListedTools,
  normalizeToolPermissions,
  setToolAllowed,
} from "./mcp-tools.ts";

test("denies unknown, missing, and newly discovered tools by default", () => {
  assert.equal(isToolAllowed(undefined, "read_file"), false);
  assert.equal(isToolAllowed([], "read_file"), false);
  assert.equal(
    isToolAllowed([{ name: "read_file", description: "", allowed: false }], "read_file"),
    false,
  );
  assert.equal(
    isToolAllowed([{ name: "read_file", description: "", allowed: true }], "read_file"),
    true,
  );
  assert.equal(
    isToolAllowed([{ name: "read_file", description: "", allowed: true }], "write_file"),
    false,
  );
});

test("normalizes saved tool permissions and defaults missing allowed to false", () => {
  assert.deepEqual(normalizeToolPermissions(undefined), []);
  assert.deepEqual(
    normalizeToolPermissions([
      { name: " read_file " },
      { name: "read_file", allowed: true },
      { name: "", allowed: true },
      { name: "write_file", description: "Write", allowed: true },
      "skip",
    ]),
    [
      { name: "read_file", description: "", allowed: false },
      { name: "write_file", description: "Write", allowed: true },
    ],
  );
});

test("merges a fresh listing without granting new tools", () => {
  const merged = mergeListedTools(
    [
      { name: "read_file", description: "old", allowed: true },
      { name: "gone", description: "kept", allowed: true },
    ],
    [
      { name: "read_file", description: "Read a file" },
      { name: "write_file", description: "Write a file" },
    ],
  );
  assert.deepEqual(merged, [
    { name: "read_file", description: "Read a file", allowed: true },
    { name: "write_file", description: "Write a file", allowed: false },
    { name: "gone", description: "kept", allowed: true },
  ]);
});

test("toggles one tool without changing the others", () => {
  assert.deepEqual(
    setToolAllowed(
      [
        { name: "read_file", description: "", allowed: false },
        { name: "write_file", description: "", allowed: false },
      ],
      "read_file",
      true,
    ),
    [
      { name: "read_file", description: "", allowed: true },
      { name: "write_file", description: "", allowed: false },
    ],
  );
});

test("enables tool listing only when the selected transport has an endpoint", () => {
  assert.equal(canFetchMcpTools({ transport: "stdio", command: "", url: "" }), false);
  assert.equal(canFetchMcpTools({ transport: "stdio", command: "mcp-files", url: "" }), true);
  assert.equal(canFetchMcpTools({ transport: "http", command: "mcp-files", url: "" }), false);
  assert.equal(
    canFetchMcpTools({ transport: "http", command: "", url: "https://example.com/mcp" }),
    true,
  );
  assert.equal(
    canFetchMcpTools({ transport: "http", command: "", url: "http://127.0.0.1:3000/mcp" }),
    true,
  );
  assert.equal(
    canFetchMcpTools({ transport: "http", command: "", url: "http://example.com/mcp" }),
    false,
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMcpArgs, parseMcpArgs } from "./mcp-args.ts";

test("keeps a typed trailing space in the raw field while parsed args stay split", () => {
  const typed = "-y @mcp/server /tmp ";
  assert.deepEqual(parseMcpArgs(typed), ["-y", "@mcp/server", "/tmp"]);
  assert.equal(typed, "-y @mcp/server /tmp ");
});

test("round-trips space-separated args without inserting spaces between characters", () => {
  const raw = "-y @mcp/server /tmp";
  assert.equal(formatMcpArgs(parseMcpArgs(raw)), raw);
  assert.deepEqual(parseMcpArgs(raw), ["-y", "@mcp/server", "/tmp"]);
});

test("treats newlines as argument separators and drops empty tokens", () => {
  assert.deepEqual(parseMcpArgs("  -y\n@mcp/server\t/tmp  "), ["-y", "@mcp/server", "/tmp"]);
  assert.deepEqual(parseMcpArgs("   "), []);
});

test("does not split a single argument into characters", () => {
  assert.deepEqual(parseMcpArgs("-y"), ["-y"]);
  assert.equal(formatMcpArgs(["-y"]), "-y");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  endpointUrlError,
  isAllowedEndpointUrl,
  settingsEndpointError,
} from "./endpoint-url.ts";

test("allows HTTPS and loopback HTTP endpoints", () => {
  assert.equal(endpointUrlError("https://api.openai.com/v1"), null);
  assert.equal(endpointUrlError("https://example.com/mcp"), null);
  assert.equal(endpointUrlError("http://localhost:8787/v1"), null);
  assert.equal(endpointUrlError("http://LOCALHOST/v1"), null);
  assert.equal(endpointUrlError("http://127.0.0.1:8787/v1"), null);
  assert.equal(endpointUrlError("http://[::1]:8787/mcp"), null);
  assert.equal(isAllowedEndpointUrl("http://127.0.0.1:8787/v1"), true);
});

test("rejects non-loopback HTTP and other schemes", () => {
  assert.ok(endpointUrlError("http://example.com/v1"));
  assert.ok(endpointUrlError("http://192.168.0.10/v1"));
  assert.ok(endpointUrlError("http://127.0.0.2/v1"));
  assert.ok(endpointUrlError("file:///tmp/api"));
  assert.ok(endpointUrlError("api.openai.com/v1"));
  assert.equal(isAllowedEndpointUrl("http://example.com/v1"), false);
});

test("reports the first invalid saved endpoint", () => {
  assert.equal(
    settingsEndpointError({
      baseUrl: "https://api.openai.com/v1",
      mcpServers: [{ name: "local", transport: "http", url: "http://127.0.0.1:3000/mcp" }],
    }),
    null,
  );
  assert.match(
    settingsEndpointError({
      baseUrl: "http://example.com/v1",
      mcpServers: [],
    }) ?? "",
    /^Base URL:/,
  );
  assert.match(
    settingsEndpointError({
      baseUrl: "https://api.openai.com/v1",
      mcpServers: [{ name: "remote", transport: "http", url: "http://mcp.example/mcp" }],
    }) ?? "",
    /MCP「remote」/,
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings } from "./types.ts";
import {
  apiStatusLabel,
  canFetchModels,
  modelSelectOptions,
  modelsUrl,
  normalizeSettings,
  parseModelsPayload,
  resolveTheme,
} from "./settings.ts";

test("enables model fetch only when Base URL and API key are both filled", () => {
  assert.equal(canFetchModels("", "sk-test"), false);
  assert.equal(canFetchModels("https://api.openai.com/v1", ""), false);
  assert.equal(canFetchModels("  ", "sk-test"), false);
  assert.equal(canFetchModels("https://api.openai.com/v1", "  "), false);
  assert.equal(canFetchModels("https://api.openai.com/v1", "sk-test"), true);
  assert.equal(canFetchModels("http://127.0.0.1:8787/v1", "sk-test"), true);
  assert.equal(canFetchModels("http://example.com/v1", "sk-test"), false);
});

test("builds the OpenAI-compatible models URL from Base URL", () => {
  assert.equal(modelsUrl("https://api.openai.com/v1"), "https://api.openai.com/v1/models");
  assert.equal(modelsUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1/models");
  assert.equal(modelsUrl("https://example.com/v1/models"), "https://example.com/v1/models");
  assert.equal(
    modelsUrl("https://example.com/v1/chat/completions"),
    "https://example.com/v1/models",
  );
});

test("parses model ids from OpenAI-compatible payloads", () => {
  assert.deepEqual(
    parseModelsPayload({
      data: [{ id: "gpt-4.1-mini" }, { id: "gpt-4o" }, { id: "gpt-4.1-mini" }],
    }),
    ["gpt-4.1-mini", "gpt-4o"],
  );
  assert.deepEqual(parseModelsPayload({ models: ["zeta", "alpha"] }), ["alpha", "zeta"]);
  assert.deepEqual(parseModelsPayload(["b", "a"]), ["a", "b"]);
  assert.deepEqual(parseModelsPayload({ data: [{ name: "ignored" }] }), []);
});

test("keeps the current model selectable even if it is missing from the fetched list", () => {
  assert.deepEqual(modelSelectOptions(["gpt-4o"], "custom-model"), ["custom-model", "gpt-4o"]);
  assert.deepEqual(modelSelectOptions(["gpt-4o"], "gpt-4o"), ["gpt-4o"]);
});

test("migrates the old darkMode flag and defaults new installs to system theme", () => {
  assert.equal(normalizeSettings({ darkMode: true }).theme, "dark");
  assert.equal(normalizeSettings({ darkMode: false }).theme, "light");
  assert.equal(normalizeSettings({ theme: "system", darkMode: true }).theme, "system");
  assert.equal(normalizeSettings({}).theme, "system");
  assert.deepEqual(normalizeSettings({}).availableModels, []);
  assert.equal(defaultSettings().theme, "system");
  assert.equal(normalizeSettings({ mcpServers: [{ id: "srv" }] }).mcpServers[0]?.env, "");
});

test("loads legacy MCP servers with an empty denied tool list", () => {
  const settings = normalizeSettings({
    mcpServers: [
      {
        id: "s1",
        name: "files",
        enabled: true,
        transport: "stdio",
        command: "mcp-files",
        args: [],
        env: "",
        url: "",
      },
    ],
  });
  assert.deepEqual(settings.mcpServers[0]?.tools, []);
});

test("keeps saved MCP tool allow flags and defaults unknown flags to denied", () => {
  const settings = normalizeSettings({
    mcpServers: [
      {
        id: "s1",
        name: "files",
        enabled: true,
        transport: "stdio",
        command: "mcp-files",
        args: [],
        env: "",
        url: "",
        tools: [
          { name: "read_file", allowed: true },
          { name: "write_file", description: "Write" },
        ],
      },
    ],
  });
  assert.deepEqual(settings.mcpServers[0]?.tools, [
    { name: "read_file", description: "", allowed: true },
    { name: "write_file", description: "Write", allowed: false },
  ]);
});

test("resolves system theme from the OS preference", () => {
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("light", true), "light");
});

test("labels API status from credentials and a successful models fetch", () => {
  assert.equal(apiStatusLabel({ apiKey: "", baseUrl: "https://api.openai.com/v1" }, false), "API 未設定");
  assert.equal(
    apiStatusLabel({ apiKey: "sk", baseUrl: "https://api.openai.com/v1" }, false),
    "API 設定済み",
  );
  assert.equal(
    apiStatusLabel({ apiKey: "sk", baseUrl: "https://api.openai.com/v1" }, true),
    "API 接続済み",
  );
  assert.equal(
    apiStatusLabel({ apiKey: "sk", baseUrl: "http://example.com/v1" }, false),
    "API 未設定",
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings } from "./types.ts";
import {
  canFetchModels,
  isUnsupportedReasoningEffortError,
  modelSelectOptions,
  modelsUrl,
  normalizeSettings,
  parseModelsPayload,
  resolveReasoningEffort,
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
  assert.deepEqual(modelSelectOptions([], "default-model"), ["default-model"]);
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

test("defaults missing reasoning effort to medium and ignores unknown values", () => {
  assert.equal(defaultSettings().defaultReasoningEffort, "medium");
  assert.equal(normalizeSettings({}).defaultReasoningEffort, "medium");
  assert.equal(normalizeSettings({ defaultReasoningEffort: "high" }).defaultReasoningEffort, "high");
  assert.equal(normalizeSettings({ defaultReasoningEffort: "max" }).defaultReasoningEffort, "max");
  assert.equal(normalizeSettings({ defaultReasoningEffort: "turbo" }).defaultReasoningEffort, "medium");
  assert.equal(normalizeSettings({ defaultReasoningEffort: "minimal" }).defaultReasoningEffort, "medium");
});

test("keeps a skill reasoning effort only when it is one of the allowed values", () => {
  const settings = normalizeSettings({
    skills: [
      { id: "a", name: "a", description: "", model: "", content: "a" },
      { id: "b", name: "b", description: "", model: "", reasoningEffort: "xhigh", content: "b" },
      { id: "c", name: "c", description: "", model: "", reasoningEffort: "max", content: "c" },
      { id: "d", name: "d", description: "", model: "", reasoningEffort: "turbo", content: "d" },
    ],
  });
  assert.equal(settings.skills[0]?.reasoningEffort, "");
  assert.equal(settings.skills[1]?.reasoningEffort, "xhigh");
  assert.equal(settings.skills[2]?.reasoningEffort, "max");
  assert.equal(settings.skills[3]?.reasoningEffort, "");
});

test("resolves request effort, then skill effort, then the default", () => {
  const settings = { defaultReasoningEffort: "low" as const };
  assert.equal(resolveReasoningEffort(settings, { reasoningEffort: "high" }, "none"), "none");
  assert.equal(resolveReasoningEffort(settings, { reasoningEffort: "high" }, ""), "high");
  assert.equal(resolveReasoningEffort(settings, { reasoningEffort: "" }, ""), "low");
  assert.equal(resolveReasoningEffort({ defaultReasoningEffort: "medium" }, { reasoningEffort: "nope" }, "max"), "max");
  assert.equal(resolveReasoningEffort({ defaultReasoningEffort: "max" }, { reasoningEffort: "" }, ""), "max");
  assert.equal(resolveReasoningEffort({ defaultReasoningEffort: "medium" }, { reasoningEffort: "nope" }, "turbo"), "medium");
});

test("detects API errors that reject reasoning_effort", () => {
  assert.equal(
    isUnsupportedReasoningEffortError(
      400,
      "Unsupported parameter: 'reasoning_effort' is not supported with this model.",
    ),
    true,
  );
  assert.equal(isUnsupportedReasoningEffortError(400, "model not found"), false);
  assert.equal(isUnsupportedReasoningEffortError(401, "reasoning_effort is not supported"), false);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SESSION_SECRETS_KEY,
  SETTINGS_STORAGE_KEY,
  hasPlaintextSecrets,
  loadBrowserSettings,
  redactSecrets,
  saveBrowserSettings,
  type KeyValueStore,
} from "./secretStorage.ts";
import { defaultSettings, type Settings } from "./types.ts";

function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
    removeItem(key: string) {
      delete data[key];
    },
  };
}

function sampleSettings(): Settings {
  return {
    ...defaultSettings(),
    apiKey: "sk-browser-secret",
    mcpServers: [
      {
        id: "srv-1",
        name: "files",
        enabled: true,
        transport: "stdio",
        command: "npx",
        args: ["server"],
        env: "TOKEN=mcp-secret",
        url: "",
        tools: [],
      },
    ],
  };
}

test("detects plaintext API keys and MCP env values", () => {
  assert.equal(hasPlaintextSecrets({ apiKey: "sk" }), true);
  assert.equal(hasPlaintextSecrets({ apiKey: "", mcpServers: [{ env: "A=1" }] }), true);
  assert.equal(hasPlaintextSecrets({ apiKey: "", mcpServers: [{ env: "" }] }), false);
  assert.equal(hasPlaintextSecrets(null), false);
});

test("redacts secrets without dropping non-secret MCP fields", () => {
  const redacted = redactSecrets(sampleSettings());
  assert.equal(redacted.apiKey, "");
  assert.equal(redacted.mcpServers[0]?.env, "");
  assert.equal(redacted.mcpServers[0]?.command, "npx");
  assert.equal(redacted.baseUrl, "https://api.openai.com/v1");
});

test("migrates plaintext localStorage secrets into session storage", () => {
  const local = memoryStore({
    [SETTINGS_STORAGE_KEY]: JSON.stringify(sampleSettings()),
  });
  const session = memoryStore();

  const loaded = loadBrowserSettings(local, session);
  assert.equal(loaded.apiKey, "sk-browser-secret");
  assert.equal(loaded.mcpServers[0]?.env, "TOKEN=mcp-secret");

  const persisted = local.data[SETTINGS_STORAGE_KEY] ?? "";
  assert.equal(persisted.includes("sk-browser-secret"), false);
  assert.equal(persisted.includes("mcp-secret"), false);
  assert.equal(persisted.includes("TOKEN="), false);
  assert.equal(JSON.parse(persisted).mcpServers[0].command, "npx");

  const sessionRaw = session.data[SESSION_SECRETS_KEY] ?? "";
  assert.equal(sessionRaw.includes("sk-browser-secret"), true);
  assert.equal(sessionRaw.includes("TOKEN=mcp-secret"), true);
});

test("save keeps secrets out of localStorage and restores them in the same session", () => {
  const local = memoryStore();
  const session = memoryStore();
  saveBrowserSettings(local, session, sampleSettings());

  const persisted = local.data[SETTINGS_STORAGE_KEY] ?? "";
  assert.equal(persisted.includes("sk-browser-secret"), false);
  assert.equal(persisted.includes("mcp-secret"), false);

  const loaded = loadBrowserSettings(local, session);
  assert.equal(loaded.apiKey, "sk-browser-secret");
  assert.equal(loaded.mcpServers[0]?.env, "TOKEN=mcp-secret");
});

test("a new browser session does not recover secrets from localStorage", () => {
  const local = memoryStore();
  const session = memoryStore();
  saveBrowserSettings(local, session, sampleSettings());

  const loaded = loadBrowserSettings(local, memoryStore());
  assert.equal(loaded.apiKey, "");
  assert.equal(loaded.mcpServers[0]?.env, "");
  assert.equal(loaded.mcpServers[0]?.id, "srv-1");
});

import { normalizeSettings } from "./settings.ts";
import { defaultSettings, type McpServer, type Settings } from "./types.ts";

export const SETTINGS_STORAGE_KEY = "quick-shot-settings";
export const SESSION_SECRETS_KEY = "quick-shot-session-secrets";

export type KeyValueStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
};

export type SessionSecrets = {
  apiKey: string;
  mcpEnv: Record<string, string>;
};

export function extractSecrets(settings: Settings): SessionSecrets {
  const mcpEnv: Record<string, string> = {};
  for (const server of settings.mcpServers) {
    if (server.env.trim()) mcpEnv[server.id] = server.env;
  }
  return {
    apiKey: settings.apiKey,
    mcpEnv,
  };
}

export function redactSecrets(settings: Settings): Settings {
  return {
    ...settings,
    apiKey: "",
    mcpServers: settings.mcpServers.map((server) => ({ ...server, env: "" })),
  };
}

export function applySecrets(settings: Settings, secrets: SessionSecrets | null): Settings {
  if (!secrets) return settings;
  return {
    ...settings,
    apiKey: secrets.apiKey || settings.apiKey,
    mcpServers: settings.mcpServers.map((server) => ({
      ...server,
      env: secrets.mcpEnv[server.id] ?? server.env,
    })),
  };
}

export function hasPlaintextSecrets(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const input = raw as { apiKey?: unknown; mcpServers?: unknown };
  if (typeof input.apiKey === "string" && input.apiKey.trim()) return true;
  if (!Array.isArray(input.mcpServers)) return false;
  return input.mcpServers.some((server) => {
    if (!server || typeof server !== "object") return false;
    const env = (server as McpServer).env;
    return typeof env === "string" && env.trim().length > 0;
  });
}

function readJson(store: KeyValueStore, key: string): unknown {
  const raw = store.getItem(key);
  if (!raw) return null;
  return JSON.parse(raw) as unknown;
}

function readSessionSecrets(store: KeyValueStore): SessionSecrets | null {
  const raw = readJson(store, SESSION_SECRETS_KEY);
  if (!raw || typeof raw !== "object") return null;
  const input = raw as { apiKey?: unknown; mcpEnv?: unknown };
  const mcpEnv: Record<string, string> = {};
  if (input.mcpEnv && typeof input.mcpEnv === "object") {
    for (const [id, value] of Object.entries(input.mcpEnv as Record<string, unknown>)) {
      if (typeof value === "string") mcpEnv[id] = value;
    }
  }
  return {
    apiKey: typeof input.apiKey === "string" ? input.apiKey : "",
    mcpEnv,
  };
}

export function loadBrowserSettings(local: KeyValueStore, session: KeyValueStore): Settings {
  const stored = readJson(local, SETTINGS_STORAGE_KEY);
  if (!stored) {
    return applySecrets(defaultSettings(), readSessionSecrets(session));
  }

  let settings = normalizeSettings(stored);
  if (hasPlaintextSecrets(stored)) {
    session.setItem(SESSION_SECRETS_KEY, JSON.stringify(extractSecrets(settings)));
    local.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(redactSecrets(settings)));
  }

  settings = applySecrets(
    normalizeSettings(readJson(local, SETTINGS_STORAGE_KEY) ?? stored),
    readSessionSecrets(session),
  );
  return normalizeSettings(settings);
}

export function saveBrowserSettings(local: KeyValueStore, session: KeyValueStore, settings: Settings): void {
  const normalized = normalizeSettings(settings);
  session.setItem(SESSION_SECRETS_KEY, JSON.stringify(extractSecrets(normalized)));
  local.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(redactSecrets(normalized)));
}

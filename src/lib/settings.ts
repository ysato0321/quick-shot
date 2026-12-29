import { isAllowedEndpointUrl } from "./endpoint-url.ts";
import { normalizeToolPermissions } from "./mcp-tools.ts";
import {
  DEFAULT_REASONING_EFFORT,
  defaultSettings,
  REASONING_EFFORTS,
  type McpServer,
  type ReasoningEffort,
  type Settings,
  type Skill,
  type ThemePreference,
} from "./types.ts";

const THEMES: ThemePreference[] = ["light", "dark", "system"];

export function isThemePreference(value: unknown): value is ThemePreference {
  return typeof value === "string" && THEMES.includes(value as ThemePreference);
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && REASONING_EFFORTS.includes(value as ReasoningEffort);
}

/** スキル指定、なければ既定。どちらも不正なら medium。 */
export function resolveReasoningEffort(
  settings: Pick<Settings, "defaultReasoningEffort">,
  skill: Pick<Skill, "reasoningEffort"> | undefined,
  requested = "",
): ReasoningEffort {
  if (isReasoningEffort(requested)) return requested;
  if (skill && isReasoningEffort(skill.reasoningEffort)) return skill.reasoningEffort;
  if (isReasoningEffort(settings.defaultReasoningEffort)) return settings.defaultReasoningEffort;
  return DEFAULT_REASONING_EFFORT;
}

/** Chat Completions が reasoning_effort を受け付けないときの応答か。 */
export function isUnsupportedReasoningEffortError(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const text = body.toLowerCase();
  if (!text.includes("reasoning_effort") && !text.includes("reasoning.effort")) return false;
  return (
    text.includes("unsupported") ||
    text.includes("unknown") ||
    text.includes("unrecognized") ||
    text.includes("not supported") ||
    text.includes("unexpected") ||
    text.includes("extra inputs")
  );
}

export function resolveTheme(theme: ThemePreference, prefersDark: boolean): "light" | "dark" {
  if (theme === "system") return prefersDark ? "dark" : "light";
  return theme;
}

export function normalizeSettings(raw: unknown): Settings {
  const defaults = defaultSettings();
  if (!raw || typeof raw !== "object") return defaults;
  const input = raw as Record<string, unknown>;
  const merged: Settings = {
    ...defaults,
    ...(input as Partial<Settings>),
    skills: Array.isArray(input.skills)
      ? input.skills.map(normalizeSkill).filter((skill): skill is Skill => skill !== null)
      : defaults.skills,
    mcpServers: Array.isArray(input.mcpServers)
      ? input.mcpServers
          .map(normalizeMcpServer)
          .filter((server): server is McpServer => server !== null)
      : defaults.mcpServers,
    availableModels: Array.isArray(input.availableModels)
      ? input.availableModels.filter((item): item is string => typeof item === "string")
      : defaults.availableModels,
  };

  if (isThemePreference(input.theme)) {
    merged.theme = input.theme;
  } else if (typeof input.darkMode === "boolean") {
    merged.theme = input.darkMode ? "dark" : "light";
  } else {
    merged.theme = defaults.theme;
  }

  merged.fontSize = Math.min(22, Math.max(12, Number(merged.fontSize) || defaults.fontSize));
  merged.sendKey = merged.sendKey === "mod-enter" ? "mod-enter" : "enter";
  merged.defaultReasoningEffort = isReasoningEffort(input.defaultReasoningEffort)
    ? input.defaultReasoningEffort
    : defaults.defaultReasoningEffort;
  return merged;
}

function normalizeSkill(raw: unknown): Skill | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  return {
    id: typeof input.id === "string" ? input.id : "",
    name: typeof input.name === "string" ? input.name : "",
    description: typeof input.description === "string" ? input.description : "",
    model: typeof input.model === "string" ? input.model : "",
    reasoningEffort: isReasoningEffort(input.reasoningEffort) ? input.reasoningEffort : "",
    content: typeof input.content === "string" ? input.content : "",
  };
}

function normalizeMcpServer(raw: unknown): McpServer | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Record<string, unknown>;
  const transport = input.transport === "http" ? "http" : "stdio";
  return {
    id: typeof input.id === "string" ? input.id : "",
    name: typeof input.name === "string" ? input.name : "",
    enabled: input.enabled !== false,
    transport,
    command: typeof input.command === "string" ? input.command : "",
    args: Array.isArray(input.args)
      ? input.args.filter((item): item is string => typeof item === "string")
      : [],
    env: typeof input.env === "string" ? input.env : "",
    url: typeof input.url === "string" ? input.url : "",
    tools: normalizeToolPermissions(input.tools),
  };
}

export function canFetchModels(baseUrl: string, apiKey: string): boolean {
  return isAllowedEndpointUrl(baseUrl) && apiKey.trim().length > 0;
}

export function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) return trimmed;
  if (trimmed.endsWith("/chat/completions")) {
    return `${trimmed.slice(0, -"/chat/completions".length)}/models`;
  }
  return `${trimmed}/models`;
}

export function parseModelsPayload(payload: unknown): string[] {
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string") {
      const id = value.trim();
      if (id) ids.push(id);
      return;
    }
    if (value && typeof value === "object" && "id" in value) {
      const id = (value as { id: unknown }).id;
      if (typeof id === "string" && id.trim()) ids.push(id.trim());
    }
  };

  if (Array.isArray(payload)) {
    payload.forEach(push);
  } else if (payload && typeof payload === "object") {
    const record = payload as { data?: unknown; models?: unknown };
    if (Array.isArray(record.data)) record.data.forEach(push);
    else if (Array.isArray(record.models)) record.models.forEach(push);
  }

  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

export function modelSelectOptions(available: string[], current: string): string[] {
  const ids = new Set(available.map((item) => item.trim()).filter(Boolean));
  if (current.trim()) ids.add(current.trim());
  return [...ids].sort((a, b) => a.localeCompare(b));
}

import { invoke } from "@tauri-apps/api/core";
import { validateAttachments } from "./attachmentLimits";
import { endpointUrlError } from "./endpoint-url";
import { buildMessages } from "./shot-messages";
import { loadBrowserSettings, saveBrowserSettings } from "./secretStorage";
import { modelsUrl, normalizeSettings, parseModelsPayload } from "./settings";
import {
  type McpServer,
  type McpToolPermission,
  type Settings,
  type ShotRequest,
  type ShotResult,
} from "./types";

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function loadSettings(): Promise<Settings> {
  if (isTauri()) {
    return normalizeSettings(await invoke<Settings>("load_settings"));
  }
  return loadBrowserSettings(localStorage, sessionStorage);
}

export async function saveSettings(settings: Settings): Promise<void> {
  if (isTauri()) {
    await invoke("save_settings", { settings });
    return;
  }
  saveBrowserSettings(localStorage, sessionStorage, settings);
}

export async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  if (isTauri()) {
    return invoke<string[]>("list_models", { baseUrl, apiKey });
  }
  return listModelsInBrowser(baseUrl, apiKey);
}

export async function mcpOAuthStatus(serverId: string): Promise<boolean> {
  if (isTauri()) {
    return invoke<boolean>("mcp_oauth_status", { serverId });
  }
  return false;
}

export async function mcpOAuthLogin(serverId: string, resource: string): Promise<void> {
  if (isTauri()) {
    await invoke("mcp_oauth_login", { serverId, resource });
    return;
  }
  throw new Error("OAuth ログインはデスクトップ版で利用できます。");
}

export async function mcpOAuthLogout(serverId: string): Promise<void> {
  if (isTauri()) {
    await invoke("mcp_oauth_logout", { serverId });
    return;
  }
  throw new Error("OAuth ログアウトはデスクトップ版で利用できます。");
}

export async function listMcpTools(server: McpServer): Promise<McpToolPermission[]> {
  if (isTauri()) {
    return invoke<McpToolPermission[]>("list_mcp_tools", { server });
  }
  throw new Error("MCP のツール一覧はデスクトップ版で取得できます。");
}

export async function runShot(request: ShotRequest, settings: Settings): Promise<ShotResult> {
  if (isTauri()) {
    return invoke<ShotResult>("run_shot", { request });
  }
  return runShotInBrowser(request, settings);
}

function assertBrowserEndpoint(url: string): void {
  const error = endpointUrlError(url);
  if (error) throw new Error(error);
}

async function listModelsInBrowser(baseUrl: string, apiKey: string): Promise<string[]> {
  if (!baseUrl.trim()) throw new Error("Base URL が空です");
  assertBrowserEndpoint(baseUrl);
  if (!apiKey.trim()) throw new Error("API キーが空です");
  const headers: Record<string, string> = {};
  headers.Authorization = `Bearer ${apiKey.trim()}`;
  const modelsEndpoint = modelsUrl(baseUrl);
  assertBrowserEndpoint(modelsEndpoint);
  const response = await fetch(modelsEndpoint, { headers });
  if (response.url) assertBrowserEndpoint(response.url);
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`モデル一覧を取得できません (${response.status})\n${body}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("モデル一覧の JSON が不正です");
  }
  const models = parseModelsPayload(payload);
  if (models.length === 0) throw new Error("モデル一覧が空です");
  return models;
}

async function runShotInBrowser(request: ShotRequest, settings: Settings): Promise<ShotResult> {
  const attachmentError = validateAttachments(request.attachments);
  if (attachmentError) throw new Error(attachmentError);
  const skill = settings.skills.find((item) => item.id === request.skillId);
  if (!skill) throw new Error("スキルが見つかりません");
  const model = request.model.trim() || skill.model.trim() || settings.defaultModel.trim();
  if (!settings.baseUrl.trim()) throw new Error("Base URL が空です");
  assertBrowserEndpoint(settings.baseUrl);
  if (!model) throw new Error("モデルが指定されていません");

  const messages = buildMessages(skill.content, request);

  const base = settings.baseUrl.trim().replace(/\/$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  assertBrowserEndpoint(url);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey.trim()) headers.Authorization = `Bearer ${settings.apiKey.trim()}`;

  // Cloudflare 経由の API では応答完了まで100秒で切れることがある。
  // stream: true を付けるとデータが流れ続けるため、タイムアウトを回避できる。
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages,
      stream: true,
    }),
  });
  if (response.url) assertBrowserEndpoint(response.url);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`API エラー ${response.status}\n${body}`);
  }
  if (!response.body) throw new Error("ストリーミング応答がありません");
  const message = await readStreamMessage(response.body);
  const content = message.content;
  return {
    content: typeof content === "string" ? content : JSON.stringify(content ?? ""),
    model,
    toolRounds: 0,
    toolTrace: settings.mcpServers.some((server) => server.enabled)
      ? ["ブラウザプレビューでは MCP は実行されません。デスクトップ版で動作します。"]
      : [],
  };
}

type StreamChunk = {
  choices?: Array<{
    delta?: {
      role?: string;
      content?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
};

type AssembledMessage = {
  role: string;
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
};

/** SSE の応答を1行ずつ読んで、完成メッセージを組み立てる。デスクトップ版の Rust 側と揃える。 */
async function readStreamMessage(body: ReadableStream<Uint8Array>): Promise<AssembledMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const chunks: StreamChunk[] = [];

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      chunks.push(JSON.parse(data) as StreamChunk);
    }
  }

  if (chunks.length === 0) throw new Error("ストリーミング応答が空でした");
  return assembleStreamMessage(chunks);
}

function assembleStreamMessage(chunks: StreamChunk[]): AssembledMessage {
  let role = "assistant";
  let content = "";
  const toolCalls: AssembledMessage["toolCalls"] = [];

  for (const chunk of chunks) {
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta;
    if (delta?.role) role = delta.role;
    if (delta?.content) content += delta.content;
    for (const call of delta?.tool_calls ?? []) {
      const index = call.index ?? 0;
      while (toolCalls.length <= index) {
        toolCalls.push({ id: "", name: "", arguments: "" });
      }
      const slot = toolCalls[index];
      if (call.id) slot.id = call.id;
      if (call.function?.name) slot.name = call.function.name;
      if (call.function?.arguments) slot.arguments += call.function.arguments;
    }
  }

  return { role, content, toolCalls };
}

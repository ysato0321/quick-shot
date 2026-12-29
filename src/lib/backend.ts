import { Channel, invoke } from "@tauri-apps/api/core";
import { validateAttachments } from "./attachmentLimits";
import { endpointUrlError } from "./endpoint-url";
import { buildMessages } from "./shot-messages";
import { readStreamMessage } from "./stream-response";
import { loadBrowserSettings, saveBrowserSettings } from "./secretStorage";
import {
  isUnsupportedReasoningEffortError,
  modelsUrl,
  normalizeSettings,
  parseModelsPayload,
  resolveReasoningEffort,
} from "./settings";
import {
  type McpServer,
  type McpToolPermission,
  type Settings,
  type ShotEvent,
  type ShotRequest,
  type ShotResult,
  SHOT_CANCELLED,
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

const browserShots = new Map<string, AbortController>();

export async function cancelShot(shotId: string): Promise<void> {
  if (!shotId) return;
  if (isTauri()) {
    await invoke("cancel_shot", { shotId });
    return;
  }
  browserShots.get(shotId)?.abort();
}

export async function runShot(
  request: ShotRequest,
  settings: Settings,
  onEvent?: (event: ShotEvent) => void,
): Promise<ShotResult> {
  if (isTauri()) {
    // 思考中の出力は最終応答と別に、実行中だけ Channel で受け取る
    const on_event = new Channel<ShotEvent>();
    if (onEvent) on_event.onmessage = (event) => onEvent(event);
    return invoke<ShotResult>("run_shot", { request, onEvent: on_event });
  }
  return runShotInBrowser(request, settings, onEvent);
}

function assertBrowserEndpoint(url: string): void {
  const error = endpointUrlError(url);
  if (error) throw new Error(error);
}

async function postChat(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  });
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

async function runShotInBrowser(
  request: ShotRequest,
  settings: Settings,
  onEvent?: (event: ShotEvent) => void,
): Promise<ShotResult> {
  const attachmentError = validateAttachments(request.attachments);
  if (attachmentError) throw new Error(attachmentError);
  const skill = settings.skills.find((item) => item.id === request.skillId);
  if (!skill) throw new Error("スキルが見つかりません");
  const model = request.model.trim() || skill.model.trim() || settings.defaultModel.trim();
  if (!settings.baseUrl.trim()) throw new Error("Base URL が空です");
  assertBrowserEndpoint(settings.baseUrl);
  if (!model) throw new Error("モデルが指定されていません");
  const reasoningEffort = resolveReasoningEffort(settings, skill, request.reasoningEffort);

  const messages = buildMessages(skill.content, request);

  const base = settings.baseUrl.trim().replace(/\/$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  assertBrowserEndpoint(url);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey.trim()) headers.Authorization = `Bearer ${settings.apiKey.trim()}`;

  // Cloudflare 経由の API では応答完了まで100秒で切れることがある。
  // stream: true を付けるとデータが流れ続けるため、タイムアウトを回避できる。
  const controller = new AbortController();
  if (request.shotId) browserShots.set(request.shotId, controller);
  const payload = {
    model,
    messages,
    stream: true,
    reasoning_effort: reasoningEffort,
  };
  let response: Response;
  try {
    response = await postChat(url, headers, payload, controller.signal);
    if (!response.ok) {
      const body = await response.text();
      if (isUnsupportedReasoningEffortError(response.status, body)) {
        const withoutEffort = {
          model: payload.model,
          messages: payload.messages,
          stream: payload.stream,
        };
        response = await postChat(url, headers, withoutEffort, controller.signal);
      } else {
        if (request.shotId) browserShots.delete(request.shotId);
        throw new Error(`API エラー ${response.status}\n${body}`);
      }
    }
  } catch (err) {
    if (request.shotId) browserShots.delete(request.shotId);
    if (controller.signal.aborted) throw new Error(SHOT_CANCELLED);
    throw err;
  }
  if (response.url) assertBrowserEndpoint(response.url);
  if (!response.ok) {
    if (request.shotId) browserShots.delete(request.shotId);
    const body = await response.text();
    throw new Error(`API エラー ${response.status}\n${body}`);
  }
  if (!response.body) {
    if (request.shotId) browserShots.delete(request.shotId);
    throw new Error("ストリーミング応答がありません");
  }
  let message;
  try {
    message = await readStreamMessage(response.body, onEvent);
  } catch (err) {
    if (controller.signal.aborted) throw new Error(SHOT_CANCELLED);
    throw err;
  } finally {
    if (request.shotId) browserShots.delete(request.shotId);
  }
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

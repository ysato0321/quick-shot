import { invoke } from "@tauri-apps/api/core";
import { validateAttachments } from "./attachmentLimits";
import { endpointUrlError } from "./endpoint-url";
import { skillSystemPrompt } from "./skill";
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
  const model = skill.model.trim() || settings.defaultModel.trim();
  if (!settings.baseUrl.trim()) throw new Error("Base URL が空です");
  assertBrowserEndpoint(settings.baseUrl);
  if (!model) throw new Error("モデルが指定されていません");

  let text = request.prompt;
  const images: Array<{ type: string; image_url: { url: string } }> = [];
  for (const file of request.attachments) {
    if (file.text) {
      text += `\n\n--- 添付テキスト: ${file.name} ---\n${file.text}`;
    } else if (file.imageBase64) {
      images.push({
        type: "image_url",
        image_url: { url: `data:${file.mime || "image/png"};base64,${file.imageBase64}` },
      });
    }
  }

  const userContent =
    images.length === 0 ? text : [{ type: "text", text }, ...images];

  const base = settings.baseUrl.trim().replace(/\/$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  assertBrowserEndpoint(url);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey.trim()) headers.Authorization = `Bearer ${settings.apiKey.trim()}`;

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: skillSystemPrompt(skill.content) },
        { role: "user", content: userContent },
      ],
    }),
  });
  if (response.url) assertBrowserEndpoint(response.url);
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`API エラー ${response.status}\n${body}`);
  }
  const json = JSON.parse(body) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = json.choices?.[0]?.message?.content;
  return {
    content: typeof content === "string" ? content : JSON.stringify(content ?? ""),
    model,
    toolRounds: 0,
    toolTrace: settings.mcpServers.some((server) => server.enabled)
      ? ["ブラウザプレビューでは MCP は実行されません。デスクトップ版で動作します。"]
      : [],
  };
}

import { invoke } from "@tauri-apps/api/core";
import { skillSystemPrompt } from "./skill";
import { defaultSettings, type Settings, type ShotRequest, type ShotResult } from "./types";

const STORAGE_KEY = "quick-shot-settings";

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function loadSettings(): Promise<Settings> {
  if (isTauri()) {
    return invoke<Settings>("load_settings");
  }
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return defaultSettings();
  return { ...defaultSettings(), ...JSON.parse(raw) } as Settings;
}

export async function saveSettings(settings: Settings): Promise<void> {
  if (isTauri()) {
    await invoke("save_settings", { settings });
    return;
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

export async function runShot(request: ShotRequest, settings: Settings): Promise<ShotResult> {
  if (isTauri()) {
    return invoke<ShotResult>("run_shot", { request });
  }
  return runShotInBrowser(request, settings);
}

async function runShotInBrowser(request: ShotRequest, settings: Settings): Promise<ShotResult> {
  const skill = settings.skills.find((item) => item.id === request.skillId);
  if (!skill) throw new Error("スキルが見つかりません");
  const model = skill.model.trim() || settings.defaultModel.trim();
  if (!settings.baseUrl.trim()) throw new Error("Base URL が空です");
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

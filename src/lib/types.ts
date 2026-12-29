export type SendKey = "enter" | "mod-enter";
export type McpTransport = "stdio" | "http";
export type ThemePreference = "light" | "dark" | "system";

export type Skill = {
  id: string;
  name: string;
  description: string;
  model: string;
  content: string;
};

export type McpToolPermission = {
  name: string;
  description: string;
  allowed: boolean;
};

export type McpServer = {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command: string;
  args: string[];
  env: string;
  url: string;
  tools: McpToolPermission[];
};

export type Settings = {
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  sendKey: SendKey;
  theme: ThemePreference;
  fontSize: number;
  skills: Skill[];
  mcpServers: McpServer[];
  availableModels: string[];
};

export type AttachmentPayload = {
  name: string;
  mime: string;
  size: number;
  text?: string;
  imageBase64?: string;
};

export type ShotRequest = {
  skillId: string;
  prompt: string;
  attachments: AttachmentPayload[];
  model: string;
};

export type ShotResult = {
  content: string;
  model: string;
  toolRounds: number;
  toolTrace: string[];
};

/** 思考中にモデルが返した途中の応答。最終応答には含めない。 */
export type ShotEvent = {
  type: "reasoning";
  text: string;
};

export type CardStatus = "running" | "done" | "error";

export type ResultCard = {
  id: string;
  skillName: string;
  prompt: string;
  status: CardStatus;
  content: string;
  /** 待ち時間に表示する思考中の出力。完了後は表示もコピーもしない。 */
  thinking: string;
  error: string;
  model: string;
  toolRounds: number;
  toolTrace: string[];
  request: ShotRequest;
  createdAt: string;
};

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const FONT_SIZES = [12, 13, 14, 15, 16, 18, 20, 22] as const;

export function defaultSettings(): Settings {
  return {
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    sendKey: "enter",
    theme: "system",
    fontSize: 15,
    skills: [],
    mcpServers: [],
    availableModels: [],
  };
}

export function newId(): string {
  return crypto.randomUUID();
}

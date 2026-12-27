export type SendKey = "enter" | "mod-enter";
export type McpTransport = "stdio" | "http";

export type Skill = {
  id: string;
  name: string;
  description: string;
  model: string;
  content: string;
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
};

export type Settings = {
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
  sendKey: SendKey;
  darkMode: boolean;
  fontSize: number;
  skills: Skill[];
  mcpServers: McpServer[];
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
};

export type ShotResult = {
  content: string;
  model: string;
  toolRounds: number;
  toolTrace: string[];
};

export type CardStatus = "running" | "done" | "error";

export type ResultCard = {
  id: string;
  skillName: string;
  prompt: string;
  status: CardStatus;
  content: string;
  error: string;
  model: string;
  toolRounds: number;
  toolTrace: string[];
  request: ShotRequest;
};

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export function defaultSettings(): Settings {
  return {
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    sendKey: "enter",
    darkMode: false,
    fontSize: 15,
    skills: [],
    mcpServers: [],
  };
}

export function newId(): string {
  return crypto.randomUUID();
}

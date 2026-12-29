export type SendKey = "enter" | "mod-enter";
export type McpTransport = "stdio" | "http";
export type ThemePreference = "light" | "dark" | "system";
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_EFFORTS: ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];
/** 保存が無いときの既定。OpenAI Chat Completions のスキーマ既定に合わせる。 */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "medium";

export type Skill = {
  id: string;
  name: string;
  description: string;
  model: string;
  /** 空なら既定の思考 effort を使う。none / low / medium / high / xhigh / max。 */
  reasoningEffort: string;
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
  defaultReasoningEffort: ReasoningEffort;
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
  /** 送信時点で決めた思考 effort。空なら設定から決める。 */
  reasoningEffort: string;
  /** 実行中ショットをキャンセルするための ID。送信のたびに新しくする。 */
  shotId: string;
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
  /** いま走っている実行の ID。再試行のたびに作り直す。 */
  shotId: string;
};

/** キャンセルしたショットの文言。Rust の SHOT_CANCELLED と同じ。 */
export const SHOT_CANCELLED = "ショットをキャンセルしました";

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const FONT_SIZES = [12, 13, 14, 15, 16, 18, 20, 22] as const;

export function defaultSettings(): Settings {
  return {
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    defaultReasoningEffort: DEFAULT_REASONING_EFFORT,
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

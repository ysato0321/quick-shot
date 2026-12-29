import type { ShotEvent } from "./types.ts";

export type ResponsePart = {
  role?: string;
  content?: unknown;
  reasoning_content?: unknown;
  reasoning?: unknown;
  thinking?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

export type StreamChunk = ResponsePart & {
  choices?: Array<{
    delta?: ResponsePart;
    message?: ResponsePart;
    finish_reason?: string | null;
  }>;
  finish_reason?: string | null;
  error?: unknown;
};

export type AssembledMessage = {
  role: string;
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
};

/** SSE の行から JSON ペイロードを取り出す。data: の無い生 JSON の行にも対応する。 */
export function streamDataLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(":") || trimmed === "[DONE]") return null;
  if (trimmed.startsWith("data:")) {
    const data = trimmed.slice(5).trim();
    return data && data !== "[DONE]" ? data : null;
  }
  return trimmed.startsWith("{") || trimmed.startsWith("[") ? trimmed : null;
}

/** 思考中に返された途中の応答（reasoning_content / reasoning / thinking）を取り出す。 */
function reasoningText(part: unknown): string {
  if (!part || typeof part !== "object") return "";
  const fields = part as Record<string, unknown>;
  for (const key of ["reasoning_content", "reasoning", "thinking"]) {
    const value = fields[key];
    if (typeof value === "string" && value) return value;
    if (Array.isArray(value)) {
      const joined = value
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
            return (item as { text: string }).text;
          }
          return "";
        })
        .join("");
      if (joined) return joined;
    }
  }
  return "";
}

function emitReasoning(chunk: StreamChunk, onEvent?: (event: ShotEvent) => void): void {
  if (!onEvent) return;
  const choice = chunk.choices ? chunk.choices[0] : chunk;
  if (!choice) return;
  const part =
    "delta" in choice ? choice.delta : "message" in choice ? choice.message : "content" in choice ? choice : undefined;
  const text = reasoningText(part);
  if (text) onEvent({ type: "reasoning", text });
}

/** 応答を1行ずつ読んで、完成メッセージを組み立てる。デスクトップ版の Rust 側と揃える。 */
export async function readStreamMessage(
  body: ReadableStream<Uint8Array>,
  onEvent?: (event: ShotEvent) => void,
): Promise<AssembledMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const chunks: StreamChunk[] = [];
  let sawErrorFrame = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      const data = streamDataLine(line);
      if (!data) continue;
      const chunk = JSON.parse(data) as StreamChunk;
      if (chunk.error != null) {
        sawErrorFrame = true;
        continue;
      }
      chunks.push(chunk);
      emitReasoning(chunk, onEvent);
    }
  }
  const remainder = streamDataLine(buffer);
  if (remainder) {
    const chunk = JSON.parse(remainder) as StreamChunk;
    if (chunk.error == null) {
      chunks.push(chunk);
      emitReasoning(chunk, onEvent);
    }
  }

  if (chunks.length === 0) {
    throw new Error(sawErrorFrame ? "API のストリームでエラーが返りました" : "ストリーミング応答が空でした");
  }
  return assembleStreamMessage(chunks);
}

export function assembleStreamMessage(chunks: StreamChunk[]): AssembledMessage {
  let role = "assistant";
  let content = "";
  const toolCalls: AssembledMessage["toolCalls"] = [];

  for (const chunk of chunks) {
    const choice = chunk.choices ? chunk.choices[0] : chunk;
    if (!choice) continue;
    const part: ResponsePart | undefined =
      "delta" in choice
        ? choice.delta
        : "message" in choice
          ? choice.message
          : "content" in choice
            ? choice
            : undefined;
    if (part?.role) role = part.role;
    if (typeof part?.content === "string") content += part.content;
    else if (part?.content != null && !content) content = JSON.stringify(part.content);
    for (const call of part?.tool_calls ?? []) {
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

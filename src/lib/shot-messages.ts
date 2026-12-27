import { skillSystemPrompt } from "./skill.ts";
import type { ShotRequest } from "./types.ts";

export type ChatMessage = {
  role: "system" | "user";
  content: string | Array<{ type: string; text: string } | { type: string; image_url: { url: string } }>;
};

type ShotInput = Pick<ShotRequest, "prompt" | "attachments">;

export const EMPTY_SHOT_ERROR = "スキルの本文が空です。送信する内容を入力するか、スキルに本文を書いてください";

/** 入力も添付も無いときは、スキルの本文だけを送る。 */
export function isSkillOnly(request: ShotInput): boolean {
  return !request.prompt.trim() && request.attachments.length === 0;
}

export function shotInputError(skillContent: string, request: ShotInput): string {
  return isSkillOnly(request) && !skillSystemPrompt(skillContent) ? EMPTY_SHOT_ERROR : "";
}

export function buildMessages(skillContent: string, request: ShotInput): ChatMessage[] {
  const skillText = skillSystemPrompt(skillContent);
  if (isSkillOnly(request)) {
    if (!skillText) throw new Error(EMPTY_SHOT_ERROR);
    return [{ role: "user", content: skillText }];
  }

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

  const userContent = images.length === 0 ? text : [{ type: "text", text }, ...images];
  return [
    { role: "system", content: skillText },
    { role: "user", content: userContent },
  ];
}

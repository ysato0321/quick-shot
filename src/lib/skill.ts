export type ParsedSkill = {
  name: string;
  description: string;
  model: string;
  reasoningEffort: string;
  content: string;
};

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSkillMarkdown(raw: string): ParsedSkill {
  const content = raw.replace(/^\uFEFF/, "").trim();
  let name = "";
  let description = "";
  let model = "";
  let reasoningEffort = "";

  if (content.startsWith("---")) {
    const end = content.indexOf("\n---", 3);
    if (end !== -1) {
      const front = content.slice(3, end).trim();
      for (const line of front.split("\n")) {
        const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!match) continue;
        const key = match[1].toLowerCase();
        const value = unquote(match[2]);
        if (key === "name") name = value;
        if (key === "description") description = value;
        if (key === "model") model = value;
        if (key === "reasoning_effort" || key === "reasoning-effort") reasoningEffort = value;
      }
    }
  }

  if (!name) {
    const heading = content.match(/^#\s+(.+)$/m);
    name = heading?.[1]?.trim() || "無題のスキル";
  }

  return { name, description, model, reasoningEffort, content };
}

export function skillSystemPrompt(raw: string): string {
  const content = raw.replace(/^\uFEFF/, "").trim();
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content;
  return content.slice(end + 4).trim();
}

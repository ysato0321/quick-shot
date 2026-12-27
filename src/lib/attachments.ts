import { validateAttachments } from "./attachmentLimits.ts";
import { MAX_FILE_BYTES, MAX_FILES, type AttachmentPayload } from "./types.ts";

const TEXT_EXT = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "csv",
  "xml",
  "yml",
  "yaml",
  "toml",
  "js",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "html",
  "css",
  "svg",
  "log",
]);

function extension(name: string): string {
  const parts = name.toLowerCase().split(".");
  return parts.length > 1 ? parts[parts.length - 1] : "";
}

function isImage(file: File): boolean {
  return file.type.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp"].includes(extension(file.name));
}

function looksLikeText(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  if (file.type === "application/json" || file.type === "application/xml") return true;
  return TEXT_EXT.has(extension(file.name));
}

function readAsText(file: File): Promise<string> {
  return file.text();
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`「${file.name}」を読めません`));
    reader.readAsDataURL(file);
  });
}

export async function filesToAttachments(
  incoming: File[],
  existing: AttachmentPayload[],
): Promise<{ attachments: AttachmentPayload[]; error?: string }> {
  if (existing.length + incoming.length > MAX_FILES) {
    return { attachments: [], error: "添付は最大10ファイルです" };
  }

  const additions: AttachmentPayload[] = [];
  for (const file of incoming) {
    if (file.size > MAX_FILE_BYTES) {
      return { attachments: [], error: `「${file.name}」は 10MB を超えています` };
    }
    if (isImage(file)) {
      additions.push({
        name: file.name,
        mime: file.type || "image/png",
        size: file.size,
        imageBase64: await readAsBase64(file),
      });
      continue;
    }
    if (looksLikeText(file)) {
      additions.push({
        name: file.name,
        mime: file.type || "text/plain",
        size: file.size,
        text: await readAsText(file),
      });
      continue;
    }
    try {
      const text = await readAsText(file);
      if (text.includes("\u0000")) {
        return { attachments: [], error: `「${file.name}」はテキストでも画像でもありません` };
      }
      additions.push({
        name: file.name,
        mime: file.type || "text/plain",
        size: file.size,
        text,
      });
    } catch {
      return { attachments: [], error: `「${file.name}」を添付できません` };
    }
  }
  const error = validateAttachments([...existing, ...additions]);
  return error ? { attachments: [], error } : { attachments: additions };
}

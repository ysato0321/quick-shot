import type { DragDropEvent } from "@tauri-apps/api/webview";
import { filesToAttachments } from "./attachments.ts";
import { MAX_FILES, type AttachmentPayload } from "./types.ts";

export function pathFileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || "file";
}

export function droppedPaths(payload: DragDropEvent): string[] | undefined {
  if (payload.type !== "drop" || !payload.paths?.length) return undefined;
  return payload.paths;
}

function imageMimeType(name: string, bytes: Uint8Array): string {
  const extension = name.toLowerCase().split(".").at(-1);
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "gif") return "image/gif";
  if (extension === "webp") return "image/webp";
  if (extension === "svg") return "image/svg+xml";
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

async function readDroppedFiles(paths: string[]): Promise<File[]> {
  const { readFile } = await import("@tauri-apps/plugin-fs");
  return Promise.all(
    paths.map(async (path) => {
      const bytes = await readFile(path);
      const name = pathFileName(path);
      return new File([bytes], name, { type: imageMimeType(name, bytes) });
    }),
  );
}

/** macOS の WKWebView から DOM に届かないドロップを、Tauri のパスから添付へ変換する。 */
export async function droppedPathAttachments(
  paths: string[],
  already: number,
): Promise<{ attachments: AttachmentPayload[]; error?: string }> {
  if (already + paths.length > MAX_FILES) {
    return { attachments: [], error: "添付は最大5ファイルです" };
  }

  try {
    const files = await readDroppedFiles(paths);
    return await filesToAttachments(files, already);
  } catch {
    return { attachments: [], error: "ドロップしたファイルを添付できません" };
  }
}

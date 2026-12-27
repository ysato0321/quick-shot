import {
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  type AttachmentPayload,
} from "./types.ts";

/** `MAX_FILE_BYTES` を標準 base64（パディング付き）にしたときの最大文字数。 */
export const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES / 3) * 4;

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function isStandardBase64(b64: string): boolean {
  if (b64.length % 4 !== 0) return false;
  let padding = 0;
  for (let i = 0; i < b64.length; i += 1) {
    const code = b64.charCodeAt(i);
    if (code === 61) {
      padding += 1;
      if (padding > 2 || i < b64.length - 2) return false;
      continue;
    }
    if (padding > 0) return false;
    const alphabet =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!alphabet) return false;
  }
  return true;
}

export function attachmentByteLength(file: AttachmentPayload): number {
  if (file.text !== undefined) return utf8ByteLength(file.text);
  if (file.imageBase64 !== undefined) return decodedBase64Length(file.imageBase64);
  return 0;
}

export function validateAttachments(attachments: AttachmentPayload[]): string | undefined {
  if (attachments.length > MAX_FILES) {
    return "添付は最大10ファイルです";
  }
  let totalBytes = 0;
  for (const file of attachments) {
    if (file.text !== undefined && utf8ByteLength(file.text) > MAX_FILE_BYTES) {
      return `「${file.name}」は 10MB を超えています`;
    }
    if (file.imageBase64 !== undefined) {
      const error = validateImageBase64(file.name, file.imageBase64);
      if (error) return error;
    }
    totalBytes += attachmentByteLength(file);
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return "添付の合計は 100MB までです";
    }
  }
  return undefined;
}

function decodedBase64Length(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - padding;
}

function validateImageBase64(name: string, b64: string): string | undefined {
  if (b64.length > MAX_IMAGE_BASE64_CHARS) {
    return `「${name}」は 10MB を超えています`;
  }
  if (!isStandardBase64(b64)) {
    return `「${name}」の画像データを読めません`;
  }
  let decoded: string;
  try {
    decoded = atob(b64);
  } catch {
    return `「${name}」の画像データを読めません`;
  }
  if (btoa(decoded) !== b64) {
    return `「${name}」の画像データを読めません`;
  }
  if (decoded.length > MAX_FILE_BYTES) {
    return `「${name}」は 10MB を超えています`;
  }
  return undefined;
}

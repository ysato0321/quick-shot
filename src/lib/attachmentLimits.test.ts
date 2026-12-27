import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_IMAGE_BASE64_CHARS,
  utf8ByteLength,
  validateAttachments,
} from "./attachmentLimits.ts";
import {
  MAX_FILE_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  type AttachmentPayload,
} from "./types.ts";

function textFile(name: string, size: number, text: string): AttachmentPayload {
  return { name, mime: "text/plain", size, text };
}

function imageFile(name: string, size: number, imageBase64: string): AttachmentPayload {
  return { name, mime: "image/png", size, imageBase64 };
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

test("standard base64 length for the existing file limit", () => {
  assert.equal(MAX_IMAGE_BASE64_CHARS, 13_981_016);
  assert.equal(encodeBase64(new Uint8Array(MAX_FILE_BYTES)).length, MAX_IMAGE_BASE64_CHARS);
});

test("counts UTF-8 bytes rather than UTF-16 code units", () => {
  assert.equal(utf8ByteLength("あ"), 3);
});

test("accepts text at the exact byte limit when reported size is small", () => {
  const text = "a".repeat(MAX_FILE_BYTES);
  assert.equal(validateAttachments([textFile("note.txt", 0, text)]), undefined);
});

test("rejects text over the byte limit when reported size is small", () => {
  const text = "a".repeat(MAX_FILE_BYTES + 1);
  assert.equal(
    validateAttachments([textFile("note.txt", 1, text)]),
    "「note.txt」は 10MB を超えています",
  );
});

test("rejects multibyte text whose UTF-8 length exceeds the limit", () => {
  const text = "あ".repeat(Math.floor(MAX_FILE_BYTES / 3) + 1);
  assert.ok(text.length < MAX_FILE_BYTES);
  assert.equal(
    validateAttachments([textFile("note.txt", 1, text)]),
    "「note.txt」は 10MB を超えています",
  );
});

test("accepts an image whose decoded size is exactly the limit", () => {
  const imageBase64 = encodeBase64(new Uint8Array(MAX_FILE_BYTES));
  assert.equal(validateAttachments([imageFile("pic.png", 0, imageBase64)]), undefined);
});

test("rejects base64 longer than the standard encoding of the limit", () => {
  const imageBase64 = "A".repeat(MAX_IMAGE_BASE64_CHARS + 1);
  assert.equal(
    validateAttachments([imageFile("pic.png", 1, imageBase64)]),
    "「pic.png」は 10MB を超えています",
  );
});

test("rejects an image whose decoded bytes exceed the limit", () => {
  const imageBase64 = encodeBase64(new Uint8Array(MAX_FILE_BYTES + 1));
  assert.ok(imageBase64.length <= MAX_IMAGE_BASE64_CHARS);
  assert.equal(
    validateAttachments([imageFile("pic.png", 1, imageBase64)]),
    "「pic.png」は 10MB を超えています",
  );
});

test("rejects invalid base64", () => {
  assert.equal(
    validateAttachments([imageFile("pic.png", 1, "not-base64!!")]),
    "「pic.png」の画像データを読めません",
  );
});

test("rejects more than ten attachments", () => {
  const files = Array.from({ length: 11 }, (_, index) => textFile(`${index}.txt`, 1, "a"));
  assert.equal(validateAttachments(files), "添付は最大10ファイルです");
});

test("accepts ten small attachments", () => {
  const files = Array.from({ length: 10 }, (_, index) => textFile(`${index}.txt`, 1, "a"));
  assert.equal(validateAttachments(files), undefined);
});

test("accepts ten images at eight megabytes each", () => {
  const imageBase64 = encodeBase64(new Uint8Array(8 * 1024 * 1024));
  const files = Array.from({ length: 10 }, (_, index) =>
    imageFile(`${index}.png`, 8 * 1024 * 1024, imageBase64),
  );
  assert.equal(validateAttachments(files), undefined);
});

test("accepts ten attachments at the one hundred megabyte total limit", () => {
  const imageBase64 = encodeBase64(new Uint8Array(MAX_FILE_BYTES));
  const files = Array.from({ length: 10 }, (_, index) =>
    imageFile(`${index}.png`, MAX_FILE_BYTES, imageBase64),
  );
  assert.equal(10 * MAX_FILE_BYTES, MAX_TOTAL_ATTACHMENT_BYTES);
  assert.equal(validateAttachments(files), undefined);
});

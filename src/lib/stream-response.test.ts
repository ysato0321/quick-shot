import assert from "node:assert/strict";
import test from "node:test";
import { assembleStreamMessage, readStreamMessage, streamDataLine } from "./stream-response.ts";

function bodyOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

test("SSE の data: 行と生 JSON の行を取り出す", () => {
  assert.equal(streamDataLine('data: {"a":1}'), '{"a":1}');
  assert.equal(streamDataLine('{"content":"回答","role":"assistant"}'), '{"content":"回答","role":"assistant"}');
  assert.equal(streamDataLine("data: [DONE]"), null);
  assert.equal(streamDataLine("[DONE]"), null);
  assert.equal(streamDataLine("data:"), null);
  assert.equal(streamDataLine(": keep-alive"), null);
  assert.equal(streamDataLine("event: ping"), null);
});

test("SSE の delta チャンクを完成メッセージへ組み立てる", () => {
  const message = assembleStreamMessage([
    { choices: [{ delta: { role: "assistant", content: "あ" } }] },
    { choices: [{ delta: { content: "い" } }] },
  ]);
  assert.equal(message.role, "assistant");
  assert.equal(message.content, "あい");
});

test("choices を含まない生 JSON の応答をメッセージとして扱う", () => {
  const message = assembleStreamMessage([
    { content: "\n\nこの画像、女体描写が最高に凝縮されてるね。", finish_reason: "stop", role: "assistant" },
  ]);
  assert.equal(message.content, "\n\nこの画像、女体描写が最高に凝縮されてるね。");
  assert.equal(message.role, "assistant");
});

test("空の content でもエラーにせず空文字列として扱う", () => {
  const message = assembleStreamMessage([{ content: "", role: "assistant" }]);
  assert.equal(message.content, "");
});

test("エラーフレームのあとに回答が続く場合は回答を採用する", () => {
  const message = assembleStreamMessage([
    { error: "stream interrupted" },
    { choices: [{ delta: { content: "続き" } }] },
  ]);
  assert.equal(message.content, "続き");
});

test("生 JSON の行をストリームから読める", async () => {
  const line = '{"content":"\\n\\n回答本文","finish_reason":"stop","role":"assistant"}\n';
  const message = await readStreamMessage(bodyOf(line));
  assert.equal(message.content, "\n\n回答本文");
  assert.equal(message.role, "assistant");
});

test("SSE の [DONE] で終わるストリームを読める", async () => {
  const text =
    'data: {"choices":[{"delta":{"content":"あ"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"い"}}]}\n\n' +
    "data: [DONE]\n\n";
  const message = await readStreamMessage(bodyOf(text));
  assert.equal(message.content, "あい");
});

test("エラーフレームだけのストリームは失敗する", async () => {
  await assert.rejects(readStreamMessage(bodyOf('data: {"error":"boom"}\n\n')), /エラーが返りました/);
});

test("空のストリームは失敗する", async () => {
  await assert.rejects(readStreamMessage(bodyOf("")), /空でした/);
});

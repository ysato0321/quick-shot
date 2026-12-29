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

test("思考中の reasoning_content を通知し、完成メッセージには含めない", async () => {
  const text =
    'data: {"choices":[{"delta":{"reasoning_content":"考え"}}]}\n\n' +
    'data: {"choices":[{"delta":{"reasoning_content":"中"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"答え"}}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n";
  const events: string[] = [];
  const message = await readStreamMessage(bodyOf(text), (event) => {
    assert.equal(event.type, "reasoning");
    events.push(event.text);
  });
  assert.deepEqual(events, ["考え", "中"]);
  assert.equal(message.content, "答え");
});

test("reasoning や thinking フィールドも思考中の出力として通知する", async () => {
  const text =
    'data: {"choices":[{"delta":{"reasoning":"思考"}}]}\n\n' +
    'data: {"choices":[{"delta":{"thinking":"中"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"回答"}}]}\n\n';
  const events: string[] = [];
  const message = await readStreamMessage(bodyOf(text), (event) => events.push(event.text));
  assert.deepEqual(events, ["思考", "中"]);
  assert.equal(message.content, "回答");
});

test("思考中の出力がない通常の応答では通知しない", async () => {
  const text = 'data: {"choices":[{"delta":{"content":"普通の回答"}}]}\n\n';
  const events: string[] = [];
  await readStreamMessage(bodyOf(text), (event) => events.push(event.text));
  assert.deepEqual(events, []);
});

test("生 JSON の応答でも reasoning_content を通知し、content だけを最終応答にする", async () => {
  const line = '{"content":"最終","reasoning_content":"思考","role":"assistant"}\n';
  const events: string[] = [];
  const message = await readStreamMessage(bodyOf(line), (event) => events.push(event.text));
  assert.deepEqual(events, ["思考"]);
  assert.equal(message.content, "最終");
});

test("エラーフレームだけのストリームは失敗する", async () => {
  await assert.rejects(readStreamMessage(bodyOf('data: {"error":"boom"}\n\n')), /エラーが返りました/);
});

test("空のストリームは失敗する", async () => {
  await assert.rejects(readStreamMessage(bodyOf("")), /空でした/);
});

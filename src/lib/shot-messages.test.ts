import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMessages, EMPTY_SHOT_ERROR, isSkillOnly, shotInputError } from "./shot-messages.ts";

const skill = "---\nname: daily\n---\n\n今日の予定をまとめてください。";
const body = "今日の予定をまとめてください。";

test("empty or whitespace-only input sends only the skill text", () => {
  for (const prompt of ["", " \n\t", "\u3000"]) {
    const request = { prompt, attachments: [] };
    assert.equal(isSkillOnly(request), true);
    assert.equal(shotInputError(skill, request), "");
    assert.deepEqual(buildMessages(skill, request), [{ role: "user", content: body }]);
  }
});

test("input keeps the skill as the system message", () => {
  assert.deepEqual(buildMessages(skill, { prompt: " hello ", attachments: [] }), [
    { role: "system", content: body },
    { role: "user", content: " hello " },
  ]);
});

test("attachments without input keep the skill as the system message", () => {
  const text = { name: "note.txt", mime: "text/plain", size: 4, text: "body" };
  assert.deepEqual(buildMessages(skill, { prompt: "", attachments: [text] }), [
    { role: "system", content: body },
    { role: "user", content: "\n\n--- 添付テキスト: note.txt ---\nbody" },
  ]);

  const image = { name: "pic.png", mime: "image/png", size: 3, imageBase64: "AAAA" };
  assert.deepEqual(buildMessages(skill, { prompt: "", attachments: [image] }), [
    { role: "system", content: body },
    {
      role: "user",
      content: [
        { type: "text", text: "" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
  ]);
});

test("empty input with an empty skill body is rejected", () => {
  for (const empty of ["", "---\nname: daily\n---\n"]) {
    const request = { prompt: "", attachments: [] };
    assert.equal(shotInputError(empty, request), EMPTY_SHOT_ERROR);
    assert.throws(() => buildMessages(empty, request), { message: EMPTY_SHOT_ERROR });
    assert.equal(buildMessages(empty, { prompt: "hello", attachments: [] }).length, 2);
  }
});

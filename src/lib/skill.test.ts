import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSkillMarkdown, skillSystemPrompt } from "./skill.ts";

test("reads name and model from frontmatter", () => {
  const parsed = parseSkillMarkdown(`---
name: 要約
description: 短くまとめる
model: gpt-4.1
reasoning_effort: high
---

# ignored
本文`);
  assert.equal(parsed.name, "要約");
  assert.equal(parsed.description, "短くまとめる");
  assert.equal(parsed.model, "gpt-4.1");
  assert.equal(parsed.reasoningEffort, "high");
  assert.match(parsed.content, /本文/);
});

test("reads reasoning_effort max from frontmatter", () => {
  const parsed = parseSkillMarkdown(`---
name: 深掘り
reasoning_effort: max
---

本文`);
  assert.equal(parsed.reasoningEffort, "max");
});

test("falls back to the first heading", () => {
  const parsed = parseSkillMarkdown("# 翻訳\n\n日本語にする");
  assert.equal(parsed.name, "翻訳");
  assert.equal(parsed.model, "");
  assert.equal(parsed.reasoningEffort, "");
});

test("strips frontmatter from the system prompt", () => {
  const body = skillSystemPrompt(`---
name: 要約
model: gpt-4.1
---

# 要約
短くまとめてください。`);
  assert.equal(body, "# 要約\n短くまとめてください。");
});

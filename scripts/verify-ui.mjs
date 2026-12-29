// ブラウザプレビューを実際に操作し、登録から送信、応答表示までを確かめる。
// 使い方: node scripts/verify-ui.mjs [スクリーンショットの保存先]
// 外部の API には接続しない。scripts/mock-openai.mjs を空きポートで起動して使う。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_KEY = "verify-ui-dummy-key";

function loadPlaywright() {
  try {
    return createRequire(import.meta.url)("playwright");
  } catch {
    console.error(
      "Playwright が見つかりません。次を実行してください:\n" +
        "  npm ci\n  npx playwright install chromium",
    );
    process.exit(2);
  }
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

const children = new Set();

async function start(name, args, env, url) {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env } });
  children.add(child);
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(url)).ok) return child;
    } catch {
      // まだ起動していない
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${name} を起動できません\n${log}`);
}

async function stop(child) {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill();
  await exited;
}

const { chromium } = loadPlaywright();
const shots = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), "quick-shot-ui-"));
mkdirSync(shots, { recursive: true });

const [appPort, apiPort] = [await freePort(), await freePort()];
const appUrl = `http://127.0.0.1:${appPort}/`;
const baseUrl = `http://127.0.0.1:${apiPort}/v1`;
const startMock = () => start("モック API", ["scripts/mock-openai.mjs"], { PORT: String(apiPort) }, `${baseUrl}/models`);

let browser;
let page;
let count = 0;
let current = "起動";
const pageErrors = [];

async function step(name, run) {
  current = name;
  await run();
  count += 1;
  const file = join(shots, String(count).padStart(2, "0"));
  await page.screenshot({ path: `${file}.png`, fullPage: true });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: `${file}-dark.png`, fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });
  console.log(`ok ${count} - ${name}`);
}

try {
  let mock;
  [mock] = await Promise.all([
    startMock(),
    start("Vite", ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", String(appPort)], {}, appUrl),
  ]);
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: "ja-JP" });
  page.setDefaultTimeout(5_000);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    // 通信の失敗は、API を止める手順でわざと起こす
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      pageErrors.push(message.text());
    }
  });

  const button = (name) => page.getByRole("button", { name });
  const sees = (text) => page.getByText(text).first().waitFor();
  const prompt = page.getByPlaceholder("入力して Enter で送信");
  const cards = page.locator("article.card");
  const sentMessages = [];
  const sentBodies = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/chat/completions")) {
      const body = request.postDataJSON();
      sentMessages.push(body.messages);
      sentBodies.push(body);
    }
  });
  const skillOnly = [{ role: "user", content: "SKILL-BODY-MARKER" }];

  await step("スキルが無いときは送信できない", async () => {
    await page.goto(appUrl);
    await button(/^送信/).click();
    await sees("先にスキルを登録してください");
    await prompt.fill("まだ送れない");
    await prompt.press("Enter");
    await sees("先にスキルを登録してください");
    assert.equal(await cards.count(), 0);
  });

  await step("SKILL.md を貼り付けて登録できる", async () => {
    await button("スキルを管理").click();
    await button("追加").click();
    await page.getByLabel("SKILL.md").fill("---\nname: verify-skill\n---\n\nSKILL-BODY-MARKER");
    await sees("name: verify-skill");
    await button("保存").click();
    await button("ワークスペースに戻る").click();
    await page.locator(".skill-list").getByText("verify-skill").waitFor();
    assert.equal(await page.getByText("先にスキルを登録してください").count(), 0, "登録後も未登録のエラーが残っています");
  });

  await step("ループバック以外の HTTP は保存できない", async () => {
    await button("設定").click();
    await page.getByLabel("Base URL").fill("http://example.com/v1");
    await button("変更を保存").click();
    await sees("HTTP は localhost");
    assert.equal(await page.locator(".error-line").count(), 1, "同じエラーが重複しています");
    const saved = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"),
    );
    assert.notEqual(saved.baseUrl, "http://example.com/v1", "使えない Base URL が保存されています");
  });

  await step("モデル一覧を取得して選べる", async () => {
    await page.getByLabel("Base URL").fill(baseUrl);
    await page.locator('input[type="password"]').fill(FAKE_KEY);
    await page.getByTestId("fetch-models").click();
    await sees("接続済み");
    await page.getByTestId("default-model").selectOption("gpt-4.1-mini");
    assert.deepEqual(
      await page.getByTestId("default-reasoning-effort").locator("option").evaluateAll((options) =>
        options.map((option) => option.value),
      ),
      ["none", "low", "medium", "high", "xhigh", "max"],
    );
    await page.getByTestId("default-reasoning-effort").selectOption("high");
    await button("変更を保存").click();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.equal(saved.defaultReasoningEffort, "high");
    await page.screenshot({ path: join(shots, "api-reasoning-effort.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: join(shots, "api-reasoning-effort-dark.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "light" });
    await button("ワークスペースに戻る").click();
  });

  await step("メイン画面でモデルを選び、送信時にスキルへ保存される", async () => {
    const modelPicker = page.getByLabel("使用モデル");
    await modelPicker.selectOption("gpt-4o");
    await prompt.fill("MODEL-PICKER-MARKER");
    await prompt.press("Enter");
    await cards.first().getByRole("heading", { name: "モック応答" }).waitFor();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.equal(saved.skills[0].model, "gpt-4o");
    await page.reload();
    await page.getByLabel("使用モデル").selectOption("gpt-4o");
  });

  await step("Enter で送信し、Markdown の応答が表示される", async () => {
    await page.getByLabel("使用モデル").selectOption("gpt-4.1-mini");
    await prompt.fill("PROMPT-MARKER");
    await prompt.press("Enter");
    const card = cards.first();
    await card.getByText("完了").waitFor();
    await card.getByRole("heading", { name: "モック応答" }).waitFor();
    const text = await card.innerText();
    for (const expected of ["PROMPT-MARKER", "SKILL-BODY-MARKER", "gpt-4.1-mini", "high"]) {
      assert.ok(text.includes(expected), `応答に ${expected} がありません`);
    }
    assert.equal(sentBodies.at(-1).reasoning_effort, "high");
    assert.equal(text.includes("name: verify-skill"), false, "SKILL.md の前付けが送られています");
    assert.equal(await prompt.inputValue(), "");
    assert.deepEqual(sentMessages.at(-1), [
      { role: "system", content: "SKILL-BODY-MARKER" },
      { role: "user", content: "PROMPT-MARKER" },
    ]);
  });

  await step("テキストの添付がプロンプトに入る", async () => {
    await page.locator('input[type="file"]').setInputFiles({
      name: "note.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("ATTACHMENT-MARKER"),
    });
    await page.locator(".chips").getByText("note.txt").waitFor();
    await button(/^送信/).click();
    await cards.getByText("ATTACHMENT-MARKER").waitFor();
    assert.equal(await cards.count(), 2);
  });

  await step("ファイルをドロップすると添付できる", async () => {
    const dataTransfer = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["DROP-ATTACHMENT-MARKER"], "dropped.txt", { type: "text/plain" }));
      return transfer;
    });
    await page.locator(".composer").dispatchEvent("dragenter", { dataTransfer });
    await page.locator(".composer.dragging").waitFor();
    await page.locator(".composer").dispatchEvent("drop", { dataTransfer });
    await page.locator(".chips").getByText("dropped.txt").waitFor();
    assert.equal(await page.locator(".composer.dragging").count(), 0);
    await button(/^送信/).click();
    await cards.getByText("DROP-ATTACHMENT-MARKER").waitFor();
    assert.equal(await page.locator(".chips").count(), 0);
  });

  await step("添付は10ファイルまで追加でき、11枚目は拒否される", async () => {
    const fileInput = page.locator('input[type="file"]');
    const smallFiles = (count, prefix) =>
      Array.from({ length: count }, (_, index) => ({
        name: `${prefix}-${index}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from("a"),
      }));
    await fileInput.setInputFiles(smallFiles(10, "limit"));
    await page.locator(".chips li").nth(9).waitFor();
    assert.equal(await page.locator(".chips li").count(), 10);
    assert.equal(await page.getByRole("button", { name: "添付", exact: true }).isDisabled(), true);
    await page.getByText("ファイルをドロップ / テキスト・画像・最大10ファイル・合計100 MBまで").waitFor();
    await fileInput.setInputFiles(smallFiles(1, "extra"));
    await sees("添付は最大10ファイルです");
    assert.equal(await page.locator(".chips li").count(), 10);
    await page.locator(".chips li").last().getByRole("button").click();
    await fileInput.setInputFiles(smallFiles(1, "replacement"));
    await page.locator(".chips").getByText("replacement-0.txt").waitFor();
  });

  await step("stdio の引数を1文字ずつ打っても空白が残る", async () => {
    await button("設定").click();
    await button("MCP").click();
    await button("追加").click();
    await page.getByLabel("接続方式").selectOption("stdio");
    const args = page.getByLabel("引数（args）");
    await args.click();
    await args.pressSequentially("-y @mcp/server /tmp ");
    assert.equal(await args.inputValue(), "-y @mcp/server /tmp ");
    await button("保存").click();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.deepEqual(saved.mcpServers.at(-1).args, ["-y", "@mcp/server", "/tmp"]);
    assert.equal(
      await page.getByText("ツール呼び出しは最大5ラウンドまで自動処理し、最終テキスト応答だけを結果に表示します。").count(),
      0,
      "設定画面にラウンド上限の説明が残っています",
    );
    await page.screenshot({ path: join(shots, "mcp-settings.png"), fullPage: true });
    await page.locator(".back-link").click();
  });

  await step("HTTP MCP 設定に OAuth のログイン操作が表示される", async () => {
    await button("設定").click();
    await button("MCP").click();
    await button("追加").click();
    await page.getByLabel("接続方式").selectOption("http");
    await page.getByLabel("URL").fill("https://focus.toggl.com/mcp");
    const oauth = page.locator(".tool-permissions").filter({ hasText: "OAuth 認証" });
    await oauth.getByRole("button", { name: "ログイン", exact: true }).waitFor();
    assert.equal(await oauth.getByRole("button", { name: "ログアウト", exact: true }).count(), 0);
    await sees("ブラウザでサーバーにログインし、Bearer トークンを OS の資格情報ストアに保存します。");
    await button("保存").click();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.equal(saved.mcpServers.at(-1).url, "https://focus.toggl.com/mcp");
    assert.equal("oauth" in saved.mcpServers.at(-1), false, "OAuth トークンが設定に保存されています");
    await page.locator(".back-link").click();
  });

  await step("data: の無い生 JSON 応答でもエラーにならず表示される", async () => {
    // 一部の API は stream: true を付けても choices を包まない JSON を1行で返す
    await page.evaluate(() => {
      const original = window.fetch;
      window.__rawStreamFetch = false;
      window.fetch = async (input, init) => {
        if (window.__rawStreamFetch && String(input).endsWith("/chat/completions") && init?.body) {
          const body = JSON.parse(String(init.body));
          init.body = JSON.stringify({ ...body, rawStream: true });
        }
        return original(input, init);
      };
    });
    await page.evaluate(() => {
      window.__rawStreamFetch = true;
    });
    await prompt.fill("RAW-JSON-MARKER");
    await prompt.press("Enter");
    const rawCard = cards.filter({ hasText: "RAW-JSON-MARKER" }).first();
    await rawCard.getByText("完了").waitFor();
    assert.equal(await rawCard.locator(".error-box").count(), 0);
    assert.ok((await rawCard.innerText()).includes("モック応答"));
    assert.equal(await page.locator("article.card.error").count(), 0);
  });

  await step("思考中の出力は実行中だけ表示し、完了後は隠してコピーにも含めない", async () => {
    // 思考中の出力（reasoning_content）を最終応答と別に流す API を再現する
    await page.evaluate(() => {
      const original = window.fetch;
      window.__reasoningFetch = false;
      window.fetch = async (input, init) => {
        if (window.__reasoningFetch && String(input).endsWith("/chat/completions") && init?.body) {
          const body = JSON.parse(String(init.body));
          init.body = JSON.stringify({ ...body, reasoning: true, reasoningDelay: 1500 });
        }
        return original(input, init);
      };
    });
    await page.evaluate(() => {
      // 前の手順で切り替えた生 JSON の応答を元に戻す
      window.__rawStreamFetch = false;
      window.__reasoningFetch = true;
    });
    await prompt.fill("REASONING-MARKER");
    await prompt.press("Enter");
    const reasoningCard = cards.filter({ hasText: "REASONING-MARKER" }).first();
    await reasoningCard.locator(".thinking-text").waitFor();
    await reasoningCard.getByText("THINK-PART-2").waitFor();
    assert.equal(await reasoningCard.locator(".pill.run").count(), 1, "実行中に思考中の出力が表示されていません");
    assert.equal(
      await reasoningCard.getByRole("button", { name: /コピー/ }).count(),
      0,
      "実行中からコピーボタンが出ています",
    );
    await reasoningCard.getByText("完了").waitFor();
    assert.equal(await reasoningCard.locator(".thinking").count(), 0, "完了後も思考中の出力が表示されています");
    assert.equal(
      (await reasoningCard.innerText()).includes("THINK-PART"),
      false,
      "思考中の出力が最終応答に混ざっています",
    );
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await reasoningCard.getByRole("button", { name: /コピー/ }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copied.includes("モック応答"), "コピーした内容に最終応答がありません");
    assert.equal(copied.includes("THINK-PART"), false, "思考中の出力がコピー対象に含まれています");
    await page.evaluate(() => {
      window.__reasoningFetch = false;
    });
  });

  await step("API が落ちているとエラーになり、復旧後に再試行できる", async () => {
    await stop(mock);
    await prompt.fill("RETRY-MARKER");
    await prompt.press("Enter");
    await page.locator("article.card.error").waitFor();
    mock = await startMock();
    await button("再試行").click();
    await page.locator("article.card.done", { hasText: "RETRY-MARKER" }).waitFor();
    assert.equal(await page.locator("article.card.error").count(), 0);
  });

  await step("スキルの思考 effort は既定より優先して送られる", async () => {
    await button("設定").click();
    await button("スキル").click();
    await page.getByTestId("skill-reasoning-effort").selectOption("low");
    await page.screenshot({ path: join(shots, "skill-reasoning-effort.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: join(shots, "skill-reasoning-effort-dark.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "light" });
    await button("保存").click();
    await button("ワークスペースに戻る").click();
    await prompt.fill("EFFORT-SKILL-MARKER");
    await prompt.press("Enter");
    const card = cards.filter({ hasText: "EFFORT-SKILL-MARKER" }).first();
    await card.getByText("完了").waitFor();
    assert.equal(sentBodies.at(-1).reasoning_effort, "low");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.equal(saved.skills[0].reasoningEffort, "low");
    assert.equal(saved.defaultReasoningEffort, "high");
  });

  await step("思考 effort の max を選び、API へ max を送る", async () => {
    await button("設定").click();
    await button("スキル").click();
    assert.deepEqual(
      await page.getByTestId("skill-reasoning-effort").locator("option").evaluateAll((options) =>
        options.map((option) => option.value),
      ),
      ["", "none", "low", "medium", "high", "xhigh", "max"],
    );
    await page.getByLabel("SKILL.md").fill(
      "---\nname: verify-skill\nreasoning_effort: max\n---\n\nSKILL-BODY-MARKER",
    );
    assert.equal(await page.getByTestId("skill-reasoning-effort").inputValue(), "max");
    await page.getByTestId("skill-reasoning-effort").selectOption("max");
    await page.screenshot({ path: join(shots, "skill-reasoning-effort-max.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: join(shots, "skill-reasoning-effort-max-dark.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "light" });
    await button("保存").click();
    await button("API と一般").click();
    await page.getByTestId("default-reasoning-effort").selectOption("max");
    await page.screenshot({ path: join(shots, "api-reasoning-effort-max.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: join(shots, "api-reasoning-effort-max-dark.png"), fullPage: true });
    await page.emulateMedia({ colorScheme: "light" });
    await button("変更を保存").click();
    await button("ワークスペースに戻る").click();
    await prompt.fill("EFFORT-MAX-MARKER");
    await prompt.press("Enter");
    const card = cards.filter({ hasText: "EFFORT-MAX-MARKER" }).first();
    await card.getByText("完了").waitFor();
    assert.equal(sentBodies.at(-1).reasoning_effort, "max");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.equal(saved.skills[0].reasoningEffort, "max");
    assert.equal(saved.defaultReasoningEffort, "max");
  });

  await step("再読み込みしても設定が残り、API キーは localStorage に無い", async () => {
    // 起動時に平文のキーを掃除する処理があるので、再読み込みの前にも見る
    const localStorageText = () => page.evaluate(() => JSON.stringify({ ...localStorage }));
    assert.equal((await localStorageText()).includes(FAKE_KEY), false, "API キーが localStorage に保存されています");
    await page.reload();
    await page.locator(".skill-list").getByText("verify-skill").waitFor();
    assert.equal(await page.getByLabel("使用モデル").inputValue(), "gpt-4.1-mini");
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("quick-shot-settings") ?? "{}"));
    assert.equal(saved.defaultReasoningEffort, "max");
    assert.equal(saved.skills[0].reasoningEffort, "max");
    const local = await localStorageText();
    assert.ok(local.includes("verify-skill"));
    assert.equal(local.includes(FAKE_KEY), false, "API キーが localStorage に保存されています");
  });

  await step("クリップボードが空ならペーストして送信しない", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await prompt.fill("KEEP-MARKER");
    await button("ペーストして送信").click();
    await sees("クリップボードに送信する内容がありません");
    assert.equal(await cards.count(), 0);
    assert.equal(await prompt.inputValue(), "KEEP-MARKER");
    await prompt.fill("");
  });

  await step("空の入力で送信するとスキルの本文だけが送られる", async () => {
    assert.equal(await prompt.inputValue(), "");
    await button(/^送信/).click();
    const card = cards.first();
    await card.getByText("完了").waitFor();
    await card.getByText("SKILL-BODY-MARKER").waitFor();
    assert.deepEqual(sentMessages.at(-1), skillOnly);
    assert.equal(await card.locator(".card-title strong").innerText(), "verify-skill");
    assert.equal(await page.locator(".error-line").count(), 0);
  });

  await step("空白だけの入力も送信キーで送れ、長押しでは1回だけ送る", async () => {
    const before = sentMessages.length;
    await prompt.fill("  \n ");
    await prompt.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await page.locator("article.card.done").nth(1).waitFor();
    assert.equal(await cards.count(), 2);
    assert.equal(sentMessages.length, before + 1);
    assert.deepEqual(sentMessages.at(-1), skillOnly);
    assert.equal(await prompt.inputValue(), "");
  });

  await step("実行中のショットをキャンセルできる", async () => {
    await page.evaluate(() => {
      const original = window.fetch;
      window.__cancelFetch = true;
      window.fetch = async (input, init) => {
        if (window.__cancelFetch && String(input).endsWith("/chat/completions") && init?.body) {
          const body = JSON.parse(String(init.body));
          init.body = JSON.stringify({ ...body, reasoning: true, reasoningDelay: 4000 });
        }
        return original(input, init);
      };
    });
    await prompt.fill("CANCEL-MARKER");
    await prompt.press("Enter");
    const cancelCard = cards.filter({ hasText: "CANCEL-MARKER" }).first();
    await cancelCard.getByRole("button", { name: "キャンセル", exact: true }).waitFor();
    await page.screenshot({ path: join(shots, "shot-running-cancel.png"), fullPage: true });
    await cancelCard.getByRole("button", { name: "キャンセル", exact: true }).click();
    await cancelCard.getByText("ショットをキャンセルしました").waitFor();
    assert.equal(await cancelCard.locator(".pill.run").count(), 0, "キャンセル後も実行中のままです");
    await page.evaluate(() => {
      window.__cancelFetch = false;
    });
  });

  current = "ブラウザのエラー";
  assert.deepEqual(pageErrors, []);
  console.log(`\n画面の動作確認はすべて通りました（${count} 件）\nスクリーンショット: ${shots}`);
} catch (error) {
  process.exitCode = 1;
  console.error(`\n失敗: ${current}\n${error.stack ?? error}`);
  if (pageErrors.length > 0) console.error(`ブラウザのエラー:\n${pageErrors.join("\n")}`);
  await page?.screenshot({ path: join(shots, "failure.png"), fullPage: true }).catch(() => {});
  console.error(`スクリーンショット: ${shots}`);
} finally {
  await browser?.close();
  await Promise.all([...children].map(stop));
}

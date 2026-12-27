// Claude が作業を終えようとしたときに scripts/check.sh を実行する Stop フック。
// 失敗したら終了コード 2 で出力を Claude に戻し、修正を続けさせる。
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BLOCKS = 3;
const OUTPUT_TAIL = 6000;

const root = fileURLToPath(new URL("../..", import.meta.url));
const input = JSON.parse(readFileSync(0, "utf8"));
const session = String(input.session_id ?? "unknown").replace(/[^\w-]/g, "_");
const counter = join(tmpdir(), `quick-shot-stop-check-${session}`);

function git(...args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

// main から何も変えていないとき（質問に答えただけなど）は検査しない
const base = git("merge-base", "origin/main", "HEAD");
if (base !== null && git("diff", "--name-only", base) === "" && git("status", "--porcelain") === "") {
  process.exit(0);
}

const check = spawnSync("bash", ["scripts/check.sh"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (check.status === 0) {
  rmSync(counter, { force: true });
  process.exit(0);
}

// stop_hook_active が false なら新しいターンなので、回数を数え直す
let blocks = 0;
if (input.stop_hook_active) {
  try {
    blocks = Number(readFileSync(counter, "utf8")) || 0;
  } catch {
    // まだ一度も差し戻していない
  }
}

if (blocks >= MAX_BLOCKS) {
  rmSync(counter, { force: true });
  const systemMessage = `scripts/check.sh は ${MAX_BLOCKS} 回差し戻しても失敗したままです。検査が通っていない状態で終了します。`;
  console.log(JSON.stringify({ systemMessage }));
  process.exit(0);
}

writeFileSync(counter, String(blocks + 1));
const output = `${check.stdout ?? ""}${check.stderr ?? ""}${check.error ?? ""}`;
console.error(
  `scripts/check.sh が失敗しました（差し戻し ${blocks + 1}/${MAX_BLOCKS}）。原因を直してください。テストや検査を弱めて通さないこと。\n\n${output.slice(-OUTPUT_TAIL)}`,
);
process.exit(2);

// アプリが変わる PR でバージョンを上げたか、上げ方が正しいかを確かめる。CI の Automated tests ジョブが呼ぶ。
//   node scripts/check-version-bump.mjs [比較元]   省略すると origin/main
// 比較元を取り込んだコミットで実行する。未コミットの変更は見ない。
import { spawnSync } from "node:child_process";
import { versionProblems } from "./app-version.mjs";

function git(...args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.stderr}`);
  return result.stdout;
}

function reader(ref) {
  const files = new Set(git("ls-tree", "-r", "-z", "--name-only", ref).split("\0"));
  return (file) => (files.has(file) ? git("show", `${ref}:${file}`) : null);
}

try {
  const base = process.argv[2] ?? "origin/main";
  const files = git("diff", "--name-only", "--no-renames", "-z", base, "HEAD").split("\0").filter(Boolean);
  const problems = versionProblems({ files, readBase: reader(base), readHead: reader("HEAD") });
  for (const problem of problems) console.error(process.env.GITHUB_ACTIONS ? `::error::${problem}` : problem);
  if (problems.length > 0) process.exit(1);
  console.log("バージョンの上げ方に問題はありません");
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

// アプリが変わる PR で実行する。バージョンの全箇所と bundleVersion を進め、リリースノートのひな形を作る。
//   npm run bump:version -- <major|minor|patch>
// origin/main の値から数えるので、main を取り込んだあとに実行し直しても二重に進まない。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_FILE,
  VERSION_FILES,
  nextBundleVersion,
  nextVersion,
  readVersions,
  setBundleVersion,
  setVersion,
} from "./app-version.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

try {
  const main = spawnSync("git", ["show", `origin/main:${CONFIG_FILE}`], { cwd: root, encoding: "utf8" });
  if (main.status !== 0) {
    throw new Error(`origin/main を読めません。git fetch origin を実行してください\n${main.stderr}`);
  }
  const base = readVersions(main.stdout);
  const version = nextVersion(base.version, process.argv[2]);
  const bundleVersion = nextBundleVersion(base.bundleVersion);

  // 途中で失敗して一部だけ書き換わらないよう、全部作ってから書く
  const updated = VERSION_FILES.map((file) => {
    const text = setVersion(file, readFileSync(join(root, file), "utf8"), version);
    return [file, file === CONFIG_FILE ? setBundleVersion(text, bundleVersion) : text];
  });
  for (const [file, text] of updated) writeFileSync(join(root, file), text);
  console.log(`version: ${base.version} -> ${version}、bundleVersion: ${base.bundleVersion} -> ${bundleVersion}`);

  const notes = `docs/releases/v${version}.md`;
  if (existsSync(join(root, notes))) {
    console.log(`${notes} は既にあります。内容が今回の変更と合っているか確かめてください`);
  } else {
    const heading = { major: "破壊的変更", minor: "追加・改善", patch: "修正" }[process.argv[2]];
    writeFileSync(join(root, notes), `## ${heading}\n\n- TODO: 利用者に伝わる変更点を日本語で書く\n`);
    console.log(`${notes} を作りました。TODO を書き換えてください`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

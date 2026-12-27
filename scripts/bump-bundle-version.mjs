import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(root, "src-tauri", "tauri.conf.json");

const text = readFileSync(configPath, "utf8");
const config = JSON.parse(text);
const current = config.bundle?.macOS?.bundleVersion;

if (typeof current !== "string" || !/^[1-9]\d*$/.test(current)) {
  console.error(
    `src-tauri/tauri.conf.json の bundle.macOS.bundleVersion は 1 以上の整数の文字列にしてください（現在: ${JSON.stringify(current)}）`,
  );
  process.exit(1);
}

const next = String(BigInt(current) + 1n);
const pattern = new RegExp(`("bundleVersion"\\s*:\\s*")${current}(")`, "g");
const matches = text.match(pattern) ?? [];
if (matches.length !== 1) {
  console.error("src-tauri/tauri.conf.json の bundleVersion を一意に特定できません");
  process.exit(1);
}

writeFileSync(configPath, text.replace(pattern, `$1${next}$2`));
console.log(`CFBundleVersion: ${current} -> ${next}`);

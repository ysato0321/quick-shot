import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const dist = join(process.cwd(), "dist");
const indexPath = join(dist, "index.html");

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

const html = readFileSync(indexPath, "utf8");

assert.equal(/<script\b(?![^>]*\bsrc=)/i.test(html), false, "配布用 HTML にインライン script があります");
assert.equal(/\sstyle="/i.test(html), false, "配布用 HTML に style 属性があります");
assert.equal(/https?:\/\//i.test(html), false, "配布用 HTML が外部 URL を参照しています");

const assetRefs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
assert.ok(assetRefs.length > 0, "配布用 HTML に script か stylesheet がありません");
for (const ref of assetRefs) {
  assert.equal(
    ref.startsWith("/") || ref.startsWith("./") || ref.startsWith("assets/"),
    true,
    `配布用 HTML の参照が同一オリジンではありません: ${ref}`,
  );
}

for (const file of walk(dist)) {
  if (!file.endsWith(".css") && !file.endsWith(".js") && !file.endsWith(".html")) continue;
  const body = readFileSync(file, "utf8");
  assert.equal(
    /url\(\s*['"]?https?:\/\//i.test(body),
    false,
    `${file} が外部 URL を読み込んでいます`,
  );
}

console.log("frontend dist is compatible with the production CSP");

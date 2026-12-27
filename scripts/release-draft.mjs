// Release ワークフローで、GitHub Release を下書きのまま組み立て、全ファイルがそろってから公開する。
//
//   node scripts/release-draft.mjs create     下書きを用意し、release_id を GITHUB_OUTPUT に書く
//   node scripts/release-draft.mjs publish    RELEASE_ID の下書きを検証して公開する
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifySignature } from "./check-updater-key.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function requiredAssets(version) {
  const updaterFiles = [
    `QuickShot_${version}_aarch64.app.tar.gz`,
    `QuickShot_${version}_x64-setup.exe`,
    `QuickShot_${version}_x64_en-US.msi`,
  ];
  return ["latest.json", `QuickShot_${version}_aarch64.dmg`, ...updaterFiles.flatMap((name) => [name, `${name}.sig`])];
}

/** latest.json の配布先と、アプリが受け取るべきファイル */
export function requiredPlatforms(version) {
  return {
    "darwin-aarch64": `QuickShot_${version}_aarch64.app.tar.gz`,
    "darwin-aarch64-app": `QuickShot_${version}_aarch64.app.tar.gz`,
    "windows-x86_64": `QuickShot_${version}_x64-setup.exe`,
    "windows-x86_64-nsis": `QuickShot_${version}_x64-setup.exe`,
    "windows-x86_64-msi": `QuickShot_${version}_x64_en-US.msi`,
  };
}

async function request({ api, repo, token }, path, { method = "GET", body = undefined, accept = "application/vnd.github+json" } = {}) {
  const response = await fetch(`${api}/repos/${repo}${path}`, {
    method,
    headers: { Accept: accept, Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${method} ${path} failed with HTTP ${response.status}.\n${await response.text()}`);
  }
  return response;
}

async function listAll(github, path) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await (await request(github, `${path}?per_page=100&page=${page}`)).json();
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

// 下書きはタグ名では取得できないので、一覧から探す
export async function createDraft(github, tag, notes) {
  const found = (await listAll(github, "/releases")).filter((release) => release.tag_name === tag);
  if (found.some((release) => !release.draft)) {
    throw new Error(`${tag} is already published. Release a new version instead of replacing published files.`);
  }
  if (found.length > 1) {
    throw new Error(`Found ${found.length} drafts for ${tag}. Delete the extra drafts and run the workflow again.`);
  }
  if (found.length === 1) return found[0].id;
  const response = await request(github, "/releases", {
    method: "POST",
    body: { tag_name: tag, name: `QuickShot ${tag}`, body: notes, draft: true, prerelease: false },
  });
  return (await response.json()).id;
}

export async function publishRelease(github, releaseId, tag, pubkey) {
  const version = tag.replace(/^v/, "");
  const release = await (await request(github, `/releases/${releaseId}`)).json();
  if (release.tag_name !== tag) {
    throw new Error(`Release ${releaseId} is for ${release.tag_name}, not ${tag}.`);
  }

  const assets = await listAll(github, `/releases/${releaseId}/assets`);
  const uploaded = new Map(
    assets.filter((asset) => asset.state === "uploaded" && asset.size > 0).map((asset) => [asset.name, asset]),
  );
  const missing = requiredAssets(version).filter((name) => !uploaded.has(name));
  if (missing.length > 0) throw new Error(`${tag} is missing ${missing.join(", ")}.`);

  const download = async (name) => {
    const response = await request(github, `/releases/assets/${uploaded.get(name).id}`, {
      accept: "application/octet-stream",
    });
    return Buffer.from(await response.arrayBuffer());
  };

  const latest = JSON.parse((await download("latest.json")).toString("utf8"));
  if (latest.version !== version) throw new Error(`latest.json is for ${latest.version}, not ${version}.`);
  const files = new Map();
  for (const [platform, name] of Object.entries(requiredPlatforms(version))) {
    const entry = latest.platforms?.[platform];
    if (!entry) throw new Error(`latest.json has no ${platform}.`);
    // 作り直したファイルは番号が変わる。古い番号が残っていると、更新時に取得できない
    if (entry.url !== uploaded.get(name).url) throw new Error(`latest.json points ${platform} at ${entry.url}, not ${name}.`);
    if (!files.has(name)) files.set(name, await download(name));
    try {
      verifySignature(files.get(name), entry.signature, pubkey);
    } catch (error) {
      throw new Error(`The ${platform} signature is invalid. ${error.message}`);
    }
  }

  // legacy: 古いバージョンの実行があとから終わっても、最新版の表示を奪わない
  const response = await request(github, `/releases/${releaseId}`, {
    method: "PATCH",
    body: { tag_name: tag, draft: false, make_latest: "legacy" },
  });
  return (await response.json()).html_url;
}

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

async function main() {
  const github = { api: env("GITHUB_API_URL"), repo: env("GITHUB_REPOSITORY"), token: env("GITHUB_TOKEN") };
  const tag = env("TAG");
  const command = process.argv[2];
  if (command === "create") {
    const notes = readFileSync(join(root, "docs", "releases", `${tag}.md`), "utf8").trim();
    const id = await createDraft(github, tag, notes);
    appendFileSync(env("GITHUB_OUTPUT"), `release_id=${id}\n`);
    console.log(`Draft release ${id} is ready for ${tag}.`);
  } else if (command === "publish") {
    const config = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
    console.log(`Published ${await publishRelease(github, env("RELEASE_ID"), tag, config.plugins.updater.pubkey)}`);
  } else {
    throw new Error("Usage: node scripts/release-draft.mjs create|publish");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    const [first, ...rest] = String(error?.message ?? error).split("\n");
    console.error(`::error::${first}`);
    if (rest.length > 0) console.error(rest.join("\n"));
    process.exit(1);
  }
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDraft, publishRelease, requiredAssets, requiredPlatforms } from "../../scripts/release-draft.mjs";

type Release = { id: number; tag_name: string; draft: boolean };
type Asset = { id: number; name: string; state: string; size: number; url: string; data: Buffer };

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tauriCli = join(root, "node_modules/@tauri-apps/cli/tauri.js");
const tag = "v1.2.3";
const signatures = new Map<string, string>();

let dir: string;
let pubkey: string;
let server: Server;
let github: { api: string; repo: string; token: string };
let releases: Release[];
let assets: Asset[];
let writes: { method: string; path: string; body: Record<string, unknown> }[];

function tauri(...args: string[]) {
  const result = spawnSync(process.execPath, [tauriCli, "signer", ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function addAsset(name: string, data: Buffer) {
  const id = 100 + assets.length;
  assets.push({ id, name, state: "uploaded", size: data.length, url: `${github.api}/repos/o/r/releases/assets/${id}`, data });
}

function find(name: string) {
  const asset = assets.find((item) => item.name === name);
  assert.ok(asset, name);
  return asset;
}

function editLatest(edit: (latest: { version: string; platforms: Record<string, { url: string; signature: string }> }) => void) {
  const asset = find("latest.json");
  const latest = JSON.parse(asset.data.toString());
  edit(latest);
  asset.data = Buffer.from(JSON.stringify(latest));
}

const publish = () => publishRelease(github, 7, tag, pubkey);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "release-draft-test-"));
  const key = join(dir, "test.key");
  tauri("generate", "--ci", "-w", key, "-p", "pw");
  pubkey = readFileSync(`${key}.pub`, "utf8");
  for (const name of new Set(Object.values(requiredPlatforms("1.2.3")) as string[])) {
    writeFileSync(join(dir, name), name);
    tauri("sign", "-f", key, "-p", "pw", "--app-version", "1.2.3", join(dir, name));
    signatures.set(name, readFileSync(join(dir, `${name}.sig`), "utf8"));
  }

  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "", "http://localhost");
    const path = url.pathname.replace("/repos/o/r", "");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (value: unknown) => res.end(JSON.stringify(value));
    const page = <T>(items: T[]) => {
      const start = (Number(url.searchParams.get("page")) - 1) * 100;
      return items.slice(start, start + 100);
    };
    if (req.method !== "GET") {
      writes.push({ method: req.method ?? "", path, body: JSON.parse(Buffer.concat(chunks).toString()) });
      return send({ id: 9, html_url: "https://example.com/release" });
    }
    if (path === "/releases") return send(page(releases));
    if (path === "/releases/7") return send(releases.find((release) => release.id === 7));
    if (path === "/releases/7/assets") return send(page(assets.map(({ data: _data, ...asset }) => asset)));
    const asset = assets.find((item) => path === `/releases/assets/${item.id}`);
    if (asset) return res.end(asset.data);
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  github = { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, repo: "o/r", token: "test" };
});

after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  writes = [];
  assets = [];
  releases = [{ id: 7, tag_name: tag, draft: true }];
  for (const name of requiredAssets("1.2.3")) addAsset(name, Buffer.from(name));
  const platforms = Object.fromEntries(
    Object.entries(requiredPlatforms("1.2.3") as Record<string, string>).map(([platform, name]) => [
      platform,
      { url: find(name).url, signature: signatures.get(name) },
    ]),
  );
  find("latest.json").data = Buffer.from(JSON.stringify({ version: "1.2.3", platforms }));
});

test("publishes a complete draft", async () => {
  assert.equal(await publish(), "https://example.com/release");
  assert.deepEqual(writes, [
    { method: "PATCH", path: "/releases/7", body: { tag_name: tag, draft: false, make_latest: "legacy" } },
  ]);
});

test("keeps the draft when any file is missing or unfinished", async () => {
  const complete = assets;
  for (const name of requiredAssets("1.2.3")) {
    assets = complete.filter((asset) => asset.name !== name);
    await assert.rejects(publish(), (error: Error) => error.message.includes(name));
  }
  assets = complete;
  find("QuickShot_1.2.3_aarch64.dmg").state = "starter";
  await assert.rejects(publish(), /missing QuickShot_1\.2\.3_aarch64\.dmg/);
  assert.equal(writes.length, 0);
});

test("keeps the draft when latest.json does not match the files", async () => {
  const original = find("latest.json").data;
  editLatest((latest) => delete latest.platforms["darwin-aarch64"]);
  await assert.rejects(publish(), /no darwin-aarch64/);
  find("latest.json").data = original;
  editLatest((latest) => (latest.platforms["windows-x86_64"].url += "9"));
  await assert.rejects(publish(), /points windows-x86_64 at/);
  find("latest.json").data = original;
  editLatest((latest) => (latest.version = "1.2.2"));
  await assert.rejects(publish(), /is for 1\.2\.2/);
  assert.equal(writes.length, 0);
});

test("keeps the draft when a signature is invalid", async () => {
  find("QuickShot_1.2.3_aarch64.app.tar.gz").data = Buffer.from("changed");
  await assert.rejects(publish(), /darwin-aarch64 signature is invalid/);
  assert.equal(writes.length, 0);
});

test("creates one draft and reuses it on a retry", async () => {
  // 101件目にある下書きも見つける
  releases = [...Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, tag_name: `v0.0.${i}`, draft: false })), ...releases];
  assert.equal(await createDraft(github, tag, "notes"), 7);
  assert.equal(writes.length, 0);
  releases = [];
  assert.equal(await createDraft(github, tag, "notes"), 9);
  assert.deepEqual(writes.map(({ method, path, body }) => [method, path, body.tag_name, body.draft, body.body]), [
    ["POST", "/releases", tag, true, "notes"],
  ]);
});

test("does not replace a published release or pick between two drafts", async () => {
  releases = [{ id: 7, tag_name: tag, draft: false }];
  await assert.rejects(createDraft(github, tag, "notes"), /already published/);
  releases = [7, 8].map((id) => ({ id, tag_name: tag, draft: true }));
  await assert.rejects(createDraft(github, tag, "notes"), /2 drafts/);
  assert.equal(writes.length, 0);
});

test("the release workflow publishes only after every build", () => {
  const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  const finish = workflow.slice(workflow.indexOf("  finish:"));
  assert.match(finish, /needs: \[prepare, draft, publish\]/);
  assert.match(finish, /run: node scripts\/release-draft\.mjs publish/);
  assert.match(workflow, /releaseId: \$\{\{ needs\.draft\.outputs\.release_id \}\}/);
  assert.match(workflow, /releaseDraft: true/);
});

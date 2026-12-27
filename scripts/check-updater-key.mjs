// Release の prepare ジョブで、TAURI_SIGNING_PRIVATE_KEY が plugins.updater.pubkey と対になっているか確かめる。
// 一時ファイルを Tauri CLI で署名し、その署名を公開鍵で検証する。
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauriCli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");

function decodeBase64(value, label) {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== value) {
    throw new Error(`${label} is not valid base64.`);
  }
  return bytes;
}

function decodeLines(value, label) {
  return decodeBase64(value, label).toString("utf8").split("\n");
}

function keyId(bytes) {
  return Buffer.from(bytes.subarray(2, 10)).reverse().toString("hex").toUpperCase();
}

export function decodePublicKey(pubkey) {
  const label = "plugins.updater.pubkey";
  const [, line = ""] = decodeLines(pubkey, label);
  const bytes = decodeBase64(line, label);
  if (bytes.length !== 42 || bytes.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error(`${label} is not a Tauri updater public key.`);
  }
  return bytes;
}

export function verifySignature(data, signature, pubkey) {
  const publicKey = decodePublicKey(pubkey);
  const label = "The updater signature";
  const [, line = "", commentLine = "", globalLine = ""] = decodeLines(signature, label);
  const bytes = decodeBase64(line, label);
  const globalSignature = decodeBase64(globalLine, label);
  const algorithm = bytes.subarray(0, 2).toString("latin1");
  const commentPrefix = "trusted comment: ";
  if (
    bytes.length !== 74 ||
    globalSignature.length !== 64 ||
    (algorithm !== "ED" && algorithm !== "Ed") ||
    !commentLine.startsWith(commentPrefix)
  ) {
    throw new Error(`${label} is malformed.`);
  }

  if (keyId(bytes) !== keyId(publicKey)) {
    throw new Error(
      `TAURI_SIGNING_PRIVATE_KEY (key ID ${keyId(bytes)}) does not match plugins.updater.pubkey (key ID ${keyId(publicKey)}).`,
    );
  }

  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: publicKey.subarray(10).toString("base64url") },
    format: "jwk",
  });
  const raw = bytes.subarray(10);
  const message = algorithm === "ED" ? createHash("blake2b512").update(data).digest() : data;
  const signedComment = Buffer.concat([raw, Buffer.from(commentLine.slice(commentPrefix.length))]);
  if (!verify(null, message, key, raw) || !verify(null, signedComment, key, globalSignature)) {
    throw new Error("TAURI_SIGNING_PRIVATE_KEY produced a signature that plugins.updater.pubkey cannot verify.");
  }
  return keyId(publicKey);
}

function main() {
  const configPath = process.argv[2] ? resolve(process.argv[2]) : join(root, "src-tauri", "tauri.conf.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const pubkey = config.plugins?.updater?.pubkey;
  if (typeof pubkey !== "string" || pubkey === "") {
    throw new Error("src-tauri/tauri.conf.json is missing plugins.updater.pubkey.");
  }
  decodePublicKey(pubkey);

  for (const name of ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]) {
    if (!process.env[name]) throw new Error(`Missing ${name}.`);
  }

  const dir = mkdtempSync(join(tmpdir(), "updater-key-check-"));
  try {
    const probe = join(dir, "probe.txt");
    const data = Buffer.from("QuickShot updater key check\n");
    writeFileSync(probe, data);

    const env = { ...process.env };
    delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
    const result = spawnSync(
      process.execPath,
      [tauriCli, "signer", "sign", "--app-version", config.version, probe],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `Could not sign with TAURI_SIGNING_PRIVATE_KEY. Check the key and TAURI_SIGNING_PRIVATE_KEY_PASSWORD.\n${result.stderr.trim()}`,
      );
    }

    const id = verifySignature(data, readFileSync(`${probe}.sig`, "utf8"), pubkey);
    console.log(`Updater signing key matches plugins.updater.pubkey (key ID ${id}).`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    const [first, ...rest] = String(error?.message ?? error).split("\n");
    console.error(`::error::${first}`);
    if (rest.length > 0) console.error(rest.join("\n"));
    process.exit(1);
  }
}

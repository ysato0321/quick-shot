// Release ワークフローの macOS ビルド。tauri-action の tauriScript から呼ぶ。
// Developer ID で署名して公証し、結果を確かめてから戻る。失敗すると tauri-action は公開しない。
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tauriCli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
export const intermediatePath = join(root, "scripts", "DeveloperIDG2CA.pem");

export const requiredSecrets = [
  "APPLE_CERTIFICATE",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_API_ISSUER",
  "APPLE_API_KEY",
  "APPLE_API_PRIVATE_KEY",
];

// Tauri は Apple ID 方式を優先し、APPLE_SIGNING_IDENTITY は証明書名と照合する。
// 詳細ログには security コマンドの引数がパスワードごと出る
const ignoredEnv = ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID", "APPLE_SIGNING_IDENTITY", "TAURI_CLI_VERBOSITY"];

export function parseTarget(args) {
  const [command, flag, target, ...rest] = args;
  if (command !== "build" || flag !== "--target" || !target || rest.length > 0) {
    throw new Error("Usage: build-macos-release.mjs build --target <rust-target>");
  }
  return target;
}

export function requireSecrets(env) {
  const missing = requiredSecrets.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Error(`Missing ${missing.join(", ")}.`);
}

export function normalizePrivateKey(value) {
  let key = value.replace(/\r\n?/g, "\n").trim();
  if (!key.includes("\n")) key = key.replace(/\\n/g, "\n").trim();
  if (!key.startsWith("-----BEGIN PRIVATE KEY-----") || !key.endsWith("-----END PRIVATE KEY-----")) {
    throw new Error("APPLE_API_PRIVATE_KEY must be the full contents of the App Store Connect .p8 file.");
  }
  return `${key}\n`;
}

function capture(command, args, env) {
  const result = spawnSync(command, args, {
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
  return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}`.trim() };
}

function check(command, args, env, message) {
  const result = capture(command, args, env);
  if (!result.ok) throw new Error(`${message}\n${result.output}`);
  return result;
}

export function checkNotaryAccess(env) {
  for (const tool of ["notarytool", "stapler"]) {
    check("xcrun", ["--find", tool], env, `${tool} is not available on this runner.`);
  }
  const result = capture(
    "xcrun",
    [
      "notarytool",
      "history",
      "--key",
      env.APPLE_API_KEY_PATH,
      "--key-id",
      env.APPLE_API_KEY,
      "--issuer",
      env.APPLE_API_ISSUER,
      "--output-format",
      "json",
    ],
    env,
  );
  // 履歴の中身はログに出さない
  if (!result.ok) {
    throw new Error(
      `Could not authenticate with Apple's notary service. Check APPLE_API_ISSUER, APPLE_API_KEY and APPLE_API_PRIVATE_KEY.\n${result.stderr.trim()}`,
    );
  }
  console.log("Notary service credentials are valid.");
}

// Developer ID の中間証明書が無いと codesign が証明書チェーンを作れない
export function installIntermediate(env, dir) {
  const cert = new X509Certificate(readFileSync(intermediatePath));
  const fingerprint = cert.fingerprint.replaceAll(":", "");
  const installed = () =>
    capture("security", ["find-certificate", "-a", "-Z", "-c", "Developer ID Certification Authority"], env)
      .stdout.toUpperCase()
      .includes(fingerprint);
  if (installed()) return;

  const keychain = check("security", ["default-keychain", "-d", "user"], env, "Could not find the default keychain.")
    .stdout.trim()
    .replace(/^"|"$/g, "");
  const derPath = join(dir, "DeveloperIDG2CA.cer");
  writeFileSync(derPath, cert.raw);
  const added = capture("security", ["add-certificates", "-k", keychain, derPath], env);
  if (!installed()) {
    throw new Error(`Could not install the Developer ID G2 intermediate certificate.\n${added.output}`);
  }
  console.log("Installed the Developer ID G2 intermediate certificate.");
}

export function verifyApp(app, env) {
  if (!existsSync(app)) throw new Error(`Missing app bundle ${app}.`);

  check("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], env, "The app's code signature is invalid.");

  const details = check("codesign", ["-dv", "--verbose=4", app], env, "Could not read the app's code signature.").output;
  if (!/^Authority=Developer ID Application: /m.test(details)) {
    throw new Error(`The app is not signed with a Developer ID Application certificate.\n${details}`);
  }

  // spctl は GitHub-hosted の macOS ランナーで誤って拒否することがあるので使わない
  check("xcrun", ["stapler", "validate", app], env, "The app has no valid stapled notarization ticket.");
  console.log(`${app} is signed with Developer ID and notarized.`);
}

export function buildEnv(env, keyPath) {
  const next = { ...env, APPLE_API_KEY_PATH: keyPath };
  delete next.APPLE_API_PRIVATE_KEY;
  for (const name of ignoredEnv) delete next[name];
  return next;
}

function main() {
  const target = parseTarget(process.argv.slice(2));
  requireSecrets(process.env);
  const privateKey = normalizePrivateKey(process.env.APPLE_API_PRIVATE_KEY);
  const { productName } = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));

  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "macos-release-"));
  try {
    const keyPath = join(dir, "AuthKey.p8");
    writeFileSync(keyPath, privateKey, { mode: 0o600 });
    const env = buildEnv(process.env, keyPath);

    checkNotaryAccess(env);
    installIntermediate(env, dir);

    const build = spawnSync(process.execPath, [tauriCli, "build", "--target", target], {
      cwd: root,
      env,
      stdio: "inherit",
    });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`tauri build failed with exit code ${build.status ?? build.signal}.`);

    verifyApp(join(root, "src-tauri", "target", target, "release", "bundle", "macos", `${productName}.app`), env);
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

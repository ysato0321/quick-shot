// バージョン番号の置き場所と、アプリが変わったかの判定。bump-version.mjs と check-version-bump.mjs が使う。

export const CONFIG_FILE = "src-tauri/tauri.conf.json";
const TOP_VERSION = /^(  "version":\s*")([^"]+)(")/m;

// 各ファイルでバージョンを書いている箇所。どれも、ちょうど1回だけ一致する
const VERSION_PATTERNS = {
  "package.json": [TOP_VERSION],
  "package-lock.json": [
    TOP_VERSION,
    /("packages":\s*\{\s*"":\s*\{\s*"name":\s*"quick-shot",\s*"version":\s*")([^"]+)(")/,
  ],
  "src-tauri/Cargo.toml": [/^(version\s*=\s*")([^"]+)(")/m],
  "src-tauri/Cargo.lock": [/(name = "quick-shot"\r?\nversion = ")([^"]+)(")/],
  [CONFIG_FILE]: [TOP_VERSION],
  "src-tauri/src/mcp.rs": [/("clientInfo":\s*\{\s*"name":\s*"QuickShot",\s*"version":\s*")([^"]+)(")/],
};
const BUNDLE_VERSION = /("bundleVersion"\s*:\s*")([^"]*)(")/;

export const VERSION_FILES = Object.keys(VERSION_PATTERNS);

function replaceOnce(file, text, pattern, value) {
  const count = [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].length;
  if (count !== 1) throw new Error(`${file} のバージョンの箇所を一意に特定できません（${count} 件）`);
  return text.replace(pattern, (_, before, _old, after) => `${before}${value}${after}`);
}

export function setVersion(file, text, version) {
  return VERSION_PATTERNS[file].reduce((result, pattern) => replaceOnce(file, result, pattern, version), text);
}

export function setBundleVersion(text, bundleVersion) {
  return replaceOnce(CONFIG_FILE, text, BUNDLE_VERSION, bundleVersion);
}

export function readVersions(configText) {
  const config = JSON.parse(configText);
  const version = config.version;
  const bundleVersion = config.bundle?.macOS?.bundleVersion;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    throw new Error(`${CONFIG_FILE} の version は 1.2.3 の形にしてください（現在: ${JSON.stringify(version)}）`);
  }
  if (typeof bundleVersion !== "string" || !/^[1-9]\d*$/.test(bundleVersion)) {
    throw new Error(
      `${CONFIG_FILE} の bundle.macOS.bundleVersion は 1 以上の整数の文字列にしてください（現在: ${JSON.stringify(bundleVersion)}）`,
    );
  }
  return { version, bundleVersion };
}

export function nextVersion(version, level) {
  const [major, minor, patch] = version.split(".").map(Number);
  if (level === "major") return `${major + 1}.0.0`;
  if (level === "minor") return `${major}.${minor + 1}.0`;
  if (level === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`major、minor、patch のどれかを指定してください（指定: ${level}）`);
}

export function nextBundleVersion(bundleVersion) {
  return String(BigInt(bundleVersion) + 1n);
}

// 検査や型にだけ使い、配布物に入らない依存
function isCheckOnlyPackage(name) {
  return /^(playwright(-core)?|typescript|@types\/.+|@typescript\/.+)$/.test(name);
}

function withoutCheckOnly(dependencies = {}) {
  return Object.fromEntries(Object.entries(dependencies).filter(([name]) => !isCheckOnlyPackage(name)));
}

// 配布物に関わる部分だけを、比べられる文字列にする。バージョン番号だけの違いは消える
function shippedContent(file, text) {
  if (text === null) return null;
  if (file === "package.json") {
    const { version: _version, scripts, devDependencies, ...rest } = JSON.parse(text);
    return JSON.stringify({ ...rest, build: scripts?.build, devDependencies: withoutCheckOnly(devDependencies) });
  }
  if (file === "package-lock.json") {
    const { "": _root, ...packages } = JSON.parse(text).packages;
    return JSON.stringify(
      Object.entries(packages).filter(([path]) => {
        const [, top] = /^node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path) ?? [];
        return !isCheckOnlyPackage(top ?? "");
      }),
    );
  }
  if (!VERSION_FILES.includes(file)) return text;
  const normalized = setVersion(file, text, "0.0.0");
  return file === CONFIG_FILE ? setBundleVersion(normalized, "0") : normalized;
}

function mayShip(file) {
  if (/\.test\.tsx?$/.test(file) || /(^|\/)\.gitignore$/.test(file)) return false;
  return (
    /^(src|src-tauri|public)\//.test(file) ||
    ["index.html", "package.json", "package-lock.json", "vite.config.ts", "tsconfig.json"].includes(file)
  );
}

// 配布物の作り方。変わっても配布物が変わるとは限らないので、バージョンを上げるかは PR ごとに決める
export function isReleaseTooling(file) {
  return (
    file === ".github/workflows/release.yml" ||
    /^scripts\/(build-macos-release\.mjs|check-updater-key\.mjs|release-draft\.mjs|tag-release\.sh|.+\.pem)$/.test(file)
  );
}

// readBase と readHead は、ファイルが無ければ null を返す
export function changedAppFiles(files, readBase, readHead) {
  return files.filter(
    (file) => mayShip(file) && shippedContent(file, readBase(file)) !== shippedContent(file, readHead(file)),
  );
}

// 問題が無ければ空の配列を返す
export function versionProblems({ files, readBase, readHead }) {
  const base = readVersions(readBase(CONFIG_FILE));
  const head = readVersions(readHead(CONFIG_FILE));
  const appFiles = changedAppFiles(files, readBase, readHead);
  const unchanged = head.version === base.version && head.bundleVersion === base.bundleVersion;

  if (unchanged) {
    if (appFiles.length === 0) return [];
    return [
      `アプリが変わる PR ですが、バージョンが main と同じ ${base.version} です。npm run bump:version -- <major|minor|patch> を実行してください。変わったファイル: ${appFiles.join("、")}`,
    ];
  }
  if (appFiles.length === 0 && !files.some(isReleaseTooling)) {
    return [
      `アプリが変わらない PR ではバージョンを上げません。version を ${base.version}、bundleVersion を ${base.bundleVersion} に戻してください`,
    ];
  }

  const problems = [];
  const allowed = ["major", "minor", "patch"].map((level) => nextVersion(base.version, level));
  if (!allowed.includes(head.version)) {
    problems.push(`version は main の ${base.version} の次（${allowed.join("、")}）にしてください（現在: ${head.version}）`);
  }
  const bundleVersion = nextBundleVersion(base.bundleVersion);
  if (head.bundleVersion !== bundleVersion) {
    problems.push(`bundleVersion は main より1つ進んだ ${bundleVersion} にしてください（現在: ${head.bundleVersion}）`);
  }
  return problems;
}

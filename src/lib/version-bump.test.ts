import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONFIG_FILE,
  VERSION_FILES,
  nextVersion,
  readVersions,
  setBundleVersion,
  setVersion,
  versionProblems,
} from "../../scripts/app-version.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

type Files = Record<string, string | null>;

const base: Files = Object.fromEntries(VERSION_FILES.map((file) => [file, setVersion(file, read(file), "1.2.3")]));
base[CONFIG_FILE] = setBundleVersion(base[CONFIG_FILE]!, "9");

function bumped(version = "1.3.0", bundleVersion = "10"): Files {
  const files: Files = Object.fromEntries(VERSION_FILES.map((file) => [file, setVersion(file, base[file]!, version)]));
  files[CONFIG_FILE] = setBundleVersion(files[CONFIG_FILE]!, bundleVersion);
  return files;
}

function problems(changes: Files): string[] {
  const head = { ...base, ...changes };
  return versionProblems({
    files: Object.keys(changes),
    readBase: (file: string) => base[file] ?? null,
    readHead: (file: string) => head[file] ?? null,
  });
}

function editJson(file: string, edit: (json: any) => void): Files {
  const json = JSON.parse(base[file]!);
  edit(json);
  return { [file]: `${JSON.stringify(json, null, 2)}\n` };
}

test("app changes need a version bump", () => {
  const changes: Files[] = [
    { "src/App.tsx": "changed" },
    { "public/new.svg": "added" },
    { "src-tauri/src/mcp.rs": `${base["src-tauri/src/mcp.rs"]}// changed\n` },
    editJson(CONFIG_FILE, (json) => (json.productName = "Other")),
    editJson("package.json", (json) => (json.dependencies.react = "^99.0.0")),
    editJson("package.json", (json) => (json.devDependencies.vite = "^99.0.0")),
    editJson("package.json", (json) => (json.scripts.build = "other")),
    editJson("package-lock.json", (json) => (json.packages["node_modules/react"].version = "99.0.0")),
  ];
  for (const change of changes) {
    assert.match(problems(change)[0] ?? "", /アプリが変わる PR/, Object.keys(change).join());
    assert.deepEqual(problems({ ...bumped(), "src/App.tsx": "changed" }), []);
  }
});

test("documents, tests, CI and development tools do not need a bump", () => {
  const changes: Files[] = [
    { "AGENTS.md": "changed", ".github/workflows/ci.yml": "changed", "scripts/verify-ui.mjs": "changed" },
    { "src/lib/skill.test.ts": "changed" },
    editJson("package.json", (json) => (json.scripts.extra = "node extra.mjs")),
    editJson("package.json", (json) => (json.devDependencies.playwright = "^99.0.0")),
    editJson("package-lock.json", (json) => (json.packages["node_modules/playwright"].version = "99.0.0")),
  ];
  for (const change of changes) {
    assert.deepEqual(problems(change), [], Object.keys(change).join());
    assert.match(problems({ ...bumped(), "AGENTS.md": "changed" })[0] ?? "", /アプリが変わらない PR/);
  }
});

test("changes to release tooling may bump but do not have to", () => {
  const change = { ".github/workflows/release.yml": "changed" };
  assert.deepEqual(problems(change), []);
  assert.deepEqual(problems({ ...change, ...bumped() }), []);
});

test("the bump is exactly one step from main", () => {
  const app = { "src/App.tsx": "changed" };
  for (const version of ["1.2.4", "1.3.0", "2.0.0"]) assert.deepEqual(problems({ ...app, ...bumped(version) }), []);
  for (const version of ["1.2.5", "1.3.1", "1.2.2", "1.2.3"]) {
    assert.match(problems({ ...app, ...bumped(version) }).join(), /version は main の 1\.2\.3 の次/, version);
  }
  for (const bundleVersion of ["8", "9", "11"]) {
    assert.match(problems({ ...app, ...bumped("1.3.0", bundleVersion) }).join(), /bundleVersion は/, bundleVersion);
  }
});

test("rejects malformed versions and levels", () => {
  for (const bundleVersion of ["0", "1.0.0", "abc", ""]) {
    assert.throws(() => readVersions(setBundleVersion(base[CONFIG_FILE]!, bundleVersion)), /bundleVersion/);
  }
  assert.throws(() => readVersions(setVersion(CONFIG_FILE, base[CONFIG_FILE]!, "1.2")), /version/);
  assert.throws(() => nextVersion("1.2.3", "minr"), /major、minor、patch/);
});

test("the shipped config has a valid version and bundleVersion", () => {
  readVersions(read(CONFIG_FILE));
});

test("bump:version updates every field, keeps CRLF, and counts from main when rerun", () => {
  const { scripts } = JSON.parse(read("package.json"));
  assert.equal(scripts["bump:version"], "node scripts/bump-version.mjs");
  // ビルドなどのついでに番号を進めない（#24、#27）
  assert.deepEqual(Object.keys(scripts).filter((name) => /bump/.test(scripts[name])), ["bump:version"]);

  const dir = mkdtempSync(join(tmpdir(), "bump-version-"));
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const bump = (level?: string) =>
    spawnSync(process.execPath, [join(dir, "scripts/bump-version.mjs"), ...(level ? [level] : [])], { encoding: "utf8" });
  const current = (file: string) => readFileSync(join(dir, file), "utf8");
  const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
  try {
    for (const path of ["scripts", "src-tauri/src", "docs/releases"]) mkdirSync(join(dir, path), { recursive: true });
    for (const file of ["scripts/bump-version.mjs", "scripts/app-version.mjs"]) copyFileSync(join(root, file), join(dir, file));
    for (const file of VERSION_FILES) writeFileSync(join(dir, file), crlf(base[file]!));
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");

    assert.notEqual(bump().status, 0);
    for (const file of VERSION_FILES) assert.equal(current(file), crlf(base[file]!));

    for (const [level, version] of [["minor", "1.3.0"], ["minor", "1.3.0"], ["patch", "1.2.4"]]) {
      const result = bump(level);
      assert.equal(result.status, 0, result.stderr);
      const expected = bumped(version);
      for (const file of VERSION_FILES) assert.equal(current(file), crlf(expected[file]!), file);
      assert.match(current(`docs/releases/v${version}.md`), /TODO/);
    }

    writeFileSync(join(dir, "docs/releases/v1.3.0.md"), "書いた内容\n");
    assert.equal(bump("minor").status, 0);
    assert.equal(current("docs/releases/v1.3.0.md"), "書いた内容\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CI compares pull requests with main in a required job", () => {
  const job = read(".github/workflows/ci.yml").split(/^  (?=[a-z-]+:$)/m).find((body) => body.startsWith("test:"));
  assert.ok(job, "test ジョブがありません");
  assert.match(job, /fetch-depth: 2/);
  assert.match(job, /if: github\.event_name == 'pull_request'\n\s+run: node scripts\/check-version-bump\.mjs HEAD\^1/);
});

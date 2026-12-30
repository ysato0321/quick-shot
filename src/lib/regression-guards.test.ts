import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/release.yml", ".github/workflows/stop-hook.yml"];

// upload-artifact v4.6.2。コメントは v6 だったが、実体は Node.js 20 だった（#49）
const NODE20_UPLOAD_ARTIFACT = "ea165f8d65b6e75b540449e92b4886f43607fa02";

const REQUIRED_CI_JOBS = [
  "Cargo dependency audit",
  "Rust checks",
  "Automated tests",
  "Browser UI verification",
];

type WorkflowStep = {
  file: string;
  job: string;
  name: string;
  shell: string;
  run: string;
  uses: string;
  windows: boolean;
  selfHosted: boolean;
};

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target" || entry.name === ".git") {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else found.push(path);
  }
  return found;
}

function jobBlocks(yaml: string): { id: string; body: string }[] {
  const jobsAt = yaml.search(/^jobs:\s*$/m);
  assert.notEqual(jobsAt, -1, "jobs がありません");
  const jobs = yaml.slice(jobsAt);
  const blocks: { id: string; body: string }[] = [];
  const header = /^  ([A-Za-z0-9_-]+):\s*$/gm;
  const starts: { id: string; index: number }[] = [];
  for (const match of jobs.matchAll(header)) {
    starts.push({ id: match[1], index: match.index ?? 0 });
  }
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1].index : jobs.length;
    blocks.push({ id: starts[i].id, body: jobs.slice(starts[i].index, end) });
  }
  return blocks;
}

function jobRunsOnWindows(body: string): boolean {
  return /windows-latest|windows-2022|windows-2025|\bWindows\b/.test(body);
}

function jobRunsOnSelfHosted(body: string): boolean {
  return /self-hosted/.test(body);
}

function workflowSteps(file: string): WorkflowStep[] {
  const yaml = read(file);
  const steps: WorkflowStep[] = [];
  for (const job of jobBlocks(yaml)) {
    const windows = jobRunsOnWindows(job.body);
    const selfHosted = jobRunsOnSelfHosted(job.body);
    const chunks = job.body.split(/^\s+- name: /m).slice(1);
    for (const chunk of chunks) {
      const name = chunk.split("\n", 1)[0]?.trim() ?? "";
      const shell = /^\s+shell:\s*(.+)$/m.exec(chunk)?.[1]?.trim() ?? "";
      const uses = /^\s+uses:\s*(.+)$/m.exec(chunk)?.[1]?.trim() ?? "";
      const runMatch = /^\s+run:\s*\|?\s*\n([\s\S]*?)(?=^\s+- name: |^\s+[a-z].*:|\s*$)/m.exec(chunk);
      const inlineRun = /^\s+run:\s+(.+)$/m.exec(chunk)?.[1]?.trim() ?? "";
      const run = runMatch ? runMatch[1] : inlineRun.startsWith("|") ? "" : inlineRun;
      steps.push({ file, job: job.id, name, shell, run, uses, windows, selfHosted });
    }
  }
  return steps;
}

function looksLikeBash(run: string): boolean {
  const withoutExpressions = run.replace(/\$\{\{[\s\S]*?\}\}/g, "");
  return (
    /\$[A-Za-z_][A-Za-z0-9_]*/.test(withoutExpressions) ||
    /\bset -[A-Za-z]*e/.test(withoutExpressions) ||
    /^\s*(cp|mv|rm|grep|printf|trap|shopt|cat)\b/m.test(withoutExpressions)
  );
}

function cargoPackageVersion(lock: string, name: string): string {
  const match = new RegExp(`name = "${name}"\\nversion = "([^"]+)"`).exec(lock);
  assert.ok(match, `${name} が Cargo.lock にありません`);
  return match[1];
}

test("the six version fields stay aligned", () => {
  const version = (JSON.parse(read("package.json")) as { version: string }).version;
  const lock = JSON.parse(read("package-lock.json")) as {
    version: string;
    packages: { "": { version: string } };
  };
  const cargoToml = /^version\s*=\s*"([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1];
  const tauri = (JSON.parse(read("src-tauri/tauri.conf.json")) as { version: string }).version;
  const clientInfo = /"clientInfo":\s*\{\s*"name":\s*"QuickShot",\s*"version":\s*"([^"]+)"/.exec(
    read("src-tauri/src/mcp.rs"),
  )?.[1];

  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
  assert.equal(cargoToml, version);
  assert.equal(cargoPackageVersion(read("src-tauri/Cargo.lock"), "quick-shot"), version);
  assert.equal(tauri, version);
  assert.equal(clientInfo, version);
});

test("npm test still collects every TypeScript test", () => {
  const script = (JSON.parse(read("package.json")) as { scripts: { test: string } }).scripts.test;
  assert.match(script, /src\/lib\/\*\.test\.ts/);
  const misplaced = walk(root)
    .map((path) => relative(root, path).replaceAll("\\", "/"))
    .filter((path) => path.endsWith(".test.ts") && !/^src\/lib\/[^/]+\.test\.ts$/.test(path));
  assert.deepEqual(misplaced, []);
});

test("dependency audits reject yanked packages and other warnings", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /cargo audit --deny warnings --file src-tauri\/Cargo\.lock/);
  assert.match(ci, /cargo audit --deny warnings --file verification\/mcp-tool-names\/Cargo\.lock/);
});

test("CI job names stay the required checks and Tag release waits for all of them", () => {
  const yaml = read(".github/workflows/ci.yml");
  for (const name of REQUIRED_CI_JOBS) {
    assert.match(yaml, new RegExp(`^    name: ${name}$`, "m"));
  }
  const jobs = jobBlocks(yaml);
  const tag = jobs.find((job) => job.id === "tag-release");
  assert.ok(tag, "tag-release がありません");
  const needs = /needs:\s*\[([^\]]+)\]/.exec(tag.body)?.[1] ?? "";
  const needed = needs.split(",").map((item) => item.trim());
  for (const job of jobs) {
    if (job.id === "tag-release") continue;
    assert.equal(needed.includes(job.id), true, `Tag release が ${job.id} を待っていません`);
  }
});

test("Windows workflow steps that use bash syntax set shell: bash", () => {
  const offenders = WORKFLOWS.flatMap(workflowSteps).filter(
    (step) => step.windows && step.run && looksLikeBash(step.run) && step.shell !== "bash",
  );
  assert.deepEqual(
    offenders.map((step) => `${step.file} ${step.job} ${step.name}`),
    [],
  );
});

test("release builds do not restore caches, including on the self-hosted macOS runner", () => {
  const release = read(".github/workflows/release.yml");
  assert.doesNotMatch(release, /swatinem\/rust-cache/);
  assert.doesNotMatch(release, /^\s+cache:\s*npm\s*$/m);
  const setupNode = [...release.matchAll(/uses: actions\/setup-node@[^\n]+\n([\s\S]*?)(?=\n      - name: |\n  [a-z]|\n*$)/g)];
  assert.ok(setupNode.length >= 1, "release.yml に setup-node がありません");
  for (const match of setupNode) {
    assert.match(match[1], /package-manager-cache:\s*false/);
  }

  const cachedSelfHosted = WORKFLOWS.flatMap(workflowSteps).filter(
    (step) => step.selfHosted && /swatinem\/rust-cache/.test(step.uses),
  );
  assert.deepEqual(
    cachedSelfHosted.map((step) => `${step.file} ${step.job} ${step.name}`),
    [],
  );
});

test("workflow actions are pinned to a commit and avoid the Node.js 20 upload-artifact", () => {
  for (const file of WORKFLOWS) {
    const yaml = read(file);
    for (const match of yaml.matchAll(/^\s+uses:\s*(\S+)/gm)) {
      const spec = match[1];
      assert.match(spec, /^[^@\s]+@[0-9a-f]{40}$/, `${file} の ${spec} はコミット SHA で固定されていません`);
      assert.equal(spec.endsWith(NODE20_UPLOAD_ARTIFACT), false, `${file} が Node.js 20 の upload-artifact を使っています`);
    }
  }
});

test("stdio argument field keeps the raw typed text", () => {
  const view = read("src/SettingsView.tsx");
  assert.match(view, /value=\{mcpArgsText\}/);
  assert.match(view, /setMcpArgsText\(next\)/);
  assert.match(view, /args: parseMcpArgs\(next\)/);
  assert.doesNotMatch(
    view,
    /onChange=\{\(event\) => \{[\s\S]{0,200}formatMcpArgs/,
    "引数欄の入力中に formatMcpArgs で表示を作り直しています",
  );
});

test("browser verification reads the saved Base URL instead of scanning storage text", () => {
  const script = read("scripts/verify-ui.mjs");
  assert.match(script, /saved\.baseUrl/);
  assert.doesNotMatch(script, /\.includes\(\s*["']example\.com["']\s*\)/);
  assert.match(script, /pressSequentially/);
  assert.match(script, /引数（args）/);
});

test("release workflow still refuses ad-hoc macOS signing and checks the updater key", () => {
  const release = read(".github/workflows/release.yml");
  assert.doesNotMatch(release, /APPLE_SIGNING_IDENTITY/);
  assert.match(release, /node scripts\/check-updater-key\.mjs/);
  assert.match(release, /node scripts\/build-macos-release\.mjs/);
});

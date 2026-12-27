import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

type CspPolicy = Record<string, string>;

type TauriConfig = {
  app?: {
    security?: {
      csp?: unknown;
      devCsp?: unknown;
      dangerousDisableAssetCspModification?: unknown;
    };
  };
};

const PRODUCTION_CSP: CspPolicy = {
  "default-src": "'self'",
  "script-src": "'self'",
  "style-src": "'self'",
  "img-src": "'self' data:",
  "font-src": "'self'",
  "connect-src": "'self' ipc: http://ipc.localhost",
  "object-src": "'none'",
  "base-uri": "'self'",
  "form-action": "'none'",
  "frame-src": "'none'",
};

const FORBIDDEN_CONNECT_HOSTS = [
  "api.openai.com",
  "github.com",
  "githubusercontent.com",
  "example.com",
];

function readConfig(): TauriConfig {
  return JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")) as TauriConfig;
}

function directiveSources(policy: CspPolicy, name: string): string[] {
  const value = policy[name];
  assert.equal(typeof value, "string", `${name} がありません`);
  return value.split(/\s+/).filter(Boolean);
}

function assertPolicyShape(policy: unknown, label: string): CspPolicy {
  assert.equal(typeof policy, "object", `${label} はディレクティブのオブジェクトである必要があります`);
  assert.notEqual(policy, null, `${label} が null です`);
  return policy as CspPolicy;
}

test("production CSP matches the strict desktop policy", () => {
  const security = readConfig().app?.security;
  const csp = assertPolicyShape(security?.csp, "csp");
  assert.deepEqual(csp, PRODUCTION_CSP);
});

test("production script-src stays free of inline and data sources", () => {
  const csp = assertPolicyShape(readConfig().app?.security?.csp, "csp");
  const sources = directiveSources(csp, "script-src");
  for (const banned of ["'unsafe-inline'", "'unsafe-eval'", "data:", "blob:"]) {
    assert.equal(sources.includes(banned), false, `script-src に ${banned} があります`);
  }
});

test("production connect-src allows only the app origin and Tauri IPC", () => {
  const csp = assertPolicyShape(readConfig().app?.security?.csp, "csp");
  const sources = directiveSources(csp, "connect-src");
  assert.deepEqual(sources, ["'self'", "ipc:", "http://ipc.localhost"]);
  const joined = sources.join(" ");
  for (const host of FORBIDDEN_CONNECT_HOSTS) {
    assert.equal(joined.includes(host), false, `connect-src に ${host} があります`);
  }
  assert.equal(sources.some((source) => source === "https:" || source === "http:" || source === "*"), false);
});

test("devCsp keeps Vite and HMR reachable without opening production connect-src", () => {
  const security = readConfig().app?.security;
  const devCsp = assertPolicyShape(security?.devCsp, "devCsp");
  const production = assertPolicyShape(security?.csp, "csp");
  assert.notDeepEqual(devCsp, production);

  const connect = directiveSources(devCsp, "connect-src");
  for (const required of [
    "'self'",
    "ipc:",
    "http://ipc.localhost",
    "ws://localhost:5173",
    "ws://127.0.0.1:5173",
    "ws://localhost:1421",
    "ws://127.0.0.1:1421",
  ]) {
    assert.equal(connect.includes(required), true, `devCsp の connect-src に ${required} がありません`);
  }

  const script = directiveSources(devCsp, "script-src");
  assert.equal(script.includes("'unsafe-inline'"), true);
  assert.equal(directiveSources(devCsp, "style-src").includes("'unsafe-inline'"), true);

  const joined = Object.values(devCsp).join(" ");
  for (const host of FORBIDDEN_CONNECT_HOSTS) {
    assert.equal(joined.includes(host), false, `devCsp に ${host} があります`);
  }
});

test("asset CSP modification stays at the Tauri default", () => {
  const flag = readConfig().app?.security?.dangerousDisableAssetCspModification;
  assert.equal(flag === undefined || flag === false, true);
});

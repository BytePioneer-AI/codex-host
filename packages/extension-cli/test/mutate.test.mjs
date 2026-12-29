import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundleDir = mkdtempSync(path.join(tmpdir(), "ch-ext-bundle-"));
const bundle = path.join(bundleDir, "extension-cli.mjs");
execFileSync(
  process.execPath,
  [path.join(packageRoot, "scripts", "build-release.mjs"), "--output", bundle],
  { stdio: "pipe" },
);
process.on("exit", () => rmSync(bundleDir, { recursive: true, force: true }));

function runCli(args, env, stdin = "") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bundle, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

test("mutations: confirm decline leaves state unchanged, --yes closes the full loop", async (t) => {
  const installed = new Map();
  const catalog = [
    { id: "demo", version: "1.0.0", trustTier: "official", apis: { desktop: {} } },
    { id: "broken", version: "1.0.0", trustTier: "community", apis: { web: {} } },
  ];
  let configurationRevision = 30;
  const calls = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const { method, params = {} } = JSON.parse(body);
      calls.push(method);
      response.setHeader("content-type", "application/json");
      const reply = (result) => response.end(JSON.stringify({ result }));
      const list = () => ({
        revision: calls.length,
        configuration: { revision: configurationRevision },
        extensions: [...installed.values()].map((item) => ({
          id: item.id,
          enabled: item.enabled,
          digest: "digest-" + item.id,
          activationId: "act-" + item.id,
          manifest: { version: item.version, name: { en: item.id, "zh-CN": item.id } },
        })),
      });
      if (method === "codexhost/extensions/list") return reply(list());
      if (method === "codexhost/extensions/catalog") {
        return reply({ cached: false, stale: false, extensions: catalog });
      }
      if (method === "codexhost/extensions/install") {
        const id = params.source?.id;
        const item = catalog.find((entry) => entry.id === id);
        if (!item) {
          response.statusCode = 404;
          return response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "missing" } }));
        }
        installed.set(id, { id, version: item.version, enabled: false });
        return reply({ manifest: { version: item.version }, digest: "digest-" + id });
      }
      if (method === "codexhost/extensions/enable" || method === "codexhost/extensions/disable") {
        const item = installed.get(params.id);
        if (!item) {
          response.statusCode = 404;
          return response.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "missing" } }));
        }
        if (params.expectedRevision !== configurationRevision) {
          return reply({ state: "revision-conflict" });
        }
        item.enabled = method.endsWith("enable");
        configurationRevision += 1;
        return reply({ state: "saved" });
      }
      if (method === "codexhost/extensions/uninstall") {
        installed.delete(params.id);
        return reply({ removed: true });
      }
      if (method === "codexhost/extensions/update") {
        if (params.id === "broken") {
          response.statusCode = 500;
          return response.end(JSON.stringify({ error: { code: "INSTALL_FAILED", message: "boom" } }));
        }
        return reply({ manifest: { version: "1.0.0" } });
      }
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { code: "UNKNOWN_METHOD", message: method } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const dir = mkdtempSync(path.join(tmpdir(), "ch-ext-mutate-"));
  mkdirSync(path.join(dir, "web"), { recursive: true });
  writeFileSync(path.join(dir, "web", "auth.json"), JSON.stringify({ token: "test-token" }));
  writeFileSync(path.join(dir, "web", "service.json"), JSON.stringify({ host: "127.0.0.1", port }));
  const env = { ...process.env, CODEXHOST_DATA_DIR: dir };
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    server.close();
  });

  const declined = await runCli(["extension", "install", "demo"], env, "n\n");
  assert.equal(declined.code, 4);
  assert.equal(installed.size, 0);

  const installedResult = await runCli(["extension", "install", "demo", "--yes"], env);
  assert.equal(installedResult.code, 0);
  assert.equal(installed.get("demo").enabled, false);

  const enabled = await runCli(["extension", "enable", "demo", "--yes"], env);
  assert.equal(enabled.code, 0);
  assert.equal(installed.get("demo").enabled, true);

  const disabled = await runCli(["extension", "disable", "demo", "--yes"], env);
  assert.equal(disabled.code, 0);
  assert.equal(installed.get("demo").enabled, false);

  const idempotent = await runCli(["extension", "install", "demo", "--yes"], env);
  assert.equal(idempotent.code, 0);
  assert.match(idempotent.stdout, /no-op/);

  const unknown = await runCli(["extension", "install", "not-in-catalog", "--yes"], env);
  assert.equal(unknown.code, 3);

  const oldVersion = await runCli(["extension", "install", "demo@0.1.0", "--yes"], env);
  assert.equal(oldVersion.code, 3);

  const uninstalled = await runCli(["extension", "uninstall", "demo", "--yes"], env);
  assert.equal(uninstalled.code, 0);
  assert.equal(installed.size, 0);

  const auditFile = path.join(dir, "logs", "extension-cli-audit.jsonl");
  const audit = readFileSync(auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(audit.some((entry) => entry.code === "CONFIRM_DECLINED" && entry.ok === false));
  assert.ok(audit.every((entry) => !JSON.stringify(entry).includes("test-token")));
});

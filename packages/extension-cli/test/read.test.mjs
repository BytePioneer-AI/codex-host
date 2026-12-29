import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CliError } from "../src/core.mjs";
import { run } from "../src/index.mjs";
import { runRead } from "../src/read.mjs";

const state = {
  meta: {
    installedRevision: 6,
    configurationRevision: 30,
    catalogCached: false,
    catalogStale: false,
  },
  extensions: [
    {
      id: "alpha",
      name: { en: "Alpha", "zh-CN": "阿尔法" },
      description: { en: "sidebar helper", "zh-CN": "侧栏助手" },
      version: "1.0.0",
      latestVersion: "1.2.0",
      updateAvailable: true,
      installed: true,
      enabled: true,
      trustTier: "official",
      categories: ["interface"],
      entryPoints: ["desktop"],
      hasBackend: false,
      repository: "https://example.invalid/alpha",
    },
    {
      id: "beta",
      name: { en: "Beta", "zh-CN": "贝塔" },
      description: { en: "analytics", "zh-CN": "统计" },
      version: "2.0.0",
      latestVersion: "2.0.0",
      updateAvailable: false,
      installed: false,
      enabled: false,
      trustTier: "community",
      categories: ["analytics"],
      entryPoints: ["web"],
      hasBackend: false,
      repository: "https://example.invalid/beta",
    },
    {
      id: "gamma",
      name: { en: "Gamma", "zh-CN": "伽马" },
      description: { en: "disabled tool", "zh-CN": "已停用工具" },
      version: "3.0.0",
      latestVersion: "3.0.0",
      updateAvailable: false,
      installed: true,
      enabled: false,
      trustTier: "official",
      categories: ["tools"],
      entryPoints: ["desktop"],
      hasBackend: false,
      repository: "https://example.invalid/gamma",
    },
    {
      id: "delta",
      name: { en: "Delta", "zh-CN": "德尔塔" },
      description: { en: "not installed analytics", "zh-CN": "未安装统计" },
      version: "4.0.0",
      latestVersion: "4.1.0",
      updateAvailable: true,
      installed: false,
      enabled: false,
      trustTier: "community",
      categories: ["analytics"],
      entryPoints: ["web"],
      hasBackend: false,
      repository: "https://example.invalid/delta",
    },
  ],
};

const flags = {
  json: true,
  yes: false,
  installed: false,
  enabled: false,
  disabled: false,
  all: false,
};

async function capture(runCommand) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.join(" "));
  };
  try {
    const code = await runCommand();
    return { code, stdout: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

function outputIds(stdout) {
  return JSON.parse(stdout).extensions.map((row) => row.id);
}

test("runRead filters list by installed and enabled", async () => {
  const installed = await capture(() =>
    runRead("list", [], { ...flags, installed: true }, undefined, state),
  );
  assert.equal(installed.code, 0);
  assert.deepEqual(outputIds(installed.stdout), ["alpha", "gamma"]);

  const enabled = await capture(() =>
    runRead("list", [], { ...flags, enabled: true }, undefined, state),
  );
  assert.equal(enabled.code, 0);
  assert.deepEqual(outputIds(enabled.stdout), ["alpha"]);

  const disabled = await capture(() =>
    runRead("list", [], { ...flags, disabled: true }, undefined, state),
  );
  assert.equal(disabled.code, 0);
  assert.deepEqual(outputIds(disabled.stdout), ["gamma"]);
});

test("runRead search matches bilingual fields and category", async () => {
  const chinese = await capture(() => runRead("search", ["侧栏"], flags, undefined, state));
  assert.equal(chinese.code, 0);
  assert.deepEqual(outputIds(chinese.stdout), ["alpha"]);

  const category = await capture(() =>
    runRead("search", ["example.invalid"], flags, "analytics", state),
  );
  assert.equal(category.code, 0);
  assert.deepEqual(outputIds(category.stdout), ["beta", "delta"]);

  await assert.rejects(
    () => runRead("search", [], flags, undefined, state),
    (err) => err instanceof CliError && err.code === "INVALID_ARGUMENT" && err.exitCode === 2,
  );
});

test("runRead info returns the matching extension and NOT_FOUND for unknown ids", async () => {
  const info = await capture(() => runRead("info", ["alpha"], flags, undefined, state));
  assert.equal(info.code, 0);
  assert.equal(JSON.parse(info.stdout).extension.id, "alpha");

  await assert.rejects(
    () => runRead("info", ["missing"], flags, undefined, state),
    (err) => err instanceof CliError && err.code === "NOT_FOUND" && err.exitCode === 3,
  );
});

test("runRead outdated reports only installed updatable extensions", async () => {
  const result = await capture(() => runRead("outdated", [], flags, undefined, state));
  assert.equal(result.code, 0);
  assert.deepEqual(outputIds(result.stdout), ["alpha"]);
});

test("run rejects unknown commands and missing arguments before contacting Host", async () => {
  await assert.rejects(
    () => run(["extension", "typo", "--json"]),
    (err) => err instanceof CliError && err.code === "UNKNOWN_COMMAND" && err.exitCode === 2,
  );
  await assert.rejects(
    () => run(["extension", "search", "--json"]),
    (err) => err instanceof CliError && err.code === "INVALID_ARGUMENT" && err.exitCode === 2,
  );
  await assert.rejects(
    () => run(["extension", "info", "--json"]),
    (err) => err instanceof CliError && err.code === "INVALID_ARGUMENT" && err.exitCode === 2,
  );
});

test("list --installed succeeds when the catalog is unavailable and no cache exists", async (t) => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const { method } = JSON.parse(body);
      response.setHeader("content-type", "application/json");
      if (method === "codexhost/extensions/list") {
        response.end(
          JSON.stringify({
            result: {
              revision: 8,
              extensions: [{ id: "demo", enabled: true, manifest: { version: "1.0.0" } }],
            },
          }),
        );
      } else {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: { code: "INTERNAL", message: "catalog offline" } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(path.join(tmpdir(), "ch-ext-cli-offline-"));
  mkdirSync(path.join(dir, "web"), { recursive: true });
  writeFileSync(path.join(dir, "web", "auth.json"), JSON.stringify({ token: "test-token" }));
  writeFileSync(
    path.join(dir, "web", "service.json"),
    JSON.stringify({ host: "127.0.0.1", port: server.address().port }),
  );
  process.env.CODEXHOST_DATA_DIR = dir;
  t.after(() => {
    delete process.env.CODEXHOST_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
    server.close();
  });

  const result = await capture(() => run(["extension", "list", "--installed", "--json"]));
  assert.equal(result.code, 0);
  assert.deepEqual(outputIds(result.stdout), ["demo"]);

  await assert.rejects(
    () => run(["extension", "search", "demo", "--json"]),
    (err) => err instanceof CliError && err.code === "CATALOG_UNAVAILABLE" && err.exitCode === 1,
  );
});

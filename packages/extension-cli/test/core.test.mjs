import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CliError,
  compareVersions,
  dataDirs,
  hostRpc,
  loadState,
  parseArgs,
  usage,
} from "../src/core.mjs";

test("parseArgs handles aliases, filters, and categories", () => {
  const parsed = parseArgs([
    "plugin",
    "search",
    "sidebar",
    "--category",
    "interface",
    "--json",
  ]);
  assert.equal(parsed.command, "search");
  assert.deepEqual(parsed.positionals, ["sidebar"]);
  assert.equal(parsed.category, "interface");
  assert.equal(parsed.flags.json, true);
});

test("parseArgs rejects invalid category and conflicting filters", () => {
  assert.throws(
    () => parseArgs(["extension", "search", "x", "--category", "bogus"]),
    (err) => err instanceof CliError && err.code === "INVALID_CATEGORY" && err.exitCode === 2,
  );
  assert.throws(
    () => parseArgs(["extension", "list", "--enabled", "--disabled"]),
    (err) => err instanceof CliError && err.exitCode === 2,
  );
});

test("compareVersions handles semver and prerelease", () => {
  assert.ok(compareVersions("1.2.0", "1.1.9") > 0);
  assert.ok(compareVersions("1.0.0-rc.1", "1.0.0") < 0);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
});

test("usage exposes read-only commands in PR-1", () => {
  const text = usage({ mutations: false });
  assert.match(text, /codexhost extension list/);
  assert.match(text, /codexhost extension outdated/);
  assert.doesNotMatch(text, /codexhost extension install/);
});

test("hostRpc and loadState use the Web UI JSON-RPC channel", async (t) => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      assert.equal(request.headers.authorization, "Bearer test-token");
      const { method } = JSON.parse(body);
      response.setHeader("content-type", "application/json");
      if (method === "codexhost/extensions/list") {
        response.end(JSON.stringify({
          result: {
            revision: 6,
            configuration: { revision: 30 },
            extensions: [{ id: "demo", enabled: true, manifest: { version: "1.0.0" } }],
          },
        }));
      } else if (method === "codexhost/extensions/catalog") {
        response.end(JSON.stringify({
          result: {
            cached: true,
            stale: false,
            catalogUrl: "https://example.invalid/catalog.v2.json",
            extensions: [{ id: "demo", version: "1.1.0", trustTier: "official", apis: { web: {} } }],
          },
        }));
      } else {
        response.end(JSON.stringify({ result: {} }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const dir = mkdtempSync(path.join(tmpdir(), "ch-ext-cli-"));
  mkdirSync(path.join(dir, "web"), { recursive: true });
  writeFileSync(path.join(dir, "web", "auth.json"), JSON.stringify({ token: "test-token" }));
  writeFileSync(path.join(dir, "web", "service.json"), JSON.stringify({ host: "127.0.0.1", port }));
  process.env.CODEXHOST_DATA_DIR = dir;
  t.after(() => {
    delete process.env.CODEXHOST_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
    server.close();
  });

  assert.ok(dataDirs().includes(dir));
  const state = await loadState();
  assert.equal(state.extensions.length, 1);
  assert.equal(state.extensions[0].updateAvailable, true);
  assert.equal(state.extensions[0].enabled, true);
  assert.equal(state.meta.configurationRevision, 30);
  assert.equal(state.meta.catalogCached, true);
});

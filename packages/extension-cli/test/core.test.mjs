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
  rpcUrl,
  usage,
} from "../src/core.mjs";

test("parseArgs handles aliases, filters, and categories", () => {
  const parsed = parseArgs(["plugin", "search", "sidebar", "--category", "interface", "--json"]);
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

test("compareVersions matches Host semver rules", () => {
  assert.ok(compareVersions("1.2.0", "1.1.9") > 0);
  assert.ok(compareVersions("1.0.0-rc.1", "1.0.0") < 0);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0+build.1", "1.0.0"), 0);
  assert.ok(compareVersions("v1.10.0", "v1.9.0") > 0);
  assert.ok(compareVersions("1.10", "1.9") > 0);
  assert.ok(compareVersions("1.0.0-beta.10", "1.0.0-beta.2") > 0);
  assert.equal(compareVersions("1.0.0", "not-semver"), 0);
});

test("rpcUrl prefers ready files, defaults host and port separately, and brackets IPv6", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ch-ext-cli-rpc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "web"), { recursive: true });

  writeFileSync(path.join(dir, "web", "service.json"), JSON.stringify({ port: 14400 }));
  assert.equal(rpcUrl(dir), "http://127.0.0.1:14400/api/ch/v1/rpc");

  writeFileSync(
    path.join(dir, "web", "service.json"),
    JSON.stringify({ host: "::1", port: 14400 }),
  );
  assert.equal(rpcUrl(dir), "http://[::1]:14400/api/ch/v1/rpc");

  writeFileSync(path.join(dir, "web", "service.json"), JSON.stringify({ host: "::", port: 14400 }));
  assert.equal(rpcUrl(dir), "http://[::1]:14400/api/ch/v1/rpc");

  writeFileSync(
    path.join(dir, "web-service-ready.json"),
    JSON.stringify({ address: "http://127.0.0.1:24400/" }),
  );
  assert.equal(rpcUrl(dir), "http://127.0.0.1:24400/api/ch/v1/rpc");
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
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      assert.equal(request.headers.authorization, "Bearer test-token");
      const { method } = JSON.parse(body);
      response.setHeader("content-type", "application/json");
      if (method === "codexhost/extensions/list") {
        response.end(
          JSON.stringify({
            result: {
              revision: 6,
              configuration: { revision: 30 },
              extensions: [{ id: "demo", enabled: true, manifest: { version: "1.0.0" } }],
            },
          }),
        );
      } else if (method === "codexhost/extensions/catalog") {
        response.end(
          JSON.stringify({
            result: {
              cached: true,
              stale: false,
              catalogUrl: "https://example.invalid/catalog.v2.json",
              extensions: [
                { id: "demo", version: "1.1.0", trustTier: "official", apis: { web: {} } },
              ],
            },
          }),
        );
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

test("loadState keeps fetchedAt when falling back to the disk catalog cache", async (t) => {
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
              revision: 7,
              configuration: { revision: 31 },
              extensions: [{ id: "cached", enabled: true, manifest: { version: "1.0.0" } }],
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
  const port = server.address().port;
  const dir = mkdtempSync(path.join(tmpdir(), "ch-ext-cli-cache-"));
  const fetchedAt = "2026-01-02T03:04:05.000Z";
  mkdirSync(path.join(dir, "web"), { recursive: true });
  mkdirSync(path.join(dir, "cache"), { recursive: true });
  writeFileSync(path.join(dir, "web", "auth.json"), JSON.stringify({ token: "test-token" }));
  writeFileSync(path.join(dir, "web", "service.json"), JSON.stringify({ port }));
  writeFileSync(
    path.join(dir, "cache", "host-extension-catalog.v2.json"),
    JSON.stringify({
      schemaVersion: 2,
      generatedAt: fetchedAt,
      fetchedAt,
      catalogUrl: "https://example.invalid/catalog.v2.json",
      extensions: [{ id: "cached", version: "1.1.0" }],
    }),
  );
  process.env.CODEXHOST_DATA_DIR = dir;
  t.after(() => {
    delete process.env.CODEXHOST_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
    server.close();
  });

  const state = await loadState();
  assert.equal(state.catalogOk, true);
  assert.equal(state.meta.catalogSource, "local-cache");
  assert.equal(state.meta.catalogFetchedAt, fetchedAt);
  assert.deepEqual(
    state.extensions.map((row) => [row.id, row.updateAvailable]),
    [["cached", true]],
  );
});

test("hostRpc preserves the Host error code and message on read-only failures", async (t) => {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      response.statusCode = 500;
      response.end(
        JSON.stringify({
          error: { code: "REVISION_CHANGED", message: "catalog revision changed" },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(path.join(tmpdir(), "ch-ext-cli-error-"));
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

  await assert.rejects(
    () => hostRpc("codexhost/extensions/catalog", {}),
    (err) =>
      err instanceof CliError &&
      err.code === "REVISION_CHANGED" &&
      err.message === "catalog revision changed",
  );
});

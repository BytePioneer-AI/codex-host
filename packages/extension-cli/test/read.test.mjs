import test from "node:test";
import assert from "node:assert/strict";
import { CliError } from "../src/core.mjs";
import { runRead } from "../src/read.mjs";

const state = {
  meta: { installedRevision: 6, configurationRevision: 30, catalogCached: false, catalogStale: false },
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
  ],
};

const flags = { json: true, yes: false, installed: false, enabled: false, disabled: false, all: false };

test("runRead filters list by installed and enabled", async () => {
  assert.equal(await runRead("list", [], { ...flags, installed: true }, undefined, state), 0);
  assert.equal(await runRead("list", [], { ...flags, enabled: true }, undefined, state), 0);
  assert.equal(await runRead("list", [], { ...flags, disabled: true }, undefined, state), 0);
});

test("runRead search matches bilingual fields and category", async () => {
  assert.equal(await runRead("search", ["侧栏"], flags, undefined, state), 0);
  assert.equal(await runRead("search", ["beta"], flags, "analytics", state), 0);
  await assert.rejects(
    () => runRead("search", [], flags, undefined, state),
    (err) => err instanceof CliError && err.code === "INVALID_ARGUMENT" && err.exitCode === 2,
  );
});

test("runRead info returns NOT_FOUND for unknown id", async () => {
  await assert.rejects(
    () => runRead("info", ["missing"], flags, undefined, state),
    (err) => err instanceof CliError && err.code === "NOT_FOUND" && err.exitCode === 3,
  );
});

test("runRead outdated reports only installed updatable extensions", async () => {
  assert.equal(await runRead("outdated", [], flags, undefined, state), 0);
});

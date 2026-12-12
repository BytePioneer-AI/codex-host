import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { defaultWebDataDirectory, resolveWebBundledPluginSource } from "../src/data-paths.ts";

it("defaults to the Web subdirectory of the Host data root", () => {
  assert.equal(defaultWebDataDirectory(), join(homedir(), ".codexhost", "web"));
  assert.equal(defaultWebDataDirectory("custom-host"), resolve("custom-host", "web"));
});

it("resolves bundled plugin source from CLI flags without inheriting user plugin env vars", () => {
  const defaultRoot = resolve("bundled-plugins");
  assert.equal(resolveWebBundledPluginSource({}, defaultRoot), defaultRoot);
  assert.equal(
    resolveWebBundledPluginSource({ adapters: "custom-adapters" }, defaultRoot),
    resolve("custom-adapters"),
  );
  assert.equal(
    resolveWebBundledPluginSource(
      { "ch-plugins": "explicit-plugins", adapters: "custom-adapters" },
      defaultRoot,
    ),
    resolve("explicit-plugins"),
  );
});

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  readHarnessDisplayEntries,
  withHarnessDisplayOrder,
} from "../src/harness-display-order.ts";

it("reads Desktop order without writing it and preserves model defaults and failures", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "harness-display-order-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "harness-display-settings-v1.json");
  const original = JSON.stringify([
    { agent: "grok", section: "main" },
    { agent: "pi", section: "auto" },
    { agent: "claude-code", section: "auto" },
  ]);
  writeFileSync(path, original);
  const selection = { provider: "claude-code", model: "original-default" };
  const failure = { id: "pi", name: "Pi", message: "Authentication required" };
  const result = withHarnessDisplayOrder(
    {
      default: selection,
      groups: [
        { id: "claude-code", name: "Claude Code", models: [] },
        { id: "codex", name: "Codex", models: [] },
        { id: "grok", name: "Grok", models: [] },
      ],
      failures: [failure],
    },
    await readHarnessDisplayEntries(directory),
  );
  assert.deepEqual(result.harnessOrder, ["codex", "grok", "pi", "claude-code"]);
  assert.deepEqual(
    result.groups.map((item) => item.id),
    ["codex", "grok", "claude-code"],
  );
  assert.equal(result.default, selection);
  assert.equal(result.failures[0], failure);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.deepEqual(await readHarnessDisplayEntries(join(directory, "missing")), []);
});

it("classifies uninstalled and user-folded Harnesses into moreHarnesses matching Desktop rules", () => {
  const result = withHarnessDisplayOrder(
    {
      groups: [
        { id: "codex", name: "Codex", models: [] },
        { id: "claude-code", name: "Claude Code", models: [] },
        { id: "pi", name: "Pi", models: [] },
      ],
      failures: [{ id: "cursor-cli", name: "Cursor CLI", message: "Auth error" }],
      notInstalled: [
        { id: "devin", name: "Devin", installUrl: "https://example.com/devin" },
        { id: "codebuddy", name: "CodeBuddy" },
      ],
    },
    [
      { agent: "claude-code", section: "main" },
      { agent: "pi", section: "more" },
      { agent: "devin", section: "main" },
    ],
  );
  assert.deepEqual(result.moreHarnesses, ["pi", "codebuddy"]);
  assert.deepEqual(
    result.notInstalled?.map((item) => item.id),
    ["devin", "codebuddy"],
  );
  assert.ok(result.harnessOrder.includes("codebuddy"));
});

it("respects custom Codex order, folded Codex in More, and uninstalled Codex", () => {
  const reordered = withHarnessDisplayOrder(
    {
      groups: [
        { id: "codex", name: "Codex", models: [] },
        { id: "claude-code", name: "Claude Code", models: [] },
        { id: "pi", name: "Pi", models: [] },
      ],
      failures: [],
    },
    [
      { agent: "claude-code", section: "main" },
      { agent: "codex", section: "main" },
      { agent: "pi", section: "more" },
    ],
  );
  assert.deepEqual(reordered.harnessOrder, ["claude-code", "codex", "pi"]);
  assert.deepEqual(
    reordered.groups.map((item) => item.id),
    ["claude-code", "codex", "pi"],
  );
  assert.deepEqual(reordered.moreHarnesses, ["pi"]);

  const folded = withHarnessDisplayOrder(
    {
      groups: [
        { id: "codex", name: "Codex", models: [] },
        { id: "claude-code", name: "Claude Code", models: [] },
      ],
      failures: [],
      notInstalled: [{ id: "devin", name: "Devin" }],
    },
    [
      { agent: "claude-code", section: "main" },
      { agent: "codex", section: "more" },
    ],
  );
  assert.deepEqual(folded.harnessOrder, ["claude-code", "devin", "codex"]);
  assert.deepEqual(folded.moreHarnesses, ["codex", "devin"]);

  const missingCodex = withHarnessDisplayOrder({
    groups: [{ id: "claude-code", name: "Claude Code", models: [] }],
    failures: [],
    notInstalled: [{ id: "codex", name: "Codex" }],
  });
  assert.deepEqual(missingCodex.moreHarnesses, ["codex"]);
});

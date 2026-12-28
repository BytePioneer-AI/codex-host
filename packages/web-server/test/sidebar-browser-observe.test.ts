import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page } from "playwright-core";

import {
  MAX_COMPACT_NODE_TEXT_CHARS,
  captureSidebarBrowserSnapshot,
} from "../src/sidebar-browser-observe.ts";

describe("SidebarBrowser snapshot observation", () => {
  it("truncates oversized single-node text to <= 240 chars in compact snapshot while keeping snap-rN.txt lossless", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-observe-"));
    try {
      const entries = Array.from({ length: 240 }, (_, i) => ({
        id: `item-${String(i).padStart(3, "0")}`,
        endpoint: `/api/v1/orders/${i}`,
        description: "API schema payload example with verbose metadata fields",
      }));
      const hugeJson = JSON.stringify({ openapi: "3.1.0", items: entries }, null, 2);
      assert.ok(Buffer.byteLength(hugeJson, "utf8") > 15 * 1024, "Fixture JSON must exceed 15 KB");

      const fakePage = {
        ariaSnapshotJSON: async () => ({
          role: "document",
          name: "API Explorer",
          children: [
            {
              role: "table",
              children: [
                {
                  role: "row",
                  children: [
                    {
                      role: "cell",
                      name: hugeJson,
                    },
                    {
                      role: "cell",
                      children: [hugeJson],
                    },
                  ],
                },
              ],
            },
            {
              role: "text",
              text: hugeJson,
            },
            {
              role: "button",
              name: "Execute Request",
              ref: "e2",
            },
            {
              role: "button",
              name: "",
              ref: "e3",
            },
          ],
        }),
        evaluate: async () => ({ hasVisibleModal: false, names: [] }),
        getByRef: (ref: string) => ({
          evaluate: async () => (ref === "e3" ? "testid=run-btn" : ""),
        }),
      } as unknown as Page;

      const result = await captureSidebarBrowserSnapshot({
        page: fakePage,
        displayUrl: "http://127.0.0.1:8080/docs",
        artifactsDirectory: dir,
        previous: undefined,
      });

      assert.equal(result.rev, "r1");
      assert.equal(result.snapshot.mode, "full");
      assert.equal(result.snapshot.truncated, false);
      assert.ok(Buffer.byteLength(result.snapshot.text, "utf8") < 12 * 1024);

      const lines = result.snapshot.text.split("\n");
      const cellNameLine = lines.find((line) => line.trim().startsWith("- cell "));
      assert.ok(cellNameLine, `Expected compact cell line in:\n${result.snapshot.text}`);
      const cellNameMatch = /^- cell ("(?:[^"\\]|\\.)*")$/u.exec(cellNameLine.trim());
      assert.ok(cellNameMatch?.[1], `Expected quoted cell name in line: ${cellNameLine}`);
      const cellNameValue = JSON.parse(cellNameMatch[1]) as string;
      assert.ok(
        cellNameValue.length <= MAX_COMPACT_NODE_TEXT_CHARS,
        `Expected cell text <= ${MAX_COMPACT_NODE_TEXT_CHARS} chars, got ${cellNameValue.length}`,
      );
      assert.ok(cellNameValue.endsWith("…"), "Oversized cell text must end with ellipsis");
      assert.ok(!cellNameValue.includes("\n"), "Compact cell text must be single-line cleaned");

      const textLines = lines.filter((line) => line.trim().startsWith("- text: "));
      assert.equal(textLines.length, 2);
      for (const textLine of textLines) {
        const match = /^- text: ("(?:[^"\\]|\\.)*")$/u.exec(textLine.trim());
        assert.ok(match?.[1], `Expected quoted text line: ${textLine}`);
        const value = JSON.parse(match[1]) as string;
        assert.ok(value.length <= MAX_COMPACT_NODE_TEXT_CHARS);
        assert.ok(value.endsWith("…"));
        assert.ok(!value.includes("\n"));
      }

      // Interactive elements after the 15 KB cell remain intact with role, ref, and hint.
      assert.ok(
        result.snapshot.text.includes('- button "Execute Request" [ref=e2]'),
        `Expected trailing button ref preserved:\n${result.snapshot.text}`,
      );
      assert.ok(
        result.snapshot.text.includes("- button [ref=e3] [hint: testid=run-btn]"),
        `Expected trailing unnamed button ref & hint preserved:\n${result.snapshot.text}`,
      );

      // Persisted snap-r1.txt keeps the complete, lossless 15 KB JSON text.
      assert.ok(result.snapshot.file, "Expected full snapshot file path");
      const persisted = await readFile(result.snapshot.file, "utf8");
      assert.ok(
        persisted.includes(JSON.stringify(hugeJson)),
        "Persisted snap-r1.txt must preserve the full lossless 15 KB JSON text",
      );
      assert.ok(persisted.includes("item-239"), "Persisted snap-r1.txt must include tail items");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("batches same-frame control hint probes via locator.or().elementHandles() per frame and skips modal eval without dialogs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-observe-batch-"));
    try {
      const hintByRef: Record<string, string> = {
        e2: "testid=row-1-edit",
        e4: "testid=icon-close",
        e5: "testid=row-2-edit",
        f1e1: "testid=frame-ok",
        f1e2: "testid=frame-cancel",
      };
      const batchCalls: Array<readonly string[]> = [];
      let disposedCount = 0;
      let pageEvaluateCalls = 0;

      const makeBatchLocator = (refs: readonly string[]) => ({
        or: (other: { readonly __refs: readonly string[] }) =>
          makeBatchLocator([...refs, ...other.__refs]),
        elementHandles: async () => {
          batchCalls.push(refs);
          return refs.map((ref) => ({
            __ref: ref,
            evaluate: async (
              _fn: unknown,
              payload: {
                readonly elements: ReadonlyArray<{ __ref: string }>;
                readonly expectedCount: number;
              },
            ) => {
              assert.equal(payload.expectedCount, refs.length);
              return { ok: true, hints: payload.elements.map((el) => hintByRef[el.__ref] ?? "") };
            },
            dispose: async () => {
              disposedCount += 1;
            },
          }));
        },
        __refs: refs,
      });

      const fakePage = {
        ariaSnapshotJSON: async () => ({
          role: "document",
          name: "Dashboard",
          children: [
            { role: "button", name: "Edit", ref: "e2" },
            { role: "button", name: "", ref: "e4" },
            { role: "button", name: "Edit", ref: "e5" },
            {
              role: "iframe",
              ref: "e6",
              children: [
                { role: "button", name: "", ref: "f1e1" },
                { role: "button", name: "", ref: "f1e2" },
              ],
            },
          ],
        }),
        evaluate: async () => {
          pageEvaluateCalls += 1;
          return { hasVisibleModal: false, names: [] };
        },
        getByRef: (ref: string) => makeBatchLocator([ref]),
      } as unknown as Page;

      const result = await captureSidebarBrowserSnapshot({
        page: fakePage,
        displayUrl: "http://127.0.0.1:8080/dashboard",
        artifactsDirectory: dir,
        previous: undefined,
      });

      // No dialog node exists in the ARIA tree -> skip detectVisibleModal IPC.
      assert.equal(pageEvaluateCalls, 0);

      // Strictly 1 batched elementHandles + evaluate call per frame (2 total instead of 5).
      assert.equal(batchCalls.length, 2);
      assert.deepEqual(batchCalls, [
        ["e2", "e4", "e5"],
        ["f1e1", "f1e2"],
      ]);
      assert.equal(disposedCount, 5);

      assert.ok(
        result.snapshot.text.includes('- button "Edit" [ref=e2] [hint: testid=row-1-edit]'),
      );
      assert.ok(result.snapshot.text.includes("- button [ref=e4] [hint: testid=icon-close]"));
      assert.ok(
        result.snapshot.text.includes('- button "Edit" [ref=e5] [hint: testid=row-2-edit]'),
      );
      assert.ok(result.snapshot.text.includes("- button [ref=f1e1] [hint: testid=frame-ok]"));
      assert.ok(result.snapshot.text.includes("- button [ref=f1e2] [hint: testid=frame-cancel]"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to per-ref probing when batched DOM order/attachment check returns ok=false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-observe-fallback-"));
    try {
      const calls: Array<readonly string[]> = [];
      const makeFallbackLocator = (refs: readonly string[]) => ({
        or: (other: { readonly __refs: readonly string[] }) =>
          makeFallbackLocator([...refs, ...other.__refs]),
        elementHandles: async () => {
          calls.push(refs);
          if (refs.length === 1 && refs[0] === "e3") {
            return [];
          }
          return refs.map((ref) => ({
            __ref: ref,
            evaluate: async (_fn: unknown, payload: { readonly expectedCount: number }) => {
              if (payload.expectedCount > 1) {
                // Simulate aria-owns / Shadow DOM / detached element rejecting batch attribution.
                return { ok: false, hints: [] };
              }
              return {
                ok: true,
                hints: [ref === "e2" ? "testid=survived-a" : "testid=survived-c"],
              };
            },
            dispose: async () => undefined,
          }));
        },
        __refs: refs,
      });

      const fakePage = {
        ariaSnapshotJSON: async () => ({
          role: "document",
          children: [
            { role: "button", name: "", ref: "e2" },
            { role: "button", name: "", ref: "e3" },
            { role: "button", name: "", ref: "e4" },
          ],
        }),
        evaluate: async () => ({ hasVisibleModal: false, names: [] }),
        getByRef: (ref: string) => makeFallbackLocator([ref]),
      } as unknown as Page;

      const result = await captureSidebarBrowserSnapshot({
        page: fakePage,
        displayUrl: "http://127.0.0.1:8080/shadow",
        artifactsDirectory: dir,
        previous: undefined,
      });

      assert.deepEqual(calls, [["e2", "e3", "e4"], ["e2"], ["e3"], ["e4"]]);
      assert.ok(result.snapshot.text.includes("- button [ref=e2] [hint: testid=survived-a]"));
      assert.ok(result.snapshot.text.includes("- button [ref=e3]"));
      assert.ok(!result.snapshot.text.includes("[ref=e3] [hint:"));
      assert.ok(result.snapshot.text.includes("- button [ref=e4] [hint: testid=survived-c]"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

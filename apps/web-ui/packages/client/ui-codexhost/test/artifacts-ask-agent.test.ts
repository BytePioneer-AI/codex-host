import { describe, expect, it, vi } from "vitest";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  ArtifactsStore,
  resolveAvailableAskTargets,
  resolveDefaultAskTarget,
  type AskAgentDispatchRequest,
  type AskAgentTargetContext,
} from "../src/client/artifacts/artifacts-store.ts";

const SAMPLE_SUMMARY: ArtifactSummary = {
  id: "art_01JXYZ1234567890ABCDEFGHJK",
  kind: "document",
  title: "Architecture Spec",
  excerpt: "Layered boundaries",
  entryPath: "document.md",
  projectPath: "/Users/dev/work/codex-host",
  originThreadId: "thr_origin_42",
  originRoomId: null,
  sourceUiCardId: null,
  workspaceSyncPath: null,
  headVersion: 3,
  fileCount: 1,
  totalBytes: 2048,
  createdAt: "2026-12-28T00:00:00.000Z",
  updatedAt: "2026-12-28T01:00:00.000Z",
  deletedAt: null,
};

describe("Wave 4C Ask Agent direct-send bridge", () => {
  it("dispatches ask-agent requests through registered handler and returns unavailable when unregistered, empty, or failing", async () => {
    const store = new ArtifactsStore();

    // Unregistered default
    expect(
      await store.dispatchAskAgent({
        target: "current",
        prompt: "Summarize this artifact",
      }),
    ).toBe("unavailable");

    const received: AskAgentDispatchRequest[] = [];
    const dispose = store.setAskAgentHandler(async (req) => {
      received.push(req);
      if (req.target === "origin") return "sent_origin";
      if (req.target === "current") return "sent_current";
      return "started_new";
    });

    // Empty / whitespace-only prompt is rejected before invoking handler
    expect(
      await store.dispatchAskAgent({
        target: "current",
        prompt: "   \n  ",
      }),
    ).toBe("unavailable");
    expect(received).toHaveLength(0);

    // Dispatches cleanly across all three targets
    expect(
      await store.dispatchAskAgent({
        target: "current",
        prompt: "Explain section 2",
      }),
    ).toBe("sent_current");
    expect(
      await store.dispatchAskAgent({
        target: "origin",
        prompt: "Tighten the rollout plan",
        originThreadId: "thr_origin_42",
      }),
    ).toBe("sent_origin");
    expect(
      await store.dispatchAskAgent({
        target: "new",
        prompt: "Draft a follow-up ADR",
        projectPath: "/Users/dev/work/codex-host",
      }),
    ).toBe("started_new");

    expect(received).toEqual([
      { target: "current", prompt: "Explain section 2" },
      {
        target: "origin",
        prompt: "Tighten the rollout plan",
        originThreadId: "thr_origin_42",
      },
      {
        target: "new",
        prompt: "Draft a follow-up ADR",
        projectPath: "/Users/dev/work/codex-host",
      },
    ]);

    // Disposing restores unavailable fallback
    dispose();
    expect(
      await store.dispatchAskAgent({
        target: "current",
        prompt: "After dispose",
      }),
    ).toBe("unavailable");

    // Stale disposer does not clear a newer handler
    const newerHandler = vi.fn(() => "inserted_draft" as const);
    const disposeNewer = store.setAskAgentHandler(newerHandler);
    dispose();
    expect(
      await store.dispatchAskAgent({
        target: "current",
        prompt: "Still handled",
      }),
    ).toBe("inserted_draft");
    expect(newerHandler).toHaveBeenCalledTimes(1);
    disposeNewer();

    // Handler exceptions are caught and degrade to unavailable
    store.setAskAgentHandler(() => {
      throw new Error("composer crashed");
    });
    expect(
      await store.dispatchAskAgent({
        target: "origin",
        prompt: "Should not reject",
        originThreadId: "thr_origin_42",
      }),
    ).toBe("unavailable");
  });

  it("resolves hasCurrentThread, isLibraryActive, and cached summaries across hosts safely", () => {
    const store = new ArtifactsStore();

    expect(store.hasCurrentThread()).toBe(false);
    expect(store.isLibraryActive()).toBe(false);

    let activeThread = true;
    const disposeThread = store.setHasCurrentThreadResolver(() => activeThread);
    expect(store.hasCurrentThread()).toBe(true);
    activeThread = false;
    expect(store.hasCurrentThread()).toBe(false);
    disposeThread();
    expect(store.hasCurrentThread()).toBe(false);

    store.setHasCurrentThreadResolver(() => {
      throw new Error("binding lookup error");
    });
    expect(store.hasCurrentThread()).toBe(false);

    // Without resolver, isLibraryActive reflects librarySelectedId
    store.selectLibraryArtifact(SAMPLE_SUMMARY.id);
    expect(store.isLibraryActive()).toBe(true);
    store.selectLibraryArtifact(null);
    expect(store.isLibraryActive()).toBe(false);

    // Explicit resolver overrides snapshot heuristic
    let panelOpen = true;
    const disposeLib = store.setIsLibraryActiveResolver(() => panelOpen);
    expect(store.isLibraryActive()).toBe(true);
    panelOpen = false;
    expect(store.isLibraryActive()).toBe(false);
    disposeLib();

    // findCachedSummary finds both local and remote-host cached summaries
    store.recordSummary(SAMPLE_SUMMARY, "remote-mac");
    expect(store.findCachedSummary(SAMPLE_SUMMARY.id)?.summary).toEqual(SAMPLE_SUMMARY);
  });

  it.each<{
    readonly label: string;
    readonly ctx: AskAgentTargetContext;
    readonly expectedTargets: readonly string[];
    readonly expectedDefault: string;
  }>([
    {
      label: "sidebar with current + origin prefers current",
      ctx: { inLibrary: false, hasCurrentThread: true, hasOriginThread: true },
      expectedTargets: ["origin", "current", "new"],
      expectedDefault: "current",
    },
    {
      label: "sidebar with current only prefers current",
      ctx: { inLibrary: false, hasCurrentThread: true, hasOriginThread: false },
      expectedTargets: ["current", "new"],
      expectedDefault: "current",
    },
    {
      label: "sidebar with origin only falls back to new",
      ctx: { inLibrary: false, hasCurrentThread: false, hasOriginThread: true },
      expectedTargets: ["origin", "new"],
      expectedDefault: "new",
    },
    {
      label: "sidebar with neither falls back to new",
      ctx: { inLibrary: false, hasCurrentThread: false, hasOriginThread: false },
      expectedTargets: ["new"],
      expectedDefault: "new",
    },
    {
      label: "library with origin + current prefers origin",
      ctx: { inLibrary: true, hasCurrentThread: true, hasOriginThread: true },
      expectedTargets: ["origin", "current", "new"],
      expectedDefault: "origin",
    },
    {
      label: "library with origin only prefers origin",
      ctx: { inLibrary: true, hasCurrentThread: false, hasOriginThread: true },
      expectedTargets: ["origin", "new"],
      expectedDefault: "origin",
    },
    {
      label: "library without origin falls back to new even if background thread exists",
      ctx: { inLibrary: true, hasCurrentThread: true, hasOriginThread: false },
      expectedTargets: ["current", "new"],
      expectedDefault: "new",
    },
    {
      label: "library with neither falls back to new",
      ctx: { inLibrary: true, hasCurrentThread: false, hasOriginThread: false },
      expectedTargets: ["new"],
      expectedDefault: "new",
    },
  ])(
    "selects available targets and default target: $label",
    ({ ctx, expectedTargets, expectedDefault }) => {
      expect(resolveAvailableAskTargets(ctx)).toEqual(expectedTargets);
      expect(resolveDefaultAskTarget(ctx)).toBe(expectedDefault);
    },
  );
});

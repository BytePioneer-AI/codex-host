import { describe, expect, it } from "vitest";
import type {
  PendingSubmission,
  SessionEventLikeEntry,
} from "@deepseek-ai/dsh-api-session-controller/client";
import {
  EMPTY_SESSION_COMPOSER_STATE,
  INITIAL_PREVIEW_FLOATING_CHAT_STATE,
  MAX_QUOTE_CHIPS,
  PREVIEW_QUOTE_ASK_EVENT,
  advanceUnreadBaseline,
  appendQuoteChip,
  createQuoteChip,
  extractCompactSessionFeed,
  extractPathBasename,
  extractQueuedNextTurnMessages,
  formatComposedPrompt,
  formatModDotHint,
  formatQuoteChipLabel,
  formatQuoteLocation,
  isModDotShortcut,
  isPreviewFloatingChatEligible,
  parsePreviewQuoteDetail,
  removeQuoteChip,
  resolveEscapeBackoff,
  resolvePreviewFloatingChatMode,
  resolvePreviewFloatingChatStatus,
  restoreFailedSessionComposerState,
  selectCapsuleHeadline,
  toggleCapsuleHidden,
} from "../src/client/preview-floating-chat/model.ts";
import en from "../src/client/preview-floating-chat/locales/en.json";
import zh from "../src/client/preview-floating-chat/locales/zh.json";

describe("preview-floating-chat visibility rules", () => {
  it("is eligible only when desktop rightbar is shown, fullscreen, and active session exists", () => {
    expect(
      isPreviewFloatingChatEligible({
        rightbarShown: true,
        rightbarFullscreen: true,
        isPhone: false,
        activeSessionId: "sess-1",
      }),
    ).toBe(true);

    expect(
      isPreviewFloatingChatEligible({
        rightbarShown: false,
        rightbarFullscreen: true,
        isPhone: false,
        activeSessionId: "sess-1",
      }),
    ).toBe(false);

    expect(
      isPreviewFloatingChatEligible({
        rightbarShown: true,
        rightbarFullscreen: false,
        isPhone: false,
        activeSessionId: "sess-1",
      }),
    ).toBe(false);

    expect(
      isPreviewFloatingChatEligible({
        rightbarShown: true,
        rightbarFullscreen: true,
        isPhone: true,
        activeSessionId: "sess-1",
      }),
    ).toBe(false);

    expect(
      isPreviewFloatingChatEligible({
        rightbarShown: true,
        rightbarFullscreen: true,
        isPhone: false,
        activeSessionId: undefined,
      }),
    ).toBe(false);

    expect(
      isPreviewFloatingChatEligible({
        rightbarShown: true,
        rightbarFullscreen: true,
        isPhone: false,
        activeSessionId: "sess-1",
        sessionRemoved: true,
      }),
    ).toBe(false);
  });

  it("resolves mode across absent, hidden, collapsed, and expanded states", () => {
    const eligible = {
      rightbarShown: true,
      rightbarFullscreen: true,
      isPhone: false,
      activeSessionId: "sess-1",
    };
    const ineligible = { ...eligible, rightbarFullscreen: false };

    expect(resolvePreviewFloatingChatMode(ineligible, { hidden: false, expanded: true })).toBe(
      "absent",
    );
    expect(resolvePreviewFloatingChatMode(eligible, { hidden: true, expanded: true })).toBe(
      "hidden",
    );
    expect(resolvePreviewFloatingChatMode(eligible, { hidden: false, expanded: false })).toBe(
      "collapsed",
    );
    expect(resolvePreviewFloatingChatMode(eligible, { hidden: false, expanded: true })).toBe(
      "expanded",
    );
  });

  it("prioritizes status dot as running > error > unread > idle", () => {
    expect(resolvePreviewFloatingChatStatus({ running: true, hasError: true, unread: true })).toBe(
      "running",
    );
    expect(resolvePreviewFloatingChatStatus({ running: false, hasError: true, unread: true })).toBe(
      "error",
    );
    expect(
      resolvePreviewFloatingChatStatus({ running: false, hasError: false, unread: true }),
    ).toBe("unread");
    expect(
      resolvePreviewFloatingChatStatus({ running: false, hasError: false, unread: false }),
    ).toBe("idle");
  });
});

describe("preview-floating-chat two-layer Escape backoff", () => {
  it("collapses the expanded drawer on first Escape and passes through once collapsed", () => {
    expect(resolveEscapeBackoff("expanded", { key: "Escape" })).toBe("collapse-drawer");
    expect(resolveEscapeBackoff("collapsed", { key: "Escape" })).toBe("passthrough");
    expect(resolveEscapeBackoff("hidden", { key: "Escape" })).toBe("passthrough");
    expect(resolveEscapeBackoff("absent", { key: "Escape" })).toBe("passthrough");
  });

  it("does not intercept Escape when composing, modified, or already defaultPrevented", () => {
    expect(resolveEscapeBackoff("expanded", { key: "Escape", isComposing: true })).toBe(
      "passthrough",
    );
    expect(resolveEscapeBackoff("expanded", { key: "Escape", keyCode: 229 })).toBe("passthrough");
    expect(resolveEscapeBackoff("expanded", { key: "Escape", defaultPrevented: true })).toBe(
      "passthrough",
    );
    expect(resolveEscapeBackoff("expanded", { key: "Escape", shiftKey: true })).toBe("passthrough");
    expect(resolveEscapeBackoff("expanded", { key: "Escape", metaKey: true })).toBe("passthrough");
    expect(resolveEscapeBackoff("expanded", { key: "Enter" })).toBe("passthrough");
  });
});

describe("preview-floating-chat Mod+. toggle", () => {
  it("matches Cmd+. on macOS and Ctrl+. on non-macOS while rejecting extra modifiers", () => {
    expect(isModDotShortcut({ metaKey: true, code: "Period", key: "." }, true)).toBe(true);
    expect(isModDotShortcut({ ctrlKey: true, code: "Period", key: "." }, true)).toBe(false);
    expect(isModDotShortcut({ ctrlKey: true, code: "Period", key: "." }, false)).toBe(true);
    expect(isModDotShortcut({ metaKey: true, code: "Period", key: "." }, false)).toBe(false);
    expect(isModDotShortcut({ metaKey: true, shiftKey: true, code: "Period" }, true)).toBe(false);
    expect(isModDotShortcut({ metaKey: true, altKey: true, code: "Period" }, true)).toBe(false);
    expect(isModDotShortcut({ metaKey: true, code: "Period", isComposing: true }, true)).toBe(
      false,
    );
    expect(formatModDotHint(true)).toBe("⌘.");
    expect(formatModDotHint(false)).toBe("Ctrl+.");
  });

  it("hides and collapses when visible, restores to collapsed pill when hidden, and preserves quotes", () => {
    const chip = createQuoteChip(
      { text: "const x = 1;", filePath: "src/app.ts", startLine: 10, endLine: 12 },
      "q-1",
    )!;
    const expanded = {
      ...INITIAL_PREVIEW_FLOATING_CHAT_STATE,
      hidden: false,
      expanded: true,
      quotes: [chip],
    };

    const hidden = toggleCapsuleHidden(expanded);
    expect(hidden.hidden).toBe(true);
    expect(hidden.expanded).toBe(false);
    expect(hidden.quotes).toEqual([chip]);

    const restored = toggleCapsuleHidden(hidden);
    expect(restored.hidden).toBe(false);
    expect(restored.expanded).toBe(false);
    expect(restored.quotes).toEqual([chip]);
  });
});

describe("preview-floating-chat quote chips and prompt formatting", () => {
  it("exposes the canonical cross-panel quote event name", () => {
    expect(PREVIEW_QUOTE_ASK_EVENT).toBe("codexhost:preview-quote-ask");
  });

  it("parses quote event detail, normalizes reversed line ranges, and rejects empty payloads", () => {
    expect(parsePreviewQuoteDetail(null)).toBeNull();
    expect(parsePreviewQuoteDetail({ text: "   " })).toBeNull();

    const parsed = parsePreviewQuoteDetail({
      sessionId: "  sess-42  ",
      text: "return total;",
      filePath: "  src/math.ts ",
      startLine: 25,
      endLine: 18,
      annotation: "  Guard negative totals  ",
      action: "ask",
    });
    expect(parsed).toEqual({
      sessionId: "sess-42",
      text: "return total;",
      filePath: "src/math.ts",
      startLine: 18,
      endLine: 25,
      annotation: "Guard negative totals",
      action: "ask",
    });

    expect(
      parsePreviewQuoteDetail({
        text: "return total;",
        annotation: "   ",
      }),
    ).toEqual({
      text: "return total;",
    });
  });

  it("formats quote locations cleanly and displays basename-only chip labels without absolute path noise", () => {
    expect(formatQuoteLocation("src/app.ts", 10, 22)).toBe("src/app.ts:L10-L22");
    expect(formatQuoteLocation("src/app.ts", 10, 10)).toBe("src/app.ts:L10");
    expect(formatQuoteLocation("src/app.ts", 10)).toBe("src/app.ts:L10");
    expect(formatQuoteLocation("src/app.ts")).toBe("src/app.ts");
    expect(formatQuoteLocation(undefined, 4, 8)).toBe("L4-L8");
    expect(formatQuoteLocation(undefined, 4)).toBe("L4");
    expect(formatQuoteLocation(undefined)).toBeUndefined();

    expect(extractPathBasename("/Users/dev/project/AGENTS.md")).toBe("AGENTS.md");
    expect(extractPathBasename("C:\\repo\\src\\index.ts")).toBe("index.ts");
    expect(formatQuoteChipLabel("/Users/dev/project/AGENTS.md", 5, 14)).toBe("AGENTS.md · L5-L14");
    expect(formatQuoteChipLabel("/Users/dev/project/AGENTS.md", 5, 5)).toBe("AGENTS.md · L5");
    expect(formatQuoteChipLabel("/Users/dev/project/AGENTS.md")).toBe("AGENTS.md");
    expect(formatQuoteChipLabel(undefined, 5, 14)).toBe("L5-L14");

    const absChip = createQuoteChip(
      {
        text: "const ok = true;",
        filePath: "/Users/dev/project/AGENTS.md",
        startLine: 5,
        endLine: 14,
      },
      "abs-1",
    )!;
    expect(absChip.label).toBe("AGENTS.md · L5-L14");
    expect(absChip.fullLocation).toBe("/Users/dev/project/AGENTS.md:L5-L14");
    expect(formatComposedPrompt([absChip], "Check this")).toContain(
      "Reference `/Users/dev/project/AGENTS.md:L5-L14`:",
    );
  });

  it("appends, deduplicates, caps, and removes quote chips", () => {
    const q1 = createQuoteChip(
      { text: "line one", filePath: "a.ts", startLine: 1, endLine: 2 },
      "q-1",
    )!;
    const q1Dup = createQuoteChip(
      { text: "line one", filePath: "a.ts", startLine: 1, endLine: 2 },
      "q-2",
    )!;
    const q2 = createQuoteChip({ text: "line two", filePath: "b.ts", startLine: 5 }, "q-3")!;

    let list = appendQuoteChip([], q1);
    expect(list).toHaveLength(1);
    expect(list[0]?.label).toBe("a.ts · L1-L2");

    list = appendQuoteChip(list, q1Dup);
    expect(list).toHaveLength(1);

    list = appendQuoteChip(list, q2);
    expect(list).toHaveLength(2);

    list = removeQuoteChip(list, "q-1");
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("q-3");

    let capped = list;
    for (let i = 0; i < MAX_QUOTE_CHIPS + 3; i += 1) {
      capped = appendQuoteChip(
        capped,
        createQuoteChip(
          { text: `snippet ${i}`, filePath: `f${i}.ts`, startLine: i + 1 },
          `c-${i}`,
        )!,
      );
    }
    expect(capped).toHaveLength(MAX_QUOTE_CHIPS);
  });

  it("assembles fenced quote blocks with filePath:Lstart-Lend headers and user question", () => {
    const q1 = createQuoteChip(
      { text: "const value = 42;", filePath: "src/index.ts", startLine: 12, endLine: 15 },
      "q-1",
    )!;
    const q2 = createQuoteChip(
      { text: "```nested```", filePath: "README.md", startLine: 3 },
      "q-2",
    )!;

    expect(formatComposedPrompt([], "   ")).toBe("");
    expect(formatComposedPrompt([], "Explain this")).toBe("Explain this");

    const single = formatComposedPrompt([q1], "Why is this 42?");
    expect(single).toBe(
      "Reference `src/index.ts:L12-L15`:\n```ts\nconst value = 42;\n```\n\nWhy is this 42?",
    );

    const nestedFence = formatComposedPrompt([q2], "");
    expect(nestedFence).toBe("Reference `README.md:L3`:\n````md\n```nested```\n````");

    const annotated = createQuoteChip(
      {
        text: "const ok = true;",
        filePath: "/Users/dev/project/AGENTS.md",
        startLine: 5,
        endLine: 14,
        annotation: "Reuse native SelectionActions here",
      },
      "q-3",
    )!;
    expect(annotated.label).toBe("AGENTS.md · L5-L14");
    expect(annotated.annotation).toBe("Reuse native SelectionActions here");
    expect(annotated.annotationPreview).toBe("Reuse native SelectionActions here");

    // Same selection with a different annotation is preserved rather than deduplicated away.
    const sameRangeDifferentNote = createQuoteChip(
      {
        text: "const ok = true;",
        filePath: "/Users/dev/project/AGENTS.md",
        startLine: 5,
        endLine: 14,
        annotation: "Check dark mode contrast",
      },
      "q-4",
    )!;
    expect(appendQuoteChip([annotated], sameRangeDifferentNote)).toHaveLength(2);

    expect(formatComposedPrompt([annotated], "Please apply")).toBe(
      "Reference `/Users/dev/project/AGENTS.md:L5-L14`:\n```md\nconst ok = true;\n```\nComment: Reuse native SelectionActions here\n\nPlease apply",
    );
  });
});

describe("preview-floating-chat compact feed extraction and capsule headline", () => {
  it("extracts durable messages, live streaming deltas, tool activity, pending echoes, and errors", () => {
    const entries = [
      {
        type: "event",
        event: {
          type: "user/message",
          seq: 1,
          time: 1000,
          surfaceOp: "append",
          data: {
            id: "m1",
            source: { kind: "user", rpcId: "rpc-1" },
            content: [{ type: "text", text: "Check the sidebar layout" }],
          },
        },
      },
      {
        type: "event",
        event: {
          type: "assistant/message",
          seq: 2,
          time: 2000,
          surfaceOp: "append",
          data: {
            message: {
              content: [{ type: "text", text: "I inspected `AppFrame.tsx` and found the layer." }],
            },
          },
        },
      },
      {
        type: "transient",
        event: {
          type: "assistant/live-chunk",
          seq: 3,
          order: 1,
          time: 3000,
          data: {
            attemptId: "att-1",
            turn: 2,
            step: 1,
            chunk: { type: "tool-call-delta", index: 0, id: "call-1", name: "read" },
          },
        },
      },
      {
        type: "transient",
        event: {
          type: "assistant/live-chunk",
          seq: 3,
          order: 2,
          time: 3100,
          data: {
            attemptId: "att-1",
            turn: 2,
            step: 1,
            chunk: { type: "text-delta", index: 1, text: "Updating the **floating** capsule..." },
          },
        },
      },
    ] as unknown as SessionEventLikeEntry[];

    const pending = [
      {
        requestId: "rpc-1",
        placement: "transcript",
        time: 1000,
        text: "Check the sidebar layout",
        attachments: [],
      },
      {
        requestId: "rpc-2",
        placement: "queued",
        time: 3500,
        text: "Also check dark mode",
        attachments: [],
      },
    ] as unknown as PendingSubmission[];

    const feed = extractCompactSessionFeed(entries, pending, null, null);
    expect(
      feed.messages.map((m) => ({
        role: m.role,
        text: m.text,
        streaming: m.streaming,
        pending: m.pending,
      })),
    ).toEqual([
      { role: "user", text: "Check the sidebar layout", streaming: undefined, pending: undefined },
      {
        role: "assistant",
        text: "I inspected `AppFrame.tsx` and found the layer.",
        streaming: undefined,
        pending: undefined,
      },
      {
        role: "assistant",
        text: "Updating the **floating** capsule...",
        streaming: true,
        pending: undefined,
      },
      { role: "user", text: "Also check dark mode", streaming: undefined, pending: true },
    ]);
    expect(feed.activeToolName).toBe("read");
    expect(feed.latestProgressSummary).toBe("Updating the floating capsule...");
    expect(feed.hasError).toBe(false);
  });

  it("selects live progress summary while running and session title while idle", () => {
    expect(
      selectCapsuleHeadline({
        sessionTitle: "Refactor preview",
        latestProgressSummary: "Checking styles in dark mode",
        running: true,
        runningFallback: "Working…",
        defaultTitle: "Current session",
      }),
    ).toBe("Checking styles in dark mode");

    expect(
      selectCapsuleHeadline({
        sessionTitle: "Refactor preview",
        latestProgressSummary: "Done checking styles",
        running: false,
        runningFallback: "Working…",
        defaultTitle: "Current session",
      }),
    ).toBe("Refactor preview");
  });

  it("keeps EN and ZH locale dictionaries aligned", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });
});

describe("preview-floating-chat session isolation, queued echoes, and surfaceOp dedup", () => {
  it("restores failed send draft only when empty and merges newly added quotes without dropping prior ones", () => {
    const q1 = createQuoteChip({ text: "first()", filePath: "a.ts", startLine: 1 }, "q-1")!;
    const q2 = createQuoteChip({ text: "second()", filePath: "b.ts", startLine: 2 }, "q-2")!;

    const emptyCurrent = { ...EMPTY_SESSION_COMPOSER_STATE, submitting: true };
    const restoredEmpty = restoreFailedSessionComposerState(
      emptyCurrent,
      "original prompt",
      [q1],
      "Network error",
    );
    expect(restoredEmpty.draft).toBe("original prompt");
    expect(restoredEmpty.quotes).toEqual([q1]);
    expect(restoredEmpty.error).toBe("Network error");

    const editedCurrent = {
      ...EMPTY_SESSION_COMPOSER_STATE,
      draft: "new draft typed during flight",
      quotes: [q2],
      submitting: true,
    };
    const restoredEdited = restoreFailedSessionComposerState(
      editedCurrent,
      "original prompt",
      [q1],
      "Network error",
    );
    expect(restoredEdited.draft).toBe("new draft typed during flight");
    expect(restoredEdited.quotes).toEqual([q1, q2]);
    expect(restoredEdited.error).toBe("Network error");
  });

  it("resets unread baseline on session switch and marks unread on first completed assistant reply", () => {
    // Switching from session A (with prior assistant reply) to session B must clear, never mark unread.
    const switched = advanceUnreadBaseline(
      { sessionId: "sess-a", lastAssistantId: "assistant-9", prevRunning: true },
      {
        sessionId: "sess-b",
        latestAssistantId: "assistant-2",
        running: false,
        mode: "collapsed",
      },
    );
    expect(switched.unreadChange).toBe("clear");
    expect(switched.baseline).toEqual({
      sessionId: "sess-b",
      lastAssistantId: "assistant-2",
      prevRunning: false,
    });

    // Historical hydration on an idle session with no prior baseline does not falsely mark unread.
    const hydrated = advanceUnreadBaseline(
      { sessionId: "sess-c", lastAssistantId: undefined, prevRunning: false },
      {
        sessionId: "sess-c",
        latestAssistantId: "assistant-1",
        running: false,
        mode: "collapsed",
      },
    );
    expect(hydrated.unreadChange).toBe("none");
    expect(hydrated.baseline.lastAssistantId).toBe("assistant-1");

    // First assistant reply finishing a running turn in collapsed/hidden mode marks unread.
    const firstReply = advanceUnreadBaseline(
      { sessionId: "sess-d", lastAssistantId: undefined, prevRunning: true },
      {
        sessionId: "sess-d",
        latestAssistantId: "assistant-4",
        running: false,
        mode: "collapsed",
      },
    );
    expect(firstReply.unreadChange).toBe("mark");
    expect(firstReply.baseline.lastAssistantId).toBe("assistant-4");

    // Same completion while expanded does not mark unread.
    const expandedReply = advanceUnreadBaseline(
      { sessionId: "sess-d", lastAssistantId: undefined, prevRunning: true },
      {
        sessionId: "sess-d",
        latestAssistantId: "assistant-4",
        running: false,
        mode: "expanded",
      },
    );
    expect(expandedReply.unreadChange).toBe("clear");
  });

  it("keeps queued inbox follow-ups visible without duplicating pending echoes or admitted user/message events", () => {
    const inboxSnapshot = {
      "next-turn": [
        {
          id: "msg-q1",
          role: "user",
          source: { kind: "user", rpcId: "rpc-q1" },
          content: [{ type: "text", text: "Queued follow-up 1" }],
        },
        {
          id: "msg-admitted",
          role: "user",
          source: { kind: "user", rpcId: "rpc-admitted" },
          content: [{ type: "text", text: "Already admitted" }],
        },
      ],
      "next-step": [],
    };
    const entries = [
      {
        type: "event",
        event: {
          type: "user/message",
          seq: 1,
          time: 1000,
          surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 },
          data: {
            id: "msg-replaced",
            source: { kind: "user", rpcId: "rpc-replaced" },
            content: [{ type: "text", text: "Should be skipped by object surfaceOp" }],
          },
        },
      },
      {
        type: "event",
        event: {
          type: "user/message",
          seq: 2,
          time: 1100,
          surfaceOp: "append",
          data: {
            id: "msg-admitted",
            source: { kind: "user", rpcId: "rpc-admitted" },
            content: [{ type: "text", text: "Already admitted" }],
          },
        },
      },
    ] as unknown as SessionEventLikeEntry[];

    const pending = [
      {
        requestId: "rpc-q1",
        placement: "queued",
        time: 1200,
        text: "Queued follow-up 1",
        attachments: [],
      },
      {
        requestId: "rpc-q2",
        placement: "queued",
        time: 1300,
        text: "Queued follow-up 2 (still local)",
        attachments: [],
      },
    ] as unknown as PendingSubmission[];

    const feed = extractCompactSessionFeed(
      entries,
      pending,
      null,
      null,
      undefined,
      extractQueuedNextTurnMessages(inboxSnapshot),
    );
    expect(feed.messages.map((m) => ({ id: m.id, text: m.text, queued: m.queued }))).toEqual([
      { id: "user-2", text: "Already admitted", queued: undefined },
      { id: "queued-msg-q1", text: "Queued follow-up 1", queued: true },
      { id: "pending-rpc-q2", text: "Queued follow-up 2 (still local)", queued: true },
    ]);
  });
});

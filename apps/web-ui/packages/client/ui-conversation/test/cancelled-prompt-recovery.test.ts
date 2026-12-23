import { Context } from "@deepseek-ai/cordis";
import { composeAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import type {
  ISessions,
  SessionBinding,
  SessionEventLikeEntry,
  SessionFace,
  SessionSnapshot,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { MutableSessionEventSource } from "../../../api/session-controller/src/client/contract/events.ts";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DraftAttachmentId } from "../src/client/contract/input.ts";
import type { ComposerAttachment } from "../src/client/contract/slots.ts";
import {
  CancelledPromptRecovery,
  extractHistoryTurns,
  reconcileCancelledHistory,
  type HistoryTurn,
  type HistoryUserMessage,
} from "../src/client/input/cancelled-prompt-recovery.ts";
import { InputHub } from "../src/client/input/hub.ts";

function makeTurn(messages: readonly (string | HistoryUserMessage)[], ended = true): HistoryTurn {
  return {
    userMessages: messages.map((entry) =>
      typeof entry === "string" ? { text: entry, attachmentCount: 0 } : entry,
    ),
    ended,
  };
}

function turnStartEntry(seq: number, turn: number): SessionEventLikeEntry {
  return {
    type: "event",
    event: {
      seq: SessionSeq(seq),
      time: seq * 1000,
      type: "turn/start",
      data: { turn },
    },
  } as unknown as SessionEventLikeEntry;
}

function turnEndEntry(
  seq: number,
  turn: number,
  kind: "completed" | "aborted" = "completed",
): SessionEventLikeEntry {
  return {
    type: "event",
    event: {
      seq: SessionSeq(seq),
      time: seq * 1000,
      type: "turn/end",
      data: { turn, reason: { kind } },
    },
  } as unknown as SessionEventLikeEntry;
}

function userMessageEntry(
  seq: number,
  text: string,
  options?: { readonly rpcId?: string; readonly imageCount?: number },
): SessionEventLikeEntry {
  const content: unknown[] = [];
  for (let i = 0; i < (options?.imageCount ?? 0); i += 1) {
    content.push({ type: "image", attachmentId: `img-${String(i)}` });
  }
  if (text !== "") content.push({ type: "text", text });
  return {
    type: "event",
    event: {
      seq: SessionSeq(seq),
      time: seq * 1000,
      type: "user/message",
      data: {
        source:
          options?.rpcId === undefined ? { kind: "user" } : { kind: "user", rpcId: options.rpcId },
        content,
      },
    },
  } as unknown as SessionEventLikeEntry;
}

interface FakeSessionHarness {
  readonly binding: SessionBinding;
  readonly eventSource: MutableSessionEventSource;
  readonly scopeCtx: Context;
  setRunning(running: boolean): void;
  setPendingSubmissions(pending: SessionSnapshot["pendingSubmissions"]): void;
  setRemoved(removed: boolean): void;
}

function createFakeBinding(
  rootCtx: Context,
  sessionId: SessionId,
  initialRunning = false,
): FakeSessionHarness {
  const eventSource = new MutableSessionEventSource();
  const inboxStore = createSnapshotStore(undefined);
  const emptyFace = createSnapshotStore(undefined);
  const snapshotStore = createSnapshotStore<SessionSnapshot>({
    sessionId,
    running: initialRunning,
    removed: false,
    blank: false,
    openState: "open",
    pendingSubmissions: [],
    subagent: null,
  } as unknown as SessionSnapshot);

  const scopeCtx = rootCtx.extend();
  const session = {
    sessionId,
    getSnapshot: () => snapshotStore.getSnapshot(),
    subscribe: (listener: () => void) => snapshotStore.subscribe(listener),
    projections: {
      faceOf: (key: string) => (key === "inbox" ? inboxStore : emptyFace),
    },
  } as unknown as SessionFace;

  const binding: SessionBinding = {
    sessionId,
    session,
    eventSource,
    ctx: scopeCtx as SessionBinding["ctx"],
  };

  return {
    binding,
    eventSource,
    scopeCtx,
    setRunning(running: boolean) {
      snapshotStore.set({ ...snapshotStore.getSnapshot(), running });
    },
    setPendingSubmissions(pendingSubmissions) {
      snapshotStore.set({ ...snapshotStore.getSnapshot(), pendingSubmissions });
    },
    setRemoved(removed: boolean) {
      snapshotStore.set({ ...snapshotStore.getSnapshot(), removed });
    },
  };
}

function createHubHarness(options?: {
  readonly sendOutcome?: "success" | "error";
  readonly mintRequestId?: () => string;
}) {
  const rootCtx = new Context();
  const bindings = new Map<SessionId, SessionBinding>();
  const draftAttachments = new Map<DraftAttachmentId, ComposerAttachment>();
  const createdDraftBatches: Array<{
    readonly sessionId: SessionId;
    readonly files: readonly File[];
  }> = [];
  const releasedAttachmentIds: DraftAttachmentId[] = [];
  let draftSeq = 0;
  let reqSeq = 0;

  const sessions = {
    binding: (id: SessionId) => bindings.get(id),
    sessionOf: (actx: Context) => {
      for (const binding of bindings.values()) {
        if (binding.ctx === actx) return binding.session;
      }
      return undefined;
    },
    retain: () => ({ release: () => {} }),
  } as unknown as ISessions;

  const registerDraftFiles = (
    sessionId: SessionId,
    files: readonly File[],
  ): readonly ComposerAttachment[] => {
    createdDraftBatches.push({ sessionId, files });
    return files.map((file) => {
      draftSeq += 1;
      const id = `draft-att-${String(draftSeq)}` as DraftAttachmentId;
      const attachment: ComposerAttachment = file.type.startsWith("image/")
        ? { kind: "image", id, file, previewUrl: `blob:${id}` }
        : { kind: "file", id, file };
      draftAttachments.set(id, attachment);
      return attachment;
    });
  };

  let nextSendOutcome: "success" | "error" = options?.sendOutcome ?? "success";
  const sentCalls: Array<{
    readonly sessionId: SessionId;
    readonly text: string;
    readonly attachmentIds: readonly DraftAttachmentId[];
    readonly requestId: string;
  }> = [];

  const conversation = {
    sendSession: async (
      session: SessionFace,
      text: string,
      attachmentIds: readonly DraftAttachmentId[],
      _mode: string,
      _signal?: AbortSignal,
      onRequestId?: (requestId: string) => void,
    ) => {
      reqSeq += 1;
      const requestId = options?.mintRequestId?.() ?? `req-${String(reqSeq)}`;
      onRequestId?.(requestId);
      sentCalls.push({ sessionId: session.sessionId, text, attachmentIds, requestId });
      if (nextSendOutcome === "error") {
        return { kind: "error" as const, text: "send failed" };
      }
      // Simulate observed echo settling and deleting submitted draft attachments.
      for (const id of attachmentIds) draftAttachments.delete(id);
      return { kind: "success" as const };
    },
    resolveDraftAttachments: (ids: readonly DraftAttachmentId[]) =>
      ids.flatMap((id) => {
        const found = draftAttachments.get(id);
        return found === undefined ? [] : [found];
      }),
    createDrafts: registerDraftFiles,
    serializeDraftAttachments: async () => ({ attachments: [] }),
    releaseDraftAttachment: (id: DraftAttachmentId) => {
      releasedAttachmentIds.push(id);
      draftAttachments.delete(id);
    },
    releaseDraftAttachments: (attachments: readonly ComposerAttachment[]) => {
      for (const attachment of attachments) {
        releasedAttachmentIds.push(attachment.id);
        draftAttachments.delete(attachment.id);
      }
    },
  };

  (rootCtx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
    if (name === "sessions") return sessions;
    if (name === "conversation") return conversation;
    return undefined;
  };

  const t = ((key: string) => key) as unknown as ConstructorParameters<typeof InputHub>[1];
  const hub = new InputHub(rootCtx, t);

  return {
    rootCtx,
    hub,
    bindings,
    draftAttachments,
    createdDraftBatches,
    releasedAttachmentIds,
    sentCalls,
    registerDraftFiles,
    setSendOutcome(outcome: "success" | "error") {
      nextSendOutcome = outcome;
    },
    addSession(id: string, running = false): FakeSessionHarness {
      const sessionId = SessionId(id);
      const harness = createFakeBinding(rootCtx, sessionId, running);
      bindings.set(sessionId, harness.binding);
      return harness;
    },
    dispose() {
      hub.dispose();
      return rootCtx.fiber.dispose();
    },
  };
}

describe("reconcileCancelledHistory", () => {
  it("drops the first uncommitted turn when history rebuilds empty", () => {
    const cancelledMsg: HistoryUserMessage = {
      text: "Long prompt before cold start",
      attachmentCount: 0,
      rpcId: "req-1",
    };
    const verdict = reconcileCancelledHistory({
      beforeTurns: [makeTurn([cancelledMsg], false)],
      beforePendingTranscript: [],
      afterTurns: [],
      afterHasMore: false,
      afterRunning: false,
    });
    expect(verdict).toEqual({ kind: "dropped", messages: [cancelledMsg] });
  });

  it("distinguishes dropped vs kept cancelled turns on non-paginated and paginated threads, including identical prompt repeats", () => {
    const repeatMsg: HistoryUserMessage = { text: "继续", attachmentCount: 0, rpcId: "req-2" };

    // Non-paginated: previous turn also said "继续", new turn vanished.
    expect(
      reconcileCancelledHistory({
        beforeTurns: [makeTurn(["继续"], true), makeTurn([repeatMsg], false)],
        beforePendingTranscript: [],
        afterTurns: [makeTurn(["继续"], true)],
        afterHasMore: false,
        afterRunning: false,
      }),
    ).toEqual({ kind: "dropped", messages: [repeatMsg] });

    // Non-paginated: warm committed cancel rebuilt without rpcId -> stays kept.
    expect(
      reconcileCancelledHistory({
        beforeTurns: [makeTurn(["继续"], true), makeTurn([repeatMsg], false)],
        beforePendingTranscript: [],
        afterTurns: [makeTurn(["继续"], true), makeTurn(["继续"], true)],
        afterHasMore: false,
        afterRunning: false,
      }),
    ).toEqual({ kind: "kept" });

    // Paginated (PAGE_TURNS=5): Turn 10 vanished, window slides back to [T5..T9].
    const beforePaginated = [
      makeTurn(["T6"], true),
      makeTurn(["T7"], true),
      makeTurn(["T8"], true),
      makeTurn(["继续"], true),
      makeTurn([repeatMsg], false),
    ];
    expect(
      reconcileCancelledHistory({
        beforeTurns: beforePaginated,
        beforePendingTranscript: [],
        afterTurns: [
          makeTurn(["T5"], true),
          makeTurn(["T6"], true),
          makeTurn(["T7"], true),
          makeTurn(["T8"], true),
          makeTurn(["继续"], true),
        ],
        afterHasMore: true,
        afterRunning: false,
      }),
    ).toEqual({ kind: "dropped", messages: [repeatMsg] });

    // Paginated (PAGE_TURNS=5): Turn 10 committed & rebuilt without rpcId -> kept.
    expect(
      reconcileCancelledHistory({
        beforeTurns: beforePaginated,
        beforePendingTranscript: [],
        afterTurns: [
          makeTurn(["T6"], true),
          makeTurn(["T7"], true),
          makeTurn(["T8"], true),
          makeTurn(["继续"], true),
          makeTurn(["继续"], true),
        ],
        afterHasMore: true,
        afterRunning: false,
      }),
    ).toEqual({ kind: "kept" });
  });

  it("reports still-running during mid-cancel reconnects and drops only a vanished steered suffix", () => {
    const opening: HistoryUserMessage = { text: "Opening prompt", attachmentCount: 0, rpcId: "r1" };
    const steered: HistoryUserMessage = { text: "Steered detail", attachmentCount: 0, rpcId: "r2" };

    expect(
      reconcileCancelledHistory({
        beforeTurns: [makeTurn([opening], false)],
        beforePendingTranscript: [],
        afterTurns: [makeTurn([opening], false)],
        afterHasMore: false,
        afterRunning: true,
      }),
    ).toEqual({ kind: "still-running" });

    // Opening prompt remained committed while the steered follow-up was dropped.
    expect(
      reconcileCancelledHistory({
        beforeTurns: [makeTurn([opening, steered], false)],
        beforePendingTranscript: [],
        afterTurns: [makeTurn([{ text: "Opening prompt", attachmentCount: 0 }], true)],
        afterHasMore: false,
        afterRunning: false,
      }),
    ).toEqual({ kind: "dropped", messages: [steered] });
  });

  it("fails safe to kept on unrelated rewrites (such as edit-and-rerun rollback) and handles pending transcript echoes", () => {
    const pending: HistoryUserMessage = { text: "Fast cancel", attachmentCount: 0, rpcId: "req-p" };

    // Edit-and-rerun rewrote history back to an earlier turn with different text -> never duplicate.
    expect(
      reconcileCancelledHistory({
        beforeTurns: [makeTurn(["T1"], true), makeTurn(["T2"], true), makeTurn(["T3"], false)],
        beforePendingTranscript: [],
        afterTurns: [makeTurn(["T1 edited"], true)],
        afterHasMore: false,
        afterRunning: false,
      }),
    ).toEqual({ kind: "kept" });

    // Stop clicked while prompt was still only in pendingSubmissions (no turn/start yet).
    expect(
      reconcileCancelledHistory({
        beforeTurns: [makeTurn(["T1"], true)],
        beforePendingTranscript: [pending],
        afterTurns: [makeTurn(["T1"], true)],
        afterHasMore: false,
        afterRunning: false,
      }),
    ).toEqual({ kind: "dropped", messages: [pending] });
  });

  it("extracts turn user messages ignoring non-user events and assistant chunk layout", () => {
    const turns = extractHistoryTurns([
      turnStartEntry(1, 1),
      userMessageEntry(2, "  hello\r\nworld  ", { rpcId: "req-a", imageCount: 1 }),
      turnEndEntry(3, 1, "completed"),
      turnStartEntry(4, 2),
      userMessageEntry(5, "", { rpcId: "req-b", imageCount: 2 }),
    ]);
    expect(turns).toEqual([
      {
        userMessages: [{ text: "  hello\r\nworld  ", attachmentCount: 1, rpcId: "req-a" }],
        ended: true,
      },
      {
        userMessages: [{ text: "", attachmentCount: 2, rpcId: "req-b" }],
        ended: false,
      },
    ]);
  });
});

describe("InputHub cancelled prompt recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("losslessly restores text, @ reference chips, anchored annotations, and local Files when a cancelled turn vanishes", async () => {
    const harness = createHubHarness();
    try {
      const session = harness.addSession("thread-1", false);
      const shell = harness.hub.shellFor(session.binding);
      const imageFile = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
      const [staged] = harness.registerDraftFiles(session.binding.sessionId, [imageFile]);
      shell.addAttachments([staged!.id]);

      const anchor = { answerKey: "ans-1", start: 0, end: 12 };
      shell.actions.addResponseAnnotation({
        text: "quoted text",
        annotation: "explain this",
        anchor,
      });
      shell.setDraft({
        text: "Check @src/app.ts please",
        references: [
          {
            offset: 6,
            length: 11,
            source: "file",
            ref: "src/app.ts",
            label: "src/app.ts",
            clipboardText: "@src/app.ts",
          },
        ],
      });

      const prevGet = (harness.rootCtx as unknown as { get: (name: string) => unknown }).get;
      const lexicon = createSnapshotStore(new Map<string, readonly string[]>());
      (harness.rootCtx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
        if (name === "inputTriggers") {
          return {
            sessionOf: () => ({
              lexicon,
              track: () => {},
              arbitrate: () => "pass",
              adjudicate: async () => undefined,
              serializeReference: async (_source: string, ref: string) => `[[file:${ref}]]`,
              openReference: () => false,
            }),
          };
        }
        return prevGet(name);
      };

      shell.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(1);
      });
      const requestId = harness.sentCalls[0]!.requestId;
      expect(shell.draftSnapshot.text).toBe("");
      expect(shell.snapshot.attachmentIds).toEqual([]);
      expect(shell.snapshot.responseAnnotations).toEqual([]);

      // Simulate active turn projected in eventSource, then user clicks Stop.
      session.eventSource.replace(
        [
          turnStartEntry(1, 1),
          userMessageEntry(2, harness.sentCalls[0]!.text, { rpcId: requestId, imageCount: 1 }),
        ],
        false,
      );
      session.setRunning(true);

      const watch = harness.hub.watchCancel(session.binding.sessionId);
      watch.confirmAccepted();

      // Turn aborts cleanly and host/history-changed rebuilds empty native history.
      session.eventSource.append(turnEndEntry(3, 1, "aborted"));
      session.setRunning(false);
      session.eventSource.replace([], false);

      expect(shell.draftSnapshot.text).toBe("Check @src/app.ts please");
      expect(shell.draftSnapshot.references).toHaveLength(1);
      expect(shell.draftSnapshot.references[0]).toMatchObject({
        offset: 6,
        length: 11,
        source: "file",
        ref: "src/app.ts",
        label: "src/app.ts",
      });
      expect(shell.snapshot.responseAnnotations).toHaveLength(1);
      expect(shell.snapshot.responseAnnotations[0]).toMatchObject({
        text: "quoted text",
        annotation: "explain this",
        anchor,
      });
      // Local File was re-staged via createDrafts so a fresh upload receipt is generated.
      expect(harness.createdDraftBatches).toHaveLength(2);
      expect(harness.createdDraftBatches[1]?.files).toEqual([imageFile]);
      expect(shell.snapshot.attachmentIds).toHaveLength(1);
      expect(shell.snapshot.attachmentIds[0]).not.toBe(staged!.id);
    } finally {
      await harness.dispose();
    }
  });

  it("restores an attachment-only prompt when cancelled before commit", async () => {
    const harness = createHubHarness();
    try {
      const session = harness.addSession("thread-att", false);
      const shell = harness.hub.shellFor(session.binding);
      const imageFile = new File([new Uint8Array([9, 8, 7])], "only.png", { type: "image/png" });
      const [staged] = harness.registerDraftFiles(session.binding.sessionId, [imageFile]);
      shell.addAttachments([staged!.id]);

      shell.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(1);
      });
      const requestId = harness.sentCalls[0]!.requestId;
      expect(shell.snapshot.attachmentIds).toEqual([]);

      session.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "", { rpcId: requestId, imageCount: 1 })],
        false,
      );
      session.setRunning(true);

      const watch = harness.hub.watchCancel(session.binding.sessionId);
      watch.confirmAccepted();
      session.setRunning(false);
      session.eventSource.replace([], false);

      expect(shell.draftSnapshot.text).toBe("");
      expect(shell.snapshot.attachmentIds).toHaveLength(1);
      expect(harness.createdDraftBatches.at(-1)?.files).toEqual([imageFile]);
    } finally {
      await harness.dispose();
    }
  });

  it("preserves lossless recovery across draft -> canonical session handoff and merges non-destructively with new draft edits", async () => {
    const harness = createHubHarness();
    try {
      const draftSession = harness.addSession("draft-1", false);
      const draftShell = harness.hub.shellFor(draftSession.binding);
      const anchorA = { answerKey: "ans-a", start: 1, end: 5 };
      draftShell.actions.addResponseAnnotation({
        text: "original quote",
        annotation: "from draft",
        anchor: anchorA,
      });
      draftShell.setDraft("First prompt from draft");
      draftShell.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(1);
      });
      const requestId = harness.sentCalls[0]!.requestId;

      // Handoff: draft session scope disposes and canonical thread session takes over.
      await draftSession.scopeCtx.fiber.dispose();
      harness.bindings.delete(draftSession.binding.sessionId);

      const canonical = harness.addSession("thread-canonical", true);
      const canonicalShell = harness.hub.shellFor(canonical.binding);
      canonical.eventSource.replace(
        [
          turnStartEntry(1, 1),
          userMessageEntry(2, harness.sentCalls[0]!.text, { rpcId: requestId }),
        ],
        false,
      );

      // User starts typing and attaches a new annotation while waiting for Stop.
      canonicalShell.setDraft("Typed while stopping");
      canonicalShell.actions.addResponseAnnotation({ text: "new quote" });

      const watch = harness.hub.watchCancel(canonical.binding.sessionId);
      watch.confirmAccepted();

      // Simulate replace arriving BEFORE handleRunning(false).
      canonical.eventSource.replace([], false);
      expect(canonicalShell.draftSnapshot.text).toBe("Typed while stopping");

      // Status stream catches up to idle -> triggers pending dropped restore.
      canonical.setRunning(false);

      expect(canonicalShell.draftSnapshot.text).toBe(
        "Typed while stopping\n\nFirst prompt from draft",
      );
      expect(canonicalShell.snapshot.responseAnnotations.map((entry) => entry.text)).toEqual([
        "new quote",
        "original quote",
      ]);
      // Distinct per-shell ids prevent cross-shell annotation collisions.
      const ids = canonicalShell.snapshot.responseAnnotations.map((entry) => entry.id);
      expect(new Set(ids).size).toBe(2);
      expect(canonicalShell.snapshot.responseAnnotations[1]?.anchor).toEqual(anchorA);
    } finally {
      await harness.dispose();
    }
  });

  it("falls back to splitting annotated event text after a reload when no lossless snapshot exists", async () => {
    const harness = createHubHarness();
    try {
      const session = harness.addSession("thread-reloaded", true);
      const shell = harness.hub.shellFor(session.binding);
      const composed = composeAnnotatedMessage(
        [{ text: "reloaded quote", annotation: "fix" }],
        "Body after reload",
      );
      session.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, composed, { rpcId: "unknown-before-reload" })],
        false,
      );

      const watch = harness.hub.watchCancel(session.binding.sessionId);
      watch.confirmAccepted();
      session.setRunning(false);
      session.eventSource.replace([], false);

      expect(shell.draftSnapshot.text).toBe("Body after reload");
      expect(shell.snapshot.responseAnnotations).toHaveLength(1);
      expect(shell.snapshot.responseAnnotations[0]).toMatchObject({
        text: "reloaded quote",
        annotation: "fix",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("does not duplicate failed sends, restore on rejected cancel, restore kept turns, or restore after a new send", async () => {
    vi.useFakeTimers();
    const harness = createHubHarness({ sendOutcome: "error" });
    try {
      // 1. Failed send already restored by SessionInputShell must not be duplicated on cancel replace.
      const sFailed = harness.addSession("thread-failed", false);
      const shellFailed = harness.hub.shellFor(sFailed.binding);
      shellFailed.setDraft("Will fail to send");
      shellFailed.submit("queue");
      await Promise.resolve();
      await Promise.resolve();
      expect(shellFailed.draftSnapshot.text).toBe("Will fail to send");

      const failedReqId = harness.sentCalls[0]!.requestId;
      sFailed.setPendingSubmissions([
        {
          requestId: failedReqId,
          placement: "transcript",
          text: "Will fail to send",
          attachments: [],
        } as unknown as SessionSnapshot["pendingSubmissions"][number],
      ]);
      const watchFailed = harness.hub.watchCancel(sFailed.binding.sessionId);
      watchFailed.confirmAccepted();
      sFailed.eventSource.replace([], false);
      expect(shellFailed.draftSnapshot.text).toBe("Will fail to send");

      // 2. Rejected cancel (abort) disarms watch.
      harness.setSendOutcome("success");
      const sAbort = harness.addSession("thread-abort", true);
      const shellAbort = harness.hub.shellFor(sAbort.binding);
      sAbort.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Abort test", { rpcId: "req-abort" })],
        false,
      );
      const watchAbort = harness.hub.watchCancel(sAbort.binding.sessionId);
      watchAbort.abort();
      sAbort.setRunning(false);
      sAbort.eventSource.replace([], false);
      expect(shellAbort.draftSnapshot.text).toBe("");

      // 3. Committed turn that stays in rebuilt history is never restored.
      const sKept = harness.addSession("thread-kept", true);
      const shellKept = harness.hub.shellFor(sKept.binding);
      sKept.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Committed prompt", { rpcId: "req-kept" })],
        false,
      );
      const watchKept = harness.hub.watchCancel(sKept.binding.sessionId);
      watchKept.confirmAccepted();
      sKept.eventSource.append(turnEndEntry(3, 1, "aborted"));
      sKept.setRunning(false);
      sKept.eventSource.replace(
        [
          turnStartEntry(1, 1),
          userMessageEntry(2, "Committed prompt"),
          turnEndEntry(3, 1, "aborted"),
        ],
        false,
      );
      expect(shellKept.draftSnapshot.text).toBe("");

      // 4. Grace window expires cleanly when no replace arrives.
      const sExpire = harness.addSession("thread-expire", true);
      const shellExpire = harness.hub.shellFor(sExpire.binding);
      sExpire.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "No rebuild prompt", { rpcId: "req-exp" })],
        false,
      );
      const watchExpire = harness.hub.watchCancel(sExpire.binding.sessionId);
      watchExpire.confirmAccepted();
      sExpire.setRunning(false);
      vi.advanceTimersByTime(6_000);
      sExpire.eventSource.replace([], false);
      expect(shellExpire.draftSnapshot.text).toBe("");

      // 5. Submitting a new prompt clears an older cancel watch.
      const sNewSend = harness.addSession("thread-new-send", true);
      const shellNewSend = harness.hub.shellFor(sNewSend.binding);
      sNewSend.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Old cancelled", { rpcId: "req-old" })],
        false,
      );
      const watchOld = harness.hub.watchCancel(sNewSend.binding.sessionId);
      watchOld.confirmAccepted();
      shellNewSend.setDraft("Brand new prompt");
      shellNewSend.submit("queue");
      await Promise.resolve();
      sNewSend.setRunning(false);
      sNewSend.eventSource.replace([], false);
      expect(shellNewSend.draftSnapshot.text).toBe("");
    } finally {
      await harness.dispose();
    }
  });

  it("handles stop clicked while prompt is still pending before its turn/start arrives", () => {
    const rootCtx = new Context();
    const recovery = new CancelledPromptRecovery({ settleGraceMs: 1_000 });
    try {
      const session = createFakeBinding(rootCtx, SessionId("thread-pending"), true);
      session.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Prior turn"), turnEndEntry(3, 1, "completed")],
        false,
      );
      session.setPendingSubmissions([
        {
          requestId: "req-pending",
          placement: "transcript",
          text: "Sent right before stop",
          attachments: [],
        } as unknown as SessionSnapshot["pendingSubmissions"][number],
      ]);
      recovery.remember(session.binding.sessionId, "req-pending", {
        draft: "Sent right before stop",
        occurrences: [],
        responseAnnotations: [],
        localFiles: [],
      });

      const restoredCalls: unknown[] = [];
      const watch = recovery.beginCancel(session.binding, (items) => {
        restoredCalls.push(items);
      });
      watch.confirmAccepted();

      // The pending turn's own turn/start arrives before it aborts and vanishes on replace.
      session.eventSource.append(turnStartEntry(4, 2));
      session.eventSource.append(
        userMessageEntry(5, "Sent right before stop", { rpcId: "req-pending" }),
      );
      session.eventSource.append(turnEndEntry(6, 2, "aborted"));
      session.setRunning(false);
      session.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Prior turn"), turnEndEntry(3, 1, "completed")],
        false,
      );

      expect(restoredCalls).toHaveLength(1);
      expect(restoredCalls[0]).toEqual([
        {
          kind: "lossless",
          submission: {
            draft: "Sent right before stop",
            occurrences: [],
            responseAnnotations: [],
            localFiles: [],
          },
        },
      ]);
    } finally {
      recovery.dispose();
      void rootCtx.fiber.dispose();
    }
  });

  it("preserves the first cancel baseline and pending drop across repeated Stop clicks", async () => {
    const harness = createHubHarness();
    try {
      // Case A: turn/end (aborted) arrives before running=false; second Stop clicks and its RPC rejects.
      const s1 = harness.addSession("thread-double-stop-a", false);
      const shell1 = harness.hub.shellFor(s1.binding);
      shell1.setDraft("Prompt A before double stop");
      shell1.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(1);
      });
      const reqA = harness.sentCalls[0]!.requestId;
      s1.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Prompt A before double stop", { rpcId: reqA })],
        false,
      );
      s1.setRunning(true);

      const firstWatch = harness.hub.watchCancel(s1.binding.sessionId);
      firstWatch.confirmAccepted();
      s1.eventSource.append(turnEndEntry(3, 1, "aborted"));

      // Running is still true so user clicks Stop again; the redundant cancel rejects (e.g. not-running).
      const secondWatch = harness.hub.watchCancel(s1.binding.sessionId);
      secondWatch.abort();

      s1.setRunning(false);
      s1.eventSource.replace([], false);
      expect(shell1.draftSnapshot.text).toBe("Prompt A before double stop");

      // Case B: replace arrives ahead of running=false (recording pendingDropped); second Stop clicks before idle.
      const s2 = harness.addSession("thread-double-stop-b", false);
      const shell2 = harness.hub.shellFor(s2.binding);
      shell2.setDraft("Prompt B before early replace");
      shell2.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(2);
      });
      const reqB = harness.sentCalls[1]!.requestId;
      s2.eventSource.replace(
        [
          turnStartEntry(1, 1),
          userMessageEntry(2, "Prompt B before early replace", { rpcId: reqB }),
        ],
        false,
      );
      s2.setRunning(true);

      const watchB1 = harness.hub.watchCancel(s2.binding.sessionId);
      s2.eventSource.replace([], false);
      expect(shell2.draftSnapshot.text).toBe("");

      const watchB2 = harness.hub.watchCancel(s2.binding.sessionId);
      watchB1.confirmAccepted();
      watchB2.abort();

      s2.setRunning(false);
      expect(shell2.draftSnapshot.text).toBe("Prompt B before early replace");

      // Case C: both concurrent Stop calls reject -> watch disposes and does not falsely restore.
      const s3 = harness.addSession("thread-double-stop-c", true);
      const shell3 = harness.hub.shellFor(s3.binding);
      s3.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Rejected double stop", { rpcId: "req-c" })],
        false,
      );
      const watchC1 = harness.hub.watchCancel(s3.binding.sessionId);
      const watchC2 = harness.hub.watchCancel(s3.binding.sessionId);
      watchC1.abort();
      watchC2.abort();
      s3.setRunning(false);
      s3.eventSource.replace([], false);
      expect(shell3.draftSnapshot.text).toBe("");
    } finally {
      await harness.dispose();
    }
  });

  it("defers cancelled restoration while composer is claimed/submitting/adjudicating and applies once plain unless superseded by a new send", async () => {
    const harness = createHubHarness();
    let resolveAdjudication: ((outcome: unknown) => void) | undefined;
    const prevGet = (harness.rootCtx as unknown as { get: (name: string) => unknown }).get;
    const lexicon = createSnapshotStore(new Map<string, readonly string[]>());
    (harness.rootCtx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
      if (name === "inputTriggers") {
        return {
          sessionOf: () => ({
            lexicon,
            track: () => {},
            arbitrate: () => "pass",
            adjudicate: () =>
              new Promise((resolve) => {
                resolveAdjudication = resolve;
              }),
            serializeReference: async (_source: string, ref: string) => ref,
            openReference: () => false,
          }),
        };
      }
      return prevGet(name);
    };

    try {
      // Case A: composer is claimed (/model) when drop arrives -> restores losslessly (with File) once dismissed to plain.
      const sClaimed = harness.addSession("thread-claimed", false);
      const shellClaimed = harness.hub.shellFor(sClaimed.binding);
      const img = new File([new Uint8Array([4, 5, 6])], "claimed.png", { type: "image/png" });
      const [staged] = harness.registerDraftFiles(sClaimed.binding.sessionId, [img]);
      shellClaimed.addAttachments([staged!.id]);
      shellClaimed.setDraft("Long prompt interrupted while choosing command");
      shellClaimed.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(1);
      });
      const reqClaimed = harness.sentCalls[0]!.requestId;

      sClaimed.eventSource.replace(
        [
          turnStartEntry(1, 1),
          userMessageEntry(2, "Long prompt interrupted while choosing command", {
            rpcId: reqClaimed,
            imageCount: 1,
          }),
        ],
        false,
      );
      sClaimed.setRunning(true);

      const watchClaimed = harness.hub.watchCancel(sClaimed.binding.sessionId);
      watchClaimed.confirmAccepted();

      // User starts typing a slash command and enters claimed phase while Stop is settling.
      shellClaimed.setDraft("/model");
      const span = shellClaimed.actions.captureInsertion();
      expect(
        shellClaimed.beginCommand(
          {
            name: "model",
            token: "/model",
            submit: async () => ({ kind: "success" }),
          },
          { start: 0, end: 6, draftRev: span.draftRev },
        ),
      ).toBe(true);
      expect(shellClaimed.snapshot.phase).toBe("claimed");

      // Drop arrives while claimed -> must not clobber /model or lose the snapshot.
      sClaimed.setRunning(false);
      sClaimed.eventSource.replace([], false);
      expect(shellClaimed.snapshot.phase).toBe("claimed");
      expect(shellClaimed.draftSnapshot.text).toBe("/model");
      expect(shellClaimed.snapshot.attachmentIds).toEqual([]);

      // User clears /model back to plain -> deferred prompt and local File restore immediately.
      shellClaimed.setDraft("");
      expect(shellClaimed.snapshot.phase).toBe("plain");
      expect(shellClaimed.draftSnapshot.text).toBe(
        "Long prompt interrupted while choosing command",
      );
      expect(shellClaimed.snapshot.attachmentIds).toHaveLength(1);
      expect(harness.createdDraftBatches.at(-1)?.files).toEqual([img]);

      // Case B: drop arrives while a slash command is submitting -> restores once command settles ok to plain.
      const sSubmitting = harness.addSession("thread-submitting", false);
      const shellSubmitting = harness.hub.shellFor(sSubmitting.binding);
      shellSubmitting.setDraft("Prompt during slash submit");
      shellSubmitting.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(2);
      });
      const reqSub = harness.sentCalls[1]!.requestId;
      sSubmitting.eventSource.replace(
        [
          turnStartEntry(1, 1),
          userMessageEntry(2, "Prompt during slash submit", { rpcId: reqSub }),
        ],
        false,
      );
      sSubmitting.setRunning(true);
      const watchSub = harness.hub.watchCancel(sSubmitting.binding.sessionId);
      watchSub.confirmAccepted();

      let resolveCommand!: (outcome: { kind: "success" }) => void;
      const commandPromise = new Promise<{ kind: "success" }>((resolve) => {
        resolveCommand = resolve;
      });
      shellSubmitting.setDraft("/compact");
      const subSpan = shellSubmitting.actions.captureInsertion();
      shellSubmitting.beginCommand(
        {
          name: "compact",
          token: "/compact",
          submit: () => commandPromise,
        },
        { start: 0, end: 8, draftRev: subSpan.draftRev },
      );
      shellSubmitting.submit("queue");
      expect(shellSubmitting.snapshot.phase).toBe("submitting");

      sSubmitting.setRunning(false);
      sSubmitting.eventSource.replace([], false);
      expect(shellSubmitting.draftSnapshot.text).toBe("/compact");

      resolveCommand({ kind: "success" });
      await vi.waitFor(() => {
        expect(shellSubmitting.snapshot.phase).toBe("plain");
        expect(shellSubmitting.draftSnapshot.text).toBe("Prompt during slash submit");
      });

      // Case C: drop arrives during adjudicating, then adjudication falls through to a new plain message -> do not restore old prompt.
      const sAdj = harness.addSession("thread-adjudicating", false);
      const shellAdj = harness.hub.shellFor(sAdj.binding);
      shellAdj.setDraft("Old cancelled prompt");
      shellAdj.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(3);
      });
      const reqAdj = harness.sentCalls[2]!.requestId;
      sAdj.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "Old cancelled prompt", { rpcId: reqAdj })],
        false,
      );
      sAdj.setRunning(true);
      const watchAdj = harness.hub.watchCancel(sAdj.binding.sessionId);
      watchAdj.confirmAccepted();

      shellAdj.setDraft("/plain-text-not-command");
      shellAdj.submit("queue");
      expect(shellAdj.snapshot.phase).toBe("adjudicating");

      sAdj.setRunning(false);
      sAdj.eventSource.replace([], false);

      // Adjudication returns undefined -> falls through to defaultSink as a brand-new message.
      resolveAdjudication?.(undefined);
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(4);
      });
      expect(shellAdj.snapshot.phase).toBe("plain");
      expect(shellAdj.draftSnapshot.text).toBe("");
    } finally {
      await harness.dispose();
    }
  });

  it("retains a running session's attachment snapshot when another session submits many prompts", async () => {
    const harness = createHubHarness();
    try {
      const sessionA = harness.addSession("thread-long-running", false);
      const shellA = harness.hub.shellFor(sessionA.binding);
      const imageA = new File([new Uint8Array([7, 7, 7])], "keep-me.png", { type: "image/png" });
      const [stagedA] = harness.registerDraftFiles(sessionA.binding.sessionId, [imageA]);
      shellA.addAttachments([stagedA!.id]);
      shellA.submit("queue");
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(1);
      });
      const reqA = harness.sentCalls[0]!.requestId;
      sessionA.eventSource.replace(
        [turnStartEntry(1, 1), userMessageEntry(2, "", { rpcId: reqA, imageCount: 1 })],
        false,
      );
      sessionA.setRunning(true);

      // Another session submits 20 prompts (exceeding the previous global cap of 16).
      const sessionB = harness.addSession("thread-noisy", false);
      const shellB = harness.hub.shellFor(sessionB.binding);
      for (let i = 0; i < 20; i += 1) {
        shellB.setDraft(`Noise prompt ${String(i)}`);
        shellB.submit("queue");
      }
      await vi.waitFor(() => {
        expect(harness.sentCalls).toHaveLength(21);
      });

      const watchA = harness.hub.watchCancel(sessionA.binding.sessionId);
      watchA.confirmAccepted();
      sessionA.setRunning(false);
      sessionA.eventSource.replace([], false);

      expect(shellA.snapshot.attachmentIds).toHaveLength(1);
      expect(harness.createdDraftBatches.at(-1)?.files).toEqual([imageA]);
    } finally {
      await harness.dispose();
    }
  });
});

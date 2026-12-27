// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  ISessions,
  SessionBinding,
  SessionFace,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DraftAttachmentId, InputTriggerController } from "../src/client/contract/input.ts";
import { InputHub } from "../src/client/input/hub.ts";
import { SplitPaneController } from "../src/client/split/controller.ts";
import {
  createInitialSplitState,
  openInSplit,
  replacePaneSession,
} from "../src/client/split/state.ts";
import {
  createConversationStore,
  readConversationDraft,
  writeConversationDraft,
} from "../src/client/stores.ts";

const DRAFT_ID = "draft-antigravity-1" as SessionId;
const THREAD_ID = "thread-antigravity-1" as SessionId;
const OTHER_ID = "thread-other-1" as SessionId;

function createBinding(
  root: Context,
  sessionId: SessionId,
): {
  binding: SessionBinding;
  dispose: () => Promise<void>;
} {
  const fiber = root.plugin(() => {});
  const scopeCtx = fiber.ctx.extend();
  const projections = {
    faceOf: () => createSnapshotStore(undefined),
  };
  const session = {
    sessionId,
    getSnapshot: () => ({
      sessionId,
      blank: true,
      running: false,
      removed: false,
      openState: "open" as const,
      subagent: null,
    }),
    projections,
  } as unknown as SessionFace;
  const binding = {
    sessionId,
    session,
    ctx: scopeCtx,
    eventSource: createSnapshotStore({
      entries: [],
      hasMore: false,
      revision: 0,
      change: { kind: "reset" as const },
    }),
  } as unknown as SessionBinding;
  return {
    binding,
    dispose: () => fiber.dispose(),
  };
}

function setupHubHarness() {
  const root = new Context();
  const bindings = new Map<SessionId, { binding: SessionBinding; dispose: () => Promise<void> }>();
  const rebindDraftFiles = vi.fn();
  const releaseDraftAttachment = vi.fn();
  let inputTriggers: InputTriggerController | undefined;

  const sessions = {
    binding: (id: SessionId) => bindings.get(id)?.binding,
    sessionOf: (actx: Context) => {
      for (const entry of bindings.values()) {
        if (entry.binding.ctx === actx) return entry.binding.session;
      }
      return undefined;
    },
    retain: vi.fn((id: SessionId) => ({
      sessionId: id,
      binding: bindings.get(id)?.binding,
      ready: Promise.resolve(),
      release: vi.fn(),
    })),
    list: createSnapshotStore({ items: [], byId: {}, phase: "ready" as const }),
  } as unknown as ISessions;

  const conversation = {
    sendSession: vi.fn(async () => ({ kind: "success" as const })),
    resolveDraftAttachments: vi.fn(() => []),
    createDrafts: vi.fn(() => []),
    serializeDraftAttachments: vi.fn(async () => ({ attachments: [] })),
    rebindDraftFiles,
    releaseDraftAttachment,
    releaseDraftAttachments: vi.fn(),
  };

  (root as unknown as { get: (name: string) => unknown }).get = (name: string) => {
    if (name === "sessions") return sessions;
    if (name === "conversation") return conversation;
    if (name === "inputTriggers" && inputTriggers !== undefined) {
      return { sessionOf: () => inputTriggers };
    }
    return undefined;
  };

  const hub = new InputHub(root, ((key: string) => key) as never);

  const mountBinding = (id: SessionId) => {
    const entry = createBinding(root, id);
    bindings.set(id, entry);
    return entry;
  };

  const unmountBinding = async (id: SessionId) => {
    const entry = bindings.get(id);
    bindings.delete(id);
    await entry?.dispose();
  };

  return {
    root,
    hub,
    conversation,
    mountBinding,
    unmountBinding,
    setInputTriggers: (controller: InputTriggerController | undefined) => {
      inputTriggers = controller;
    },
    rebindDraftFiles,
    releaseDraftAttachment,
    dispose: async () => {
      hub.dispose();
      await root.fiber.dispose();
    },
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("InputHub.handoffDraft across draft session binding", () => {
  let storage: Storage;

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  const initStorage = () => {
    storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    return storage;
  };

  it("preserves typed text, rich Markdown, reference chips, and mid-text caret position across draft -> canonical bind", async () => {
    const store = initStorage();
    const harness = setupHubHarness();
    try {
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const threadEntry = harness.mountBinding(THREAD_ID);

      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      sourceShell.paste("```ts\nconst x = 1;\n```\nfollow-up ");
      expect(
        sourceShell.addFiles(
          [{ source: "file", ref: "src/app.ts", label: "app.ts", clipboardText: "@src/app.ts" }],
          [],
        ),
      ).toBe(true);
      // Place caret mid-sentence via a non-tail edit to verify exact caret preservation.
      const inserted = sourceShell.actions.insertText("mid ", {
        start: 14,
        end: 14,
        draftRev: sourceShell.snapshot.draftRev,
      });
      expect(inserted).toBe(true);
      const beforeSpan = sourceShell.caretSpan();
      const sourceText = sourceShell.snapshot.draft;
      const sourceOccurrences = sourceShell.snapshot.occurrences;
      expect(sourceText).toContain("```ts");
      expect(sourceText).toContain("follow-up");
      expect(sourceOccurrences).toHaveLength(1);
      expect(beforeSpan.start).toBeLessThan(sourceShell.editor.detectText.length);

      harness.hub.handoffDraft(DRAFT_ID, THREAD_ID);

      const targetShell = harness.hub.shellFor(threadEntry.binding);
      expect(targetShell.snapshot.draft).toBe(sourceText);
      expect(targetShell.snapshot.occurrences).toHaveLength(1);
      expect(targetShell.snapshot.occurrences[0]?.ref).toBe("src/app.ts");
      expect(targetShell.caretSpan()).toEqual(beforeSpan);
      expect(readConversationDraft(THREAD_ID).text).toBe(sourceText);
      expect(readConversationDraft(THREAD_ID).references).toHaveLength(1);

      // Source draft is cleared and removed from localStorage, and disposing it leaves no orphaned key.
      expect(sourceShell.snapshot.draft).toBe("");
      expect(store.getItem(`dsh.conversation.${DRAFT_ID}`)).toBeNull();
      await harness.unmountBinding(DRAFT_ID);
      expect(store.getItem(`dsh.conversation.${DRAFT_ID}`)).toBeNull();
    } finally {
      await harness.dispose();
    }
  });

  it("transfers draft attachments and response annotations without releasing them when draft disposes", async () => {
    initStorage();
    const harness = setupHubHarness();
    try {
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const threadEntry = harness.mountBinding(THREAD_ID);

      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      const img1 = "att-img-1" as DraftAttachmentId;
      const file1 = "att-file-1" as DraftAttachmentId;
      expect(sourceShell.addAttachments([img1, file1])).toBe(true);
      const annotationId = sourceShell.addResponseAnnotation({
        text: "quoted passage",
        annotation: "double-check this",
      });
      expect(annotationId).toBeDefined();

      harness.hub.handoffDraft(DRAFT_ID, THREAD_ID);

      const targetShell = harness.hub.shellFor(threadEntry.binding);
      expect(targetShell.snapshot.attachmentIds).toEqual([img1, file1]);
      expect(targetShell.snapshot.responseAnnotations).toHaveLength(1);
      expect(targetShell.snapshot.responseAnnotations[0]?.text).toBe("quoted passage");
      expect(targetShell.snapshot.responseAnnotations[0]?.annotation).toBe("double-check this");
      expect(harness.rebindDraftFiles).toHaveBeenCalledTimes(1);
      expect(harness.rebindDraftFiles).toHaveBeenCalledWith(THREAD_ID, [img1, file1]);

      // Disposing the superseded draft binding must NOT release transferred attachments.
      await harness.unmountBinding(DRAFT_ID);
      expect(harness.releaseDraftAttachment).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  it("persists the draft for the canonical session when target has no live binding yet", async () => {
    const store = initStorage();
    const harness = setupHubHarness();
    try {
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      sourceShell.setDraft("typed while switching away");

      harness.hub.handoffDraft(DRAFT_ID, THREAD_ID);

      expect(readConversationDraft(THREAD_ID)).toEqual({
        text: "typed while switching away",
        references: [],
      });
      expect(store.getItem(`dsh.conversation.${DRAFT_ID}`)).toBeNull();

      // Opening the canonical session later automatically restores the transferred draft.
      const threadEntry = harness.mountBinding(THREAD_ID);
      const targetShell = harness.hub.shellFor(threadEntry.binding);
      expect(targetShell.snapshot.draft).toBe("typed while switching away");
    } finally {
      await harness.dispose();
    }
  });

  it("migrates persisted localStorage drafts even when the draft binding already disposed", async () => {
    const store = initStorage();
    const harness = setupHubHarness();
    try {
      writeConversationDraft(DRAFT_ID, { text: "stored draft only", references: [] });
      const threadEntry = harness.mountBinding(THREAD_ID);

      harness.hub.handoffDraft(DRAFT_ID, THREAD_ID);

      const targetShell = harness.hub.shellFor(threadEntry.binding);
      expect(targetShell.snapshot.draft).toBe("stored draft only");
      expect(readConversationDraft(THREAD_ID).text).toBe("stored draft only");
      expect(store.getItem(`dsh.conversation.${DRAFT_ID}`)).toBeNull();
    } finally {
      await harness.dispose();
    }
  });

  it("does not clobber existing target input on duplicate handoffs and skips busy command flights", async () => {
    initStorage();
    const harness = setupHubHarness();
    try {
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const threadEntry = harness.mountBinding(THREAD_ID);

      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      const targetShell = harness.hub.shellFor(threadEntry.binding);
      sourceShell.setDraft("from draft");
      targetShell.setDraft("already typed on target");

      harness.hub.handoffDraft(DRAFT_ID, THREAD_ID);
      expect(targetShell.snapshot.draft).toBe("already typed on target");
      expect(sourceShell.snapshot.draft).toBe("from draft");

      // Busy slash adjudication on source must not have its draft cleared out mid-flight.
      const pendingAdjudication = new Promise<undefined>(() => {});
      harness.setInputTriggers({
        track: vi.fn(),
        arbitrate: () => "pass" as const,
        onSpace: () => false,
        serializeReference: async (_s: string, ref: string) => ref,
        openReference: () => false,
        adjudicate: () => pendingAdjudication,
        lexicon: createSnapshotStore(new Map()),
      } as unknown as InputTriggerController);

      targetShell.setDraft("");
      sourceShell.setDraft("/plan check");
      sourceShell.submit("queue");
      expect(sourceShell.snapshot.phase).toBe("adjudicating");

      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(targetShell.snapshot.draft).toBe("");
      expect(sourceShell.snapshot.draft).toBe("/plan check");
    } finally {
      await harness.dispose();
    }
  });

  it("preserves source draft when target rejects or localStorage write fails", async () => {
    const store = initStorage();
    const harness = setupHubHarness();
    try {
      // 1. Live source -> unmounted target that already has persisted text.
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      sourceShell.setDraft("live source draft");
      sourceShell.persistCurrentDraft();
      writeConversationDraft(THREAD_ID, { text: "existing target draft", references: [] });

      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(sourceShell.snapshot.draft).toBe("live source draft");
      expect(readConversationDraft(DRAFT_ID).text).toBe("live source draft");
      expect(readConversationDraft(THREAD_ID).text).toBe("existing target draft");

      // 2. Live source -> unmounted empty target when storage write fails (e.g., QuotaExceededError).
      store.removeItem(`dsh.conversation.${THREAD_ID}`);
      const failingStorage: Storage = {
        ...store,
        get length() {
          return store.length;
        },
        key: (index) => store.key(index),
        getItem: (key) => store.getItem(key),
        removeItem: (key) => store.removeItem(key),
        clear: () => store.clear(),
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      };
      vi.stubGlobal("localStorage", failingStorage);

      expect(writeConversationDraft(THREAD_ID, { text: "probe", references: [] })).toBe(false);
      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(sourceShell.snapshot.draft).toBe("live source draft");
      expect(store.getItem(`dsh.conversation.${DRAFT_ID}`)).not.toBeNull();

      // 3. Stored-only source -> unmounted empty target when storage write fails.
      await harness.unmountBinding(DRAFT_ID);
      vi.stubGlobal("localStorage", store);
      expect(
        writeConversationDraft(DRAFT_ID, { text: "stored source draft", references: [] }),
      ).toBe(true);
      vi.stubGlobal("localStorage", failingStorage);

      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(readConversationDraft(DRAFT_ID).text).toBe("stored source draft");

      // 4. Stored-only source -> mounted target that already has content.
      vi.stubGlobal("localStorage", store);
      const threadEntry = harness.mountBinding(THREAD_ID);
      const targetShell = harness.hub.shellFor(threadEntry.binding);
      targetShell.setDraft("target already occupied");

      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(readConversationDraft(DRAFT_ID).text).toBe("stored source draft");
      expect(targetShell.snapshot.draft).toBe("target already occupied");

      // 5. Live source holding attachments or response annotations (alone or mixed with text)
      // cannot partially persist to an unmounted target.
      await harness.unmountBinding(THREAD_ID);
      store.removeItem(`dsh.conversation.${THREAD_ID}`);
      const attDraftEntry = harness.mountBinding(DRAFT_ID);
      const attSourceShell = harness.hub.shellFor(attDraftEntry.binding);
      const onlyAtt = "att-only-1" as DraftAttachmentId;
      attSourceShell.setDraft("mixed text with attachment");
      attSourceShell.persistCurrentDraft();
      expect(attSourceShell.addAttachments([onlyAtt])).toBe(true);
      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(attSourceShell.snapshot.draft).toBe("mixed text with attachment");
      expect(attSourceShell.snapshot.attachmentIds).toEqual([onlyAtt]);
      expect(readConversationDraft(DRAFT_ID).text).toBe("mixed text with attachment");
      expect(readConversationDraft(THREAD_ID).text).toBe("");

      expect(attSourceShell.removeAttachment(onlyAtt)).toBe(true);
      const annotationId = attSourceShell.addResponseAnnotation({
        text: "quoted reply",
        annotation: "keep me",
      });
      expect(annotationId).toBeDefined();
      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(attSourceShell.snapshot.draft).toBe("mixed text with attachment");
      expect(attSourceShell.snapshot.responseAnnotations).toHaveLength(1);
      expect(readConversationDraft(DRAFT_ID).text).toBe("mixed text with attachment");
      expect(readConversationDraft(THREAD_ID).text).toBe("");

      // 6. Mounted target (both fallback writer and bound view store) must confirm storage
      // persistence before mutating target or deleting the source backup.
      attSourceShell.clearResponseAnnotations();
      const mountedTargetEntry = harness.mountBinding(THREAD_ID);
      const mountedTargetShell = harness.hub.shellFor(mountedTargetEntry.binding);
      vi.stubGlobal("localStorage", failingStorage);

      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
      expect(mountedTargetShell.snapshot.draft).toBe("");
      expect(attSourceShell.snapshot.draft).toBe("mixed text with attachment");
      expect(readConversationDraft(DRAFT_ID).text).toBe("mixed text with attachment");

      // Bound view store subscriber swallows localStorage errors; handoff must still reject.
      vi.stubGlobal("localStorage", store);
      const targetViewStore = createConversationStore().create(THREAD_ID);
      const unbindViewStore = mountedTargetShell.bindDraftPersistence(
        targetViewStore.actions.setDraft,
      );
      try {
        vi.stubGlobal("localStorage", failingStorage);
        expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
        expect(mountedTargetShell.snapshot.draft).toBe("");
        expect(targetViewStore.getSnapshot().draft).toBe("");
        expect(attSourceShell.snapshot.draft).toBe("mixed text with attachment");
        expect(readConversationDraft(DRAFT_ID).text).toBe("mixed text with attachment");

        // Stored-only source -> mounted target with failing localStorage must also preserve source.
        await harness.unmountBinding(DRAFT_ID);
        expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(false);
        expect(mountedTargetShell.snapshot.draft).toBe("");
        expect(readConversationDraft(DRAFT_ID).text).toBe("mixed text with attachment");
      } finally {
        unbindViewStore();
      }
    } finally {
      await harness.dispose();
    }
  });

  it("defers busy source handoff until adjudication settles, then transfers draft and invokes continuation", async () => {
    const store = initStorage();
    const harness = setupHubHarness();
    try {
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const threadEntry = harness.mountBinding(THREAD_ID);
      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      const targetShell = harness.hub.shellFor(threadEntry.binding);

      let rejectAdjudication: ((error: Error) => void) | undefined;
      harness.setInputTriggers({
        track: vi.fn(),
        arbitrate: () => "pass" as const,
        onSpace: () => false,
        serializeReference: async (_s: string, ref: string) => ref,
        openReference: () => false,
        adjudicate: () =>
          new Promise<undefined>((_resolve, reject) => {
            rejectAdjudication = reject;
          }),
        lexicon: createSnapshotStore(new Map()),
      } as unknown as InputTriggerController);

      const attId = "att-busy-1" as DraftAttachmentId;
      sourceShell.setDraft("/plan verify");
      expect(sourceShell.addAttachments([attId])).toBe(true);
      sourceShell.submit("queue");
      expect(sourceShell.snapshot.phase).toBe("adjudicating");

      const onDeferredComplete = vi.fn();
      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID, { onDeferredComplete })).toBe(false);
      expect(targetShell.snapshot.draft).toBe("");
      expect(onDeferredComplete).not.toHaveBeenCalled();

      // When adjudication fails, source returns to plain with its draft intact and
      // the deferred handoff transfers everything to targetShell before invoking onDeferredComplete.
      rejectAdjudication?.(new Error("trigger timeout"));
      await Promise.resolve();
      await Promise.resolve();

      expect(sourceShell.snapshot.phase).toBe("plain");
      expect(targetShell.snapshot.draft).toBe("/plan verify");
      expect(targetShell.snapshot.attachmentIds).toEqual([attId]);
      expect(readConversationDraft(THREAD_ID).text).toBe("/plan verify");
      expect(sourceShell.snapshot.draft).toBe("");
      expect(store.getItem(`dsh.conversation.${DRAFT_ID}`)).toBeNull();
      expect(onDeferredComplete).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  it("preserves in-flight and failed attachment replacement states across draft handoff", async () => {
    initStorage();
    const harness = setupHubHarness();
    try {
      const draftEntry = harness.mountBinding(DRAFT_ID);
      const threadEntry = harness.mountBinding(THREAD_ID);
      const sourceShell = harness.hub.shellFor(draftEntry.binding);
      const targetShell = harness.hub.shellFor(threadEntry.binding);

      const inFlightId = "att-img-replacing" as DraftAttachmentId;
      const failedId = "att-img-failed" as DraftAttachmentId;
      const replacedId = "att-img-replaced" as DraftAttachmentId;
      expect(sourceShell.addAttachments([inFlightId, failedId])).toBe(true);
      expect(sourceShell.beginAttachmentReplacement(inFlightId)).toBe(true);
      expect(sourceShell.beginAttachmentReplacement(failedId)).toBe(true);
      expect(sourceShell.finishAttachmentReplacement(failedId, null, "upload failed")).toBe(false);

      expect(harness.hub.handoffDraft(DRAFT_ID, THREAD_ID)).toBe(true);

      // Both in-flight and failed replacement guards must survive on targetShell.
      expect(targetShell.snapshot.attachmentIds).toEqual([inFlightId, failedId]);
      expect(targetShell.snapshot.replacingAttachmentIds).toEqual([inFlightId]);
      expect(targetShell.snapshot.failedReplacementAttachments).toEqual({
        [failedId]: "upload failed",
      });

      // Submitting must stay blocked while replacement is in-flight or failed.
      targetShell.submit("queue");
      expect(harness.conversation.sendSession).not.toHaveBeenCalled();

      // In-flight replacement callback resolves to targetShell and commits cleanly.
      const owner = harness.hub.resolveAttachmentReplacementTarget(
        DRAFT_ID,
        sourceShell,
        inFlightId,
      );
      expect(owner.sessionId).toBe(THREAD_ID);
      expect(owner.shell).toBe(targetShell);
      expect(owner.shell?.finishAttachmentReplacement(inFlightId, replacedId)).toBe(true);
      harness.hub.clearAttachmentReplacementTarget(inFlightId);

      expect(targetShell.snapshot.attachmentIds).toEqual([replacedId, failedId]);
      expect(targetShell.snapshot.replacingAttachmentIds).toBeUndefined();
      // Failed replacement on failedId still blocks submission until removed/retried.
      targetShell.submit("queue");
      expect(harness.conversation.sendSession).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
});

describe("split pane session replacement on draft bind", () => {
  it("replaces a draft session id in place across focused or unfocused split panes", () => {
    const twoPanes = openInSplit(createInitialSplitState(OTHER_ID), {
      sessionId: DRAFT_ID,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    const unfocusedDraft = { ...twoPanes, focusedPaneId: "pane-1" };

    const replaced = replacePaneSession(unfocusedDraft, DRAFT_ID, THREAD_ID);
    expect(replaced.panes.map((pane) => pane.sessionId)).toEqual([OTHER_ID, THREAD_ID]);
    expect(replaced.focusedPaneId).toBe("pane-1");

    // If canonical thread is already open in another pane, close the superseded draft pane.
    const dupState = {
      ...openInSplit(twoPanes, {
        sessionId: THREAD_ID,
        targetPaneId: "pane-2",
        intent: "split-right",
        maxPanes: 3,
      }),
      focusedPaneId: "pane-2",
    };
    const deduped = replacePaneSession(dupState, DRAFT_ID, THREAD_ID);
    expect(deduped.panes.map((pane) => pane.sessionId)).toEqual([OTHER_ID, THREAD_ID]);
    expect(deduped.focusedPaneId).toBe("pane-3");
  });

  it("retains the canonical session in SplitPaneController without pruning the unfocused pane", () => {
    const released: SessionId[] = [];
    const retained: SessionId[] = [];
    const listStore = createSnapshotStore({
      phase: "ready" as const,
      items: [],
      byId: {
        [OTHER_ID]: { id: OTHER_ID, retainedBy: { mainView: 1 } },
        [DRAFT_ID]: { id: DRAFT_ID, retainedBy: {} },
        [THREAD_ID]: { id: THREAD_ID, retainedBy: {} },
      },
    });
    const sessions = {
      list: listStore,
      binding: () => undefined,
      retain: (sessionId: SessionId) => {
        retained.push(sessionId);
        return {
          sessionId,
          ready: Promise.resolve(),
          release: () => {
            released.push(sessionId);
          },
        } as unknown as SessionReference;
      },
    } as unknown as ISessions;

    const controller = new SplitPaneController({
      sessions,
      openMainSession: vi.fn(),
    });
    try {
      controller.setMaxPanes(2);
      controller.openInSplit({
        sessionId: DRAFT_ID,
        targetPaneId: "pane-1",
        intent: "split-right",
        maxPanes: 2,
      });
      controller.focusPane("pane-1");

      expect(controller.replaceSession(DRAFT_ID, THREAD_ID)).toBe(true);
      expect(controller.snapshot.getSnapshot().panes.map((pane) => pane.sessionId)).toEqual([
        OTHER_ID,
        THREAD_ID,
      ]);
      expect(retained).toContain(THREAD_ID);
      expect(released).toContain(DRAFT_ID);
    } finally {
      controller.dispose();
    }
  });
});

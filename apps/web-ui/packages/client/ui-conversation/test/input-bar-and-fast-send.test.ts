// @vitest-environment jsdom
import { Profiler, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionFace } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ComposerBlocks } from "../src/client/contract/composer-blocks.ts";
import type { InputState, SessionInputResolver } from "../src/client/contract/input.ts";
import { ConversationController } from "../src/client/service.ts";
import { InputBar } from "../src/client/skeleton/InputBar.tsx";
import type { ComposerBarProps } from "../src/client/contract/slots.ts";
import { bindSnapshotSelector } from "../../ui-renderer/src/client/bind.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createSessionFaceStub() {
  const beginSubmission = vi.fn(() => ({
    requestId: "req-fast-1",
    abandon: vi.fn(),
  }));
  const prompt = vi.fn(async () => ({
    ok: true as const,
    value: { accepted: true as const },
  }));
  const session = {
    sessionId: SessionId("fast-send-session"),
    getSnapshot: () => ({ subagent: null }),
    beginSubmission,
    prompt,
  } as unknown as SessionFace;
  return { session, beginSubmission, prompt };
}

describe("Track 5 typing isolation & non-blocking send", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("dispatches non-attachment sendSession immediately without waiting for nextPaint/rAF", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const ctx = new Context();
    const controller = new ConversationController(ctx, {
      input: {} as SessionInputResolver,
      blocks: {} as ComposerBlocks,
      maxConcurrentFileUploads: 2,
    });
    const { session, beginSubmission, prompt } = createSessionFaceStub();

    try {
      const outcomePromise = controller.sendSession(session, "hello fast path", [], "queue");
      // Optimistic echo and RPC dispatch happen immediately without waiting for rAF / setTimeout.
      expect(beginSubmission).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledWith(
        [{ type: "text", text: "hello fast path" }],
        "queue",
        undefined,
        "req-fast-1",
        undefined,
      );
      expect(rafCallbacks).toHaveLength(0);
      await expect(outcomePromise).resolves.toEqual({ kind: "success" });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("avoids re-rendering InputBar on regular keystrokes after the empty-to-non-empty transition", () => {
    class MockResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });

    const inputStore = createSnapshotStore<InputState>({
      draft: "",
      attachmentIds: [],
      responseAnnotations: [],
      draftRev: 0,
      phase: "plain",
      occurrences: [],
      queue: [],
    });
    const useInput = bindSnapshotSelector(inputStore);
    const pendingDraftStore = createSnapshotStore("");
    const usePendingDraftText = bindSnapshotSelector(pendingDraftStore);
    const usePendingResumes = bindSnapshotSelector(
      createSnapshotStore<readonly { sessionId: string; turnId: string }[]>([]),
    );
    const sessionStore = createSnapshotStore({
      promptError: null,
      running: false,
      subagent: null,
      removed: false,
    });
    const useSession = bindSnapshotSelector(sessionStore);
    const fileUploadsStore = createSnapshotStore({});
    const useFileUploads = bindSnapshotSelector(fileUploadsStore);
    const noticesStore = createSnapshotStore(null);
    const useNotices = bindSnapshotSelector(noticesStore);
    const busyEnterStore = createSnapshotStore("queue" as const);
    const useBusyEnter = bindSnapshotSelector(busyEnterStore);
    const lexiconStore = createSnapshotStore(new Map());
    const useLexicon = bindSnapshotSelector(lexiconStore);
    const launcherStore = createSnapshotStore<string | null>(null);
    const useMenuLauncher = bindSnapshotSelector(launcherStore);
    const stopKeysStore = createSnapshotStore<readonly string[]>([]);
    const useStopShortcut = bindSnapshotSelector(stopKeysStore);

    let commitCount = 0;
    const renderSlot = vi.fn(() => null);

    const props: ComposerBarProps = {
      sessionId: SessionId("typing-session"),
      variant: "composer",
      useSession: useSession as unknown as ComposerBarProps["useSession"],
      useInput: useInput as unknown as ComposerBarProps["useInput"],
      inputActions: {
        captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
        bindPrimaryAction: () => () => {},
        insertText: () => true,
        setDraft: () => {},
        persistDraft: () => {},
        addAttachments: () => true,
        removeAttachment: () => {},
        pruneAttachments: () => {},
        addResponseAnnotation: () => undefined,
        updateResponseAnnotation: () => {},
        removeResponseAnnotation: () => {},
        clearResponseAnnotations: () => {},
        hoverResponseAnnotation: () => {},
        submit: () => {},
      },
      keyboard: undefined,
      pendingDraft: undefined,
      registerFileIntake: () => () => {},
      addFiles: () => null,
      removeAttachment: () => {},
      resolveDraftAttachments: () => [],
      retryFileUpload: () => {},
      revealResponseAnnotation: () => {},
      toggleCommandMenu: () => {},
      stop: () => {},
      t: ((key: string) => key) as ComposerBarProps["t"],
      renderSlot: renderSlot as unknown as ComposerBarProps["renderSlot"],
      usePendingDraftText: usePendingDraftText as ComposerBarProps["usePendingDraftText"],
      usePendingResumes,
      useBusyEnter: useBusyEnter as ComposerBarProps["useBusyEnter"],
      useFileUploads: useFileUploads as ComposerBarProps["useFileUploads"],
      useNotices: useNotices as ComposerBarProps["useNotices"],
      useLexicon: useLexicon as ComposerBarProps["useLexicon"],
      useMenuLauncher: useMenuLauncher as ComposerBarProps["useMenuLauncher"],
      useStopShortcut: useStopShortcut as ComposerBarProps["useStopShortcut"],
      useProjection: (() => undefined) as unknown as ComposerBarProps["useProjection"],
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          createElement(
            Profiler,
            {
              id: "input-bar",
              onRender: () => {
                commitCount += 1;
              },
            },
            createElement(InputBar, props),
          ),
        );
      });

      // Character 1 flips empty -> non-empty (enables Send button and hides placeholder).
      act(() => {
        const prev = inputStore.getSnapshot();
        inputStore.set({ ...prev, draft: "H", draftRev: 1 });
      });
      const commitsAfterFirstChar = commitCount;
      expect(commitsAfterFirstChar).toBeGreaterThanOrEqual(2);

      // Characters 2..30 update draft & draftRev in the store; InputBar must NOT re-render once!
      const text = "Hello world, fast 120fps typing";
      act(() => {
        for (let i = 2; i <= text.length; i += 1) {
          const prev = inputStore.getSnapshot();
          inputStore.set({ ...prev, draft: text.slice(0, i), draftRev: i });
        }
      });

      expect(commitCount).toBe(commitsAfterFirstChar);

      act(() => {
        root.unmount();
      });
    } finally {
      if (originalFonts) {
        Object.defineProperty(document, "fonts", originalFonts);
      } else {
        delete (document as { fonts?: unknown }).fonts;
      }
    }
  });
});

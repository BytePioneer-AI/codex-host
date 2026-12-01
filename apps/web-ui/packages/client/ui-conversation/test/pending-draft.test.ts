import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionBinding } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { $getSelection, $isRangeSelection } from "lexical";
import { describe, expect, it } from "vitest";
import { $selectDetectPoints } from "../src/client/input/editor/span-map.ts";
import { InputHub } from "../src/client/input/hub.ts";
import { PendingDraftBuffer } from "../src/client/input/pending-draft.ts";

describe("PendingDraftBuffer", () => {
  it("preserves typed text across retries and workspace switches, and clears on cancel or handoff", () => {
    const buffer = new PendingDraftBuffer();
    try {
      buffer.syncCreation({ state: "creating", token: 1 });
      buffer.paste("hello while creating");
      expect(buffer.text.getSnapshot()).toBe("hello while creating");

      // Failure and retry keep the same token and preserve typed text.
      buffer.syncCreation({ state: "error", token: 1 });
      buffer.syncCreation({ state: "creating", token: 1 });
      expect(buffer.text.getSnapshot()).toBe("hello while creating");

      // Successful handoff returns the draft and clears the buffer.
      expect(buffer.take()).toEqual({ text: "hello while creating", modified: true });
      expect(buffer.text.getSnapshot()).toBe("");
      expect(buffer.take()).toBeUndefined();

      // Navigating away resets to idle and discards unsent pending text.
      buffer.syncCreation({ state: "creating", token: 2 });
      buffer.paste("discard me");
      buffer.syncCreation({ state: "idle" });
      expect(buffer.text.getSnapshot()).toBe("");
      expect(buffer.take()).toBeUndefined();
    } finally {
      buffer.dispose();
    }
  });

  it("seeds initialPrompt without marking it modified until the user edits", () => {
    const buffer = new PendingDraftBuffer();
    try {
      buffer.syncCreation({ state: "creating", token: 3, initialPrompt: "seed prompt" });
      expect(buffer.text.getSnapshot()).toBe("seed prompt");
      expect(buffer.take()).toEqual({ text: "seed prompt", modified: false });

      buffer.syncCreation({ state: "creating", token: 4, initialPrompt: "seed prompt" });
      buffer.paste(" + edit");
      expect(buffer.take()).toEqual({ text: "seed prompt + edit", modified: true });
    } finally {
      buffer.dispose();
    }
  });

  it("preserves caret and backward selection direction through InputHub.adoptPendingDraft()", () => {
    const buffer = new PendingDraftBuffer();
    const disposers: Array<() => void> = [];
    const createBinding = (id: string): SessionBinding => {
      const sessionId = id as SessionId;
      const inbox = createSnapshotStore(undefined);
      const session = {
        sessionId,
        getSnapshot: () => ({ sessionId, blank: true, running: false, openState: "open" }),
        projections: { faceOf: () => inbox },
      };
      const actx = {
        effect: (fn: () => (() => void) | void) => {
          const cleanup = fn();
          if (typeof cleanup === "function") disposers.push(cleanup);
        },
        on: () => () => {},
        inject: () => {},
      } as unknown as Context;
      return { sessionId, session, ctx: actx } as unknown as SessionBinding;
    };

    const bindings = new Map<SessionId, SessionBinding>();
    const sessions = {
      binding: (id: SessionId) => bindings.get(id),
      sessionOf: () => undefined,
    };
    const rootCtx = {
      get: (name: string) => (name === "sessions" ? sessions : undefined),
    } as unknown as Context;
    const hub = new InputHub(rootCtx, ((k: string) => k) as never, buffer);

    try {
      // 1. Plain handoff (no options) preserves backward selection direction.
      const b1 = createBinding("session-plain");
      bindings.set(b1.sessionId, b1);
      buffer.syncCreation({ state: "creating", token: 5 });
      buffer.paste("hello world");
      buffer.editor.update(
        () => {
          $selectDetectPoints({ anchor: 11, focus: 6 });
        },
        { discrete: true },
      );

      expect(hub.adoptPendingDraft(b1)).toBe("applied");
      expect(buffer.selection).toBeNull();
      const shell1 = hub.shellFor(b1);
      expect(shell1.snapshot.draft).toBe("hello world");
      const range1 = shell1.editor.getEditorState().read(() => {
        const sel = $getSelection();
        return $isRangeSelection(sel)
          ? { backward: sel.isBackward(), text: sel.getTextContent() }
          : null;
      });
      expect(range1).toEqual({ backward: true, text: "world" });

      // 2. Modified handoff with DraftInitializationOptions preserves mid-draft caret.
      const b2 = createBinding("session-modified");
      bindings.set(b2.sessionId, b2);
      buffer.syncCreation({ state: "creating", token: 6, initialPrompt: "seed" });
      buffer.paste(" edited");
      buffer.editor.update(
        () => {
          $selectDetectPoints({ anchor: 4, focus: 4 });
        },
        { discrete: true },
      );

      expect(hub.adoptPendingDraft(b2, { prompt: "seed", clearPreviousDraft: true })).toBe(
        "applied",
      );
      const shell2 = hub.shellFor(b2);
      expect(shell2.snapshot.draft).toBe("seed edited");
      expect(
        shell2.editor.getEditorState().read(() => {
          const sel = $getSelection();
          return $isRangeSelection(sel) ? sel.anchor.offset : null;
        }),
      ).toBe(4);

      // 3. Unchanged seeded prompt preserves user caret moved before creation finished.
      const b3 = createBinding("session-unchanged");
      bindings.set(b3.sessionId, b3);
      buffer.syncCreation({ state: "creating", token: 7, initialPrompt: "seed prompt" });
      buffer.editor.update(
        () => {
          $selectDetectPoints({ anchor: 5, focus: 5 });
        },
        { discrete: true },
      );

      expect(hub.adoptPendingDraft(b3, { prompt: "seed prompt", clearPreviousDraft: true })).toBe(
        "applied",
      );
      const shell3 = hub.shellFor(b3);
      expect(shell3.snapshot.draft).toBe("seed prompt");
      expect(
        shell3.editor.getEditorState().read(() => {
          const sel = $getSelection();
          return $isRangeSelection(sel) ? sel.anchor.offset : null;
        }),
      ).toBe(5);
    } finally {
      for (const dispose of disposers) dispose();
      buffer.dispose();
    }
  });
});

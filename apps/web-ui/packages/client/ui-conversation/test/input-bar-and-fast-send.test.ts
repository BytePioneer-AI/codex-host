import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionFace } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ComposerBlocks } from "../src/client/contract/composer-blocks.ts";
import type { SessionInputResolver } from "../src/client/contract/input.ts";
import { ConversationController } from "../src/client/service.ts";
import { focusDraftEditor } from "../src/client/input/editor/view-binding.ts";
import type { DraftEditorHandle } from "../src/client/contract/draft-editor.ts";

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

describe("non-blocking sendSession fast path", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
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
});

describe("focusDraftEditor", () => {
  it("forwards end placement to editor.focus and reveals selection", () => {
    const focus = vi.fn();
    const revealSelection = vi.fn();
    const editor = { focus } as unknown as DraftEditorHandle;

    focusDraftEditor(editor, revealSelection, "end");
    expect(focus).toHaveBeenCalledWith("end");
    expect(revealSelection).toHaveBeenCalledTimes(1);

    focusDraftEditor(editor, revealSelection);
    expect(focus).toHaveBeenLastCalledWith(undefined);
    expect(revealSelection).toHaveBeenCalledTimes(2);
  });
});

// @vitest-environment jsdom
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  $getRoot,
  $isParagraphNode,
  $isTextNode,
  BEFORE_INPUT_COMMAND,
  UNDO_COMMAND,
} from "lexical";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAFT_PERSIST_DEBOUNCE_MS, SessionInputShell } from "../src/client/input/facade.ts";
import { readConversationDraft, writeConversationDraft } from "../src/client/stores.ts";
import type { DraftSnapshot } from "../src/client/contract/draft-editor.ts";
import type {
  InputTriggerController,
  PickOutcome,
  SubmitOutcome,
} from "../src/client/contract/input.ts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

function createShell(
  options: {
    track?: ReturnType<typeof vi.fn>;
    fallbackPersistDraft?: (draft: DraftSnapshot) => void;
    retainSession?: () => { release(): void } | undefined;
    defaultSink?: () => Promise<SubmitOutcome>;
    adjudicate?: () => Promise<PickOutcome>;
  } = {},
) {
  const track = options.track ?? vi.fn();
  const inputTriggers = {
    track,
    arbitrate: () => "pass" as const,
    onSpace: () => false,
    serializeReference: async (_source: string, ref: string) => ref,
    openReference: () => false,
    adjudicate: options.adjudicate ?? (async () => undefined),
    lexicon: createSnapshotStore(new Map()),
  } as unknown as InputTriggerController;

  const defaultSink = vi.fn(options.defaultSink ?? (async () => ({ kind: "success" as const })));
  const shell = new SessionInputShell({
    actx: {} as Context,
    inputTriggers: () => inputTriggers,
    defaultSink,
    commandAttachments: {
      serialize: async () => [],
      release: () => {},
      unsupportedNotice: () => "",
    },
    ...(options.fallbackPersistDraft === undefined
      ? {}
      : { fallbackPersistDraft: options.fallbackPersistDraft }),
    ...(options.retainSession === undefined ? {} : { retainSession: options.retainSession }),
  });
  return { shell, track, defaultSink };
}

describe("SessionInputShell draft persistence debouncing and IME trigger deferral", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("coalesces rapid draft edits and flushes on debounce, unbind, unload, submit, and dispose", async () => {
    vi.useFakeTimers();
    const { shell } = createShell();
    const writer = vi.fn();
    const unbind = shell.bindDraftPersistence(writer);

    // Rapid edits coalesce into a single write after the debounce window.
    shell.setDraft("#a");
    shell.setDraft("#ab");
    shell.setDraft("#abc");
    expect(writer).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DRAFT_PERSIST_DEBOUNCE_MS);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenLastCalledWith({ text: "#abc", references: [] });

    // Unbinding (session switch) flushes immediately.
    shell.setDraft("draft before switch");
    expect(writer).toHaveBeenCalledTimes(1);
    unbind();
    expect(writer).toHaveBeenCalledTimes(2);
    expect(writer).toHaveBeenLastCalledWith({ text: "draft before switch", references: [] });

    // Page unload flushes pending edits immediately.
    const writer2 = vi.fn();
    shell.bindDraftPersistence(writer2);
    shell.setDraft("before pagehide");
    expect(writer2).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    expect(writer2).toHaveBeenCalledTimes(1);
    expect(writer2).toHaveBeenLastCalledWith({ text: "before pagehide", references: [] });

    // Submit clears the draft and coalesces draft persistence into a single deferred microtask write.
    const callsBeforeSubmit = writer2.mock.calls.length;
    shell.setDraft("send me");
    shell.submit("queue");
    expect(writer2).toHaveBeenCalledTimes(callsBeforeSubmit);
    await Promise.resolve();
    expect(writer2).toHaveBeenCalledTimes(callsBeforeSubmit + 1);
    expect(writer2).toHaveBeenLastCalledWith({ text: "", references: [] });

    // An immediate pagehide before the microtask still flushes the cleared draft synchronously.
    shell.setDraft("send before unload");
    shell.submit("queue");
    expect(writer2).toHaveBeenCalledTimes(callsBeforeSubmit + 1);
    window.dispatchEvent(new Event("pagehide"));
    expect(writer2).toHaveBeenCalledTimes(callsBeforeSubmit + 2);
    expect(writer2).toHaveBeenLastCalledWith({ text: "", references: [] });
    await Promise.resolve();
    expect(writer2).toHaveBeenCalledTimes(callsBeforeSubmit + 2);

    // Dispose flushes any pending draft write before teardown.
    shell.setDraft("before dispose");
    const callsBeforeDispose = writer2.mock.calls.length;
    shell.dispose();
    expect(writer2).toHaveBeenCalledTimes(callsBeforeDispose + 1);
    expect(writer2).toHaveBeenLastCalledWith({ text: "before dispose", references: [] });
  });

  it("defers input trigger tracking during IME composition and flushes on compositionend", () => {
    const track = vi.fn();
    const { shell } = createShell({ track });
    const root = document.createElement("div");
    root.contentEditable = "true";
    document.body.append(root);
    shell.editor.setRootElement(root);

    try {
      shell.setDraft("#");
      const callsAfterHash = track.mock.calls.length;
      expect(callsAfterHash).toBeGreaterThan(0);

      // During IME composition, intermediate edits do not invoke trigger tracking.
      root.dispatchEvent(new Event("compositionstart"));
      shell.setDraft("#w");
      shell.setDraft("#we");
      shell.setDraft("#wei");
      expect(track).toHaveBeenCalledTimes(callsAfterHash);

      // Ending composition immediately tracks the committed text.
      shell.setDraft("#委派");
      expect(track).toHaveBeenCalledTimes(callsAfterHash);
      root.dispatchEvent(new Event("compositionend"));
      expect(track).toHaveBeenCalledTimes(callsAfterHash + 1);
      expect(track.mock.calls.at(-1)?.[0]).toBe("#委派");
    } finally {
      shell.dispose();
    }
  });

  it("applies beforeinput insertReplacementText to targetRanges even when selection is non-collapsed", () => {
    const { shell } = createShell();
    const root = document.createElement("div");
    root.contentEditable = "true";
    document.body.append(root);
    shell.editor.setRootElement(root);

    try {
      const original =
        "今天下午我们讨论了很长一段关于语音输入法的问题，特别是用户在手机端使用百度输入法的时候";
      shell.setDraft(original);

      // Select the entire text non-collapsed, then send a tail-only insertReplacementText.
      shell.editor.update(
        () => {
          const paragraph = $getRoot().getFirstChild();
          if ($isParagraphNode(paragraph)) {
            const first = paragraph.getFirstChild();
            if ($isTextNode(first)) first.select(0, original.length);
          }
        },
        { discrete: true },
      );

      const textDomNode = root.querySelector("span")?.firstChild;
      expect(textDomNode).toBeTruthy();
      const range = document.createRange();
      range.setStart(textDomNode!, original.length - 6);
      range.setEnd(textDomNode!, original.length);

      const event = {
        inputType: "insertReplacementText",
        data: "后面一小段校正",
        dataTransfer: null,
        getTargetRanges: () => [range],
        preventDefault: vi.fn(),
      } as unknown as InputEvent;

      const readText = (): string =>
        shell.editor.getEditorState().read(() => $getRoot().getTextContent());

      shell.editor.update(
        () => {
          shell.editor.dispatchCommand(BEFORE_INPUT_COMMAND, event);
        },
        { discrete: true },
      );

      expect(readText()).toBe(
        "今天下午我们讨论了很长一段关于语音输入法的问题，特别是用户在手机端使用百度后面一小段校正",
      );

      // Undo restores the pre-replacement text cleanly.
      shell.editor.update(
        () => {
          shell.editor.dispatchCommand(UNDO_COMMAND, undefined);
        },
        { discrete: true },
      );
      expect(readText()).toBe(original);

      // Empty targetRanges keeps standard replacement over the active non-collapsed selection.
      shell.editor.update(
        () => {
          const paragraph = $getRoot().getFirstChild();
          if ($isParagraphNode(paragraph)) {
            const first = paragraph.getFirstChild();
            if ($isTextNode(first)) first.select(0, original.length);
          }
        },
        { discrete: true },
      );
      const fallbackEvent = {
        inputType: "insertReplacementText",
        data: "整段替换",
        dataTransfer: null,
        getTargetRanges: () => [],
        preventDefault: vi.fn(),
      } as unknown as InputEvent;
      shell.editor.update(
        () => {
          shell.editor.dispatchCommand(BEFORE_INPUT_COMMAND, fallbackEvent);
        },
        { discrete: true },
      );
      expect(readText()).toBe("整段替换");
    } finally {
      shell.dispose();
    }
  });

  it("persists background draft updates via fallbackPersistDraft and preserves saved view preferences", () => {
    const sessionId = "session-bg-voice" as SessionId;
    localStorage.setItem(
      `dsh.conversation.${sessionId}`,
      JSON.stringify({ draft: "before ", view: "diff", viewRequest: null }),
    );
    const { shell } = createShell({
      fallbackPersistDraft: (draft) => writeConversationDraft(sessionId, draft),
    });

    try {
      shell.setDraft("before ");
      const viewWriter = vi.fn();
      const unbind = shell.bindDraftPersistence(viewWriter);
      const span = shell.actions.captureInsertion("end");

      // Simulate navigating away so the view-scoped store unbinds.
      unbind();

      // Background transcription inserts into the detached shell and persists via fallback.
      expect(shell.actions.insertText("spoken in background", span)).toBe(true);
      shell.actions.persistDraft();

      expect(readConversationDraft(sessionId)).toEqual({
        text: "before spoken in background",
        references: [],
      });
      const raw = JSON.parse(localStorage.getItem(`dsh.conversation.${sessionId}`) ?? "{}");
      expect(raw.view).toBe("diff");
    } finally {
      shell.dispose();
      localStorage.removeItem(`dsh.conversation.${sessionId}`);
    }
  });

  it("recovers from corrupted stored JSON when writing a background draft", () => {
    const sessionId = "session-corrupted-json" as SessionId;
    localStorage.setItem(`dsh.conversation.${sessionId}`, "{not valid json");
    try {
      writeConversationDraft(sessionId, { text: "recovered text", references: [] });
      expect(readConversationDraft(sessionId)).toEqual({
        text: "recovered text",
        references: [],
      });
      const raw = JSON.parse(localStorage.getItem(`dsh.conversation.${sessionId}`) ?? "{}");
      expect(raw.view).toBeNull();
      expect(raw.viewRequest).toBeNull();
    } finally {
      localStorage.removeItem(`dsh.conversation.${sessionId}`);
    }
  });

  it("advances the draft generation when a draft is sent, replaced, or released", async () => {
    const { shell } = createShell();
    shell.setDraft("参考资料在文件夹");
    const dropped = shell.draftGeneration;
    // Insertions into the same draft keep its generation, so a late folder chip still lands.
    expect(shell.addFiles([], [])).toBe(true);
    expect(shell.draftGeneration).toBe(dropped);
    // Sending the draft makes a folder lookup started against it stale.
    shell.actions.submit();
    await Promise.resolve();
    expect(shell.draftGeneration).toBeGreaterThan(dropped);
    const sent = shell.draftGeneration;
    shell.setDraft("");
    expect(shell.draftGeneration).toBeGreaterThan(sent);
    const cleared = shell.draftGeneration;
    shell.dispose();
    expect(shell.draftGeneration).toBeGreaterThan(cleared);
  });

  it("retains the session across async plain-text and adjudicated submissions until settlement", async () => {
    let activeRetains = 0;
    let minRetainsDuringChain = Number.POSITIVE_INFINITY;
    const retainSession = vi.fn(() => {
      activeRetains += 1;
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          activeRetains -= 1;
          minRetainsDuringChain = Math.min(minRetainsDuringChain, activeRetains);
        },
      };
    });

    let resolveSink!: (outcome: SubmitOutcome) => void;
    let resolveAdjudicate!: (outcome: PickOutcome) => void;
    const { shell } = createShell({
      retainSession,
      adjudicate: () =>
        new Promise<PickOutcome>((resolve) => {
          resolveAdjudicate = resolve;
        }),
      defaultSink: () =>
        new Promise<SubmitOutcome>((resolve) => {
          resolveSink = resolve;
        }),
    });

    try {
      // Plain-text submit retains synchronously until defaultSink resolves.
      shell.setDraft("background voice send");
      shell.actions.submit();
      expect(activeRetains).toBe(1);

      resolveSink({ kind: "success" });
      await Promise.resolve();
      await Promise.resolve();
      expect(activeRetains).toBe(0);

      // Slash adjudication hands off to defaultSink without dropping activeRetains to 0 mid-flight.
      minRetainsDuringChain = Number.POSITIVE_INFINITY;
      shell.setDraft("/plain-fallback");
      shell.actions.submit();
      expect(activeRetains).toBe(1);

      resolveAdjudicate(undefined);
      await Promise.resolve();
      await Promise.resolve();
      expect(activeRetains).toBe(1);
      expect(minRetainsDuringChain).toBe(1);

      resolveSink({ kind: "success" });
      await Promise.resolve();
      await Promise.resolve();
      expect(activeRetains).toBe(0);

      // Disposing mid-flight releases any unsettled flight retainers.
      shell.setDraft("in-flight before dispose");
      shell.actions.submit();
      expect(activeRetains).toBe(1);
      shell.dispose();
      expect(activeRetains).toBe(0);
    } finally {
      shell.dispose();
    }
  });
});

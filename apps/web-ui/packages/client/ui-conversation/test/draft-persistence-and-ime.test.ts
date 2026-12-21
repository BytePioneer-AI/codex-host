// @vitest-environment jsdom
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  $getRoot,
  $isParagraphNode,
  $isTextNode,
  BEFORE_INPUT_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_HIGH,
  COMPOSITION_END_COMMAND,
  KEY_DOWN_COMMAND,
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

  it.each([
    { updates: ["a", "a g", "ag y"], key: "CapsLock", commit: "ag y", expected: "agy" },
    {
      updates: [
        "c",
        "co",
        "co d",
        "code",
        "codex",
        "codex h",
        "codex ho",
        "codex ho s",
        "codex ho s t",
      ],
      key: "CapsLock",
      commit: "codex ho s t",
      expected: "codexhost",
    },
    { updates: ["a", "a g", "ag y"], key: "Enter", commit: "ag y", expected: "ag y" },
    { updates: ["a", "a g", "ag y"], key: "CapsLock", commit: "阿姨", expected: "阿姨" },
    { updates: ["a", "a ", "a b"], key: "CapsLock", commit: "a b", expected: "a b" },
  ])(
    "commits $commit as $expected after $key during macOS composition",
    ({ updates, key, commit, expected }) => {
      const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      const { shell } = createShell();
      const root = document.createElement("div");
      root.contentEditable = "true";
      document.body.append(root);
      shell.editor.setRootElement(root);
      try {
        // WebKit deletes the preedit before committing it. The draft at insertion
        // time already contains only the surrounding text.
        shell.setDraft("keep spaces ");
        root.dispatchEvent(new CompositionEvent("compositionstart"));
        for (const data of updates) {
          root.dispatchEvent(new CompositionEvent("compositionupdate", { data }));
        }
        root.dispatchEvent(new KeyboardEvent("keydown", { code: key, key, isComposing: true }));
        const event = new InputEvent("beforeinput", {
          inputType: "insertFromComposition",
          data: commit,
          isComposing: true,
          cancelable: true,
        });
        shell.editor.update(
          () => {
            $getRoot().selectEnd();
            shell.editor.dispatchCommand(BEFORE_INPUT_COMMAND, event);
          },
          { discrete: true },
        );
        root.dispatchEvent(new CompositionEvent("compositionend", { data: commit }));
        expect(shell.snapshot.draft).toBe("keep spaces " + expected);
        shell.editor.update(
          () => {
            shell.editor.dispatchCommand(UNDO_COMMAND, undefined);
          },
          { discrete: true },
        );
        expect(shell.snapshot.draft).toBe("keep spaces ");
      } finally {
        shell.dispose();
        platform.mockRestore();
      }
    },
  );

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

  it("preserves a multiline composition replacement after native DOM reconciliation, without duplicating input or closing punctuation", () => {
    const { shell } = createShell();
    const root = document.createElement("div");
    root.contentEditable = "true";
    document.body.append(root);
    shell.editor.setRootElement(root);
    try {
      const original = "前缀原来的语音正文后缀";
      shell.setDraft(original);
      const text = root.querySelector("span")!.firstChild!;
      const range = document.createRange();
      range.setStart(text, 2);
      range.setEnd(text, 9);
      const replacement = "第一段。\n第二段。\n第三段。";
      const before = new InputEvent("beforeinput", {
        bubbles: true,
        inputType: "insertCompositionText",
        data: replacement,
        isComposing: true,
      });
      Object.defineProperty(before, "getTargetRanges", { value: () => [range] });
      root.dispatchEvent(before);
      // Android's mutation reconciliation can retain the managed TextNode key
      // while already replacing its original contents with just the final line.
      shell.editor.update(
        () => {
          const leaf = $getRoot().getAllTextNodes()[0]!;
          leaf.setTextContent("第三段。后缀");
          leaf.select(0, 0);
        },
        { discrete: true },
      );
      const input = () =>
        root.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertCompositionText",
            data: replacement,
            isComposing: true,
          }),
        );
      input();
      input();
      expect(shell.snapshot.draft).toBe(`前缀${replacement}后缀`);
      root.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "第三段。\n\n" }),
      );
      expect(shell.snapshot.draft).toBe(`前缀${replacement}后缀`);
      shell.editor.update(
        () => {
          shell.editor.dispatchCommand(UNDO_COMMAND, undefined);
        },
        { discrete: true },
      );
      expect(shell.snapshot.draft).toBe(original);
    } finally {
      shell.dispose();
    }
  });

  it.each([true, false])(
    "reconciles native paragraphs without foreign DOM (mutation observer first: %s)",
    async (observerFirst) => {
      const { shell } = createShell();
      const root = document.createElement("div");
      root.contentEditable = "true";
      document.body.append(root);
      shell.editor.setRootElement(root);
      try {
        shell.setDraft("原来的完整语音");
        const span = root.querySelector("span")!;
        const text = span.firstChild!;
        const range = document.createRange();
        range.selectNodeContents(text);
        const replacement = "第一段。\n第二段。\n第三段。";
        const before = new InputEvent("beforeinput", {
          bubbles: true,
          inputType: "insertCompositionText",
          data: replacement,
          isComposing: true,
        });
        Object.defineProperty(before, "getTargetRanges", { value: () => [range] });
        root.dispatchEvent(before);
        // The browser moves the managed span into the final paragraph while
        // creating unregistered nodes for the earlier paragraphs.
        const first = root.firstElementChild!;
        for (const line of ["第一段。", "第二段。"]) {
          const paragraph = document.createElement("p");
          paragraph.textContent = line;
          root.insertBefore(paragraph, first);
        }
        text.nodeValue = "第三段。";
        const nativeSelection = document.getSelection()!;
        nativeSelection.setBaseAndExtent(text, 4, text, 4);
        if (observerFirst) await Promise.resolve();
        root.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertCompositionText",
            data: replacement,
            isComposing: true,
          }),
        );
        await Promise.resolve();
        expect(shell.snapshot.draft).toBe(replacement);
        root.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: replacement }),
        );
        await Promise.resolve();
        expect(root.textContent).toBe(replacement.replaceAll("\n", ""));
        expect(root.querySelectorAll("br")).toHaveLength(2);
        // A later voice revision owns only the final line, not the earlier paragraphs.
        const tail = root.querySelector("span:last-child")!.firstChild!;
        const tailRange = document.createRange();
        tailRange.selectNodeContents(tail);
        const revisedTail = "第三段修订。\n附加一句。";
        const next = new InputEvent("beforeinput", {
          bubbles: true,
          inputType: "insertCompositionText",
          data: revisedTail,
          isComposing: true,
        });
        Object.defineProperty(next, "getTargetRanges", { value: () => [tailRange] });
        root.dispatchEvent(next);
        root.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertCompositionText",
            data: revisedTail,
            isComposing: true,
          }),
        );
        root.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: revisedTail }),
        );
        expect(shell.snapshot.draft).toBe(`第一段。\n第二段。\n${revisedTail}`);
      } finally {
        shell.dispose();
      }
    },
  );

  function mountEditor() {
    const { shell } = createShell();
    const root = document.createElement("div");
    root.contentEditable = "true";
    document.body.append(root);
    shell.editor.setRootElement(root);
    return { shell, root };
  }

  function dispatchCompositionText(
    root: HTMLElement,
    range: Range,
    data: string,
    type: "beforeinput" | "input",
  ): void {
    const event = new InputEvent(type, {
      bubbles: true,
      inputType: "insertCompositionText",
      data,
      isComposing: true,
    });
    Object.defineProperty(event, "getTargetRanges", { value: () => [range] });
    root.dispatchEvent(event);
  }

  function bridgeMultiline(root: HTMLElement, data: string): void {
    const text = root.querySelector("span")!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(text);
    dispatchCompositionText(root, range, data, "beforeinput");
    dispatchCompositionText(root, range, data, "input");
  }

  function expectKeyDownDispatched(
    root: HTMLElement,
    editor: ReturnType<typeof createShell>["shell"]["editor"],
  ): void {
    let reached = false;
    const unregister = editor.registerCommand(
      KEY_DOWN_COMMAND,
      () => {
        reached = true;
        return false;
      },
      COMMAND_PRIORITY_CRITICAL,
    );
    root.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }));
    unregister();
    expect(reached).toBe(true);
  }

  it("finishes Firefox multiline composition on the input after compositionend", async () => {
    const { shell, root } = mountEditor();
    try {
      shell.setDraft("原文");
      const data = "第一段。\n第二段。";
      const text = root.querySelector("span")!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      dispatchCompositionText(root, range, data, "beforeinput");
      shell.editor._inputState.compositionPhase = "ending-firefox";
      dispatchCompositionText(root, range, data, "input");
      dispatchCompositionText(root, range, data, "input");
      expect(shell.snapshot.draft).toBe(data);
      await Promise.resolve();
      expect(shell.snapshot.draft).toBe(data);
      expect(shell.editor.isComposing()).toBe(false);
      expect(shell.editor._inputState.compositionPhase).toBe("idle");
      expectKeyDownDispatched(root, shell.editor);
    } finally {
      shell.dispose();
    }
  });

  it("finishes Firefox composition on the duplicate input after compositionend", async () => {
    const { shell, root } = mountEditor();
    try {
      shell.setDraft("原文");
      const data = "第一段。\n第二段。";
      bridgeMultiline(root, data);
      expect(shell.snapshot.draft).toBe(data);
      expect(shell.editor.isComposing()).toBe(true);
      shell.editor._inputState.compositionPhase = "ending-firefox";
      const text = root.querySelector("span")!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      dispatchCompositionText(root, range, data, "input");
      await Promise.resolve();
      expect(shell.snapshot.draft).toBe(data);
      expect(shell.editor.isComposing()).toBe(false);
      expect(shell.editor._inputState.compositionPhase).toBe("idle");
      expectKeyDownDispatched(root, shell.editor);
    } finally {
      shell.dispose();
    }
  });

  it("clears the composition key when desktop WebKit defers composition end", () => {
    const { shell, root } = mountEditor();
    try {
      shell.setDraft("原文");
      const data = "第一段。\n第二段。";
      bridgeMultiline(root, data);
      expect(shell.snapshot.draft).toBe(data);
      expect(shell.editor.isComposing()).toBe(true);
      root.addEventListener(
        "compositionend",
        (event) => {
          shell.editor._inputState.compositionPhase = "ending-safari";
          (event as CompositionEvent & { _lexicalHandled?: boolean })._lexicalHandled = true;
        },
        true,
      );
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
      expect(shell.editor.isComposing()).toBe(false);
      expect(shell.editor._inputState.compositionPhase).toBe("ending-safari");
      expect(shell.snapshot.draft).toBe(data);
      expectKeyDownDispatched(root, shell.editor);
      expect(shell.editor._inputState.compositionPhase).toBe("idle");
    } finally {
      shell.dispose();
    }
  });

  it("returns composition end to Lexical when a later multiline update is not bridged", () => {
    const { shell, root } = mountEditor();
    try {
      shell.setDraft("原文");
      root.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const data = "第一段。\n第二段。";
      bridgeMultiline(root, data);
      expect(shell.snapshot.draft).toBe(data);
      expect(shell.editor.isComposing()).toBe(true);
      const leaves = [...root.querySelectorAll("span")]
        .map((span) => span.firstChild)
        .filter((node): node is Text => node instanceof Text);
      expect(leaves.length).toBeGreaterThan(1);
      const first = leaves[0];
      const second = leaves[1];
      if (first === undefined || second === undefined) throw new Error("missing composed lines");
      const cross = document.createRange();
      cross.setStart(first, 0);
      cross.setEnd(second, Math.min(1, second.length));
      dispatchCompositionText(root, cross, "跨段。\n补充。", "beforeinput");
      let reachedDefaultEnd = false;
      const unregister = shell.editor.registerCommand(
        COMPOSITION_END_COMMAND,
        () => {
          reachedDefaultEnd = true;
          return false;
        },
        COMMAND_PRIORITY_HIGH,
      );
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
      unregister();
      expect(reachedDefaultEnd).toBe(true);
      expect(shell.snapshot.draft).toBe(data);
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

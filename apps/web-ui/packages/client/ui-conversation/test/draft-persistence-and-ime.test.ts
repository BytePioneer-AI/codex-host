// @vitest-environment jsdom
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAFT_PERSIST_DEBOUNCE_MS, SessionInputShell } from "../src/client/input/facade.ts";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { hasRichMarkdown } from "../src/client/input/editor/schema.ts";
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
    defaultSink?: (draft: string) => Promise<SubmitOutcome>;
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
      shell.setDraft("#委派 @src/file.ts [$tool](/a/SKILL.md)");
      expect(root.querySelector("[data-composer-text-ref], [data-composer-chip]")).toBeNull();
      expect(track).toHaveBeenCalledTimes(callsAfterHash);
      root.dispatchEvent(new Event("compositionend"));
      expect(track).toHaveBeenCalledTimes(callsAfterHash + 1);
      expect(track.mock.calls.at(-1)?.[0]).toBe("#委派 @src/file.ts \uFFFC");
      expect(root.querySelector("[data-composer-text-ref]")?.textContent).toBe("@src/file.ts");
      expect(root.querySelector("[data-composer-chip=codexhost-skill]")).not.toBeNull();

      // Opening and closing composition without any edits does not re-track triggers.
      const callsAfterCommit = track.mock.calls.length;
      root.dispatchEvent(new Event("compositionstart"));
      root.dispatchEvent(new Event("compositionend"));
      expect(track).toHaveBeenCalledTimes(callsAfterCommit);
    } finally {
      shell.dispose();
    }
  });

  it("commits pending DOM text in a single transaction on compositionend and forces scan if view.composing lags", () => {
    const onUpdate = vi.fn();
    const onCompositionEnd = vi.fn();
    const runtime = new DraftEditorRuntime({
      onUpdate,
      onCompositionEnd,
      openReference: () => false,
      activeClaimToken: () => null,
      lexicon: () => new Map(),
      resolveLexicon: () => undefined,
    });
    const root = document.createElement("div");
    root.contentEditable = "true";
    document.body.append(root);
    runtime.setRootElement(root);

    try {
      runtime.setDraft("前置 ");
      const updatesBefore = onUpdate.mock.calls.length;

      root.dispatchEvent(new Event("compositionstart"));
      expect(runtime.isComposing()).toBe(true);
      const p = root.querySelector("p")!;
      p.textContent = "前置 @src/app.ts [$demo](/a/SKILL.md)";
      root.dispatchEvent(new Event("compositionend"));

      expect(runtime.isComposing()).toBe(false);
      expect(onUpdate).toHaveBeenCalledTimes(updatesBefore + 1);
      expect(onCompositionEnd).toHaveBeenCalledTimes(1);
      expect(root.querySelector("[data-composer-text-ref]")?.textContent).toBe("@src/app.ts");
      expect(root.querySelector("[data-composer-chip=codexhost-skill]")).not.toBeNull();
      expect(runtime.projection.rich).toBe(false);

      // Even if view.composing remains true during a deferred finishScan, decorations still materialize.
      const view = (
        runtime as unknown as {
          view: {
            input: { composing: boolean };
            state: { doc: Parameters<typeof hasRichMarkdown>[0] };
          };
        }
      ).view;
      root.dispatchEvent(new Event("compositionstart"));
      runtime.setDraft("滞后 @src/lag.ts");
      expect(runtime.projection.rich).toBe(hasRichMarkdown(view.state.doc));
      view.input.composing = true;
      (runtime as unknown as { finishScan(): void }).finishScan();
      expect(root.querySelector("[data-composer-text-ref]")?.textContent).toBe("@src/lag.ts");
      view.input.composing = false;
      root.dispatchEvent(new Event("compositionend"));
    } finally {
      runtime.dispose();
    }
  });

  it("updates text-ref decorations and skill chips incrementally across multi-paragraph drafts", () => {
    const runtime = new DraftEditorRuntime({
      onUpdate: () => {},
      openReference: () => false,
      activeClaimToken: () => null,
      lexicon: () => new Map(),
      resolveLexicon: () => undefined,
    });
    const root = document.createElement("div");
    root.contentEditable = "true";
    document.body.append(root);
    runtime.setRootElement(root);

    try {
      runtime.setDraft("第一段 @src/keep.ts\n第二段 [$foo] (/a/SKILL.md)");
      expect(root.querySelector("[data-composer-text-ref]")?.textContent).toBe("@src/keep.ts");
      expect(root.querySelector("[data-composer-chip=codexhost-skill]")).toBeNull();

      // Deleting the stray space reveals a valid skill reference in paragraph 2 while keeping paragraph 1 intact.
      const stray = runtime.detectText.indexOf(" (/a/SKILL.md)");
      expect(runtime.replaceText({ start: stray, end: stray + 1 }, "")).toBe(true);
      expect(root.querySelector("[data-composer-text-ref]")?.textContent).toBe("@src/keep.ts");
      expect(root.querySelector("[data-composer-chip=codexhost-skill]")).not.toBeNull();

      // Inserting a chip inside an existing @path decoration re-scans both halves without straddling the chip.
      const inside = runtime.detectText.indexOf("keep");
      expect(
        runtime.insertReference(
          { start: inside, end: inside },
          { source: "file", ref: "x", label: "x", appearance: "file", clipboardText: "@x" },
          "",
        ),
      ).toBe(true);
      expect(
        [...root.querySelectorAll("[data-composer-text-ref]")].map((el) => el.textContent),
      ).toEqual(["@src/"]);
      expect(root.querySelectorAll("[data-composer-chip=file]")).toHaveLength(1);
    } finally {
      runtime.dispose();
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
        const text = root.querySelector("p")!.firstChild as Text;
        text.appendData(commit);
        document.getSelection()!.collapse(text, text.length);
        root.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertFromComposition",
            data: commit,
            isComposing: true,
          }),
        );
        root.dispatchEvent(new CompositionEvent("compositionend", { data: commit }));
        expect(shell.snapshot.draft).toBe("keep spaces " + expected);
        expect(shell.editor.undo()).toBe(true);
        expect(shell.snapshot.draft).toBe("keep spaces ");
      } finally {
        shell.dispose();
        platform.mockRestore();
      }
    },
  );

  it("reconciles target-range corrections and multiline composition without duplicate trailing input", async () => {
    const { shell } = createShell();
    const root = document.createElement("div");
    document.body.append(root);
    shell.editor.setRootElement(root);
    try {
      const original = "前缀原来的语音正文后缀";
      shell.setDraft(original);
      // jsdom has no layout API for the native caret scroll requested by the view.
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () => new DOMRect();
      shell.focus("end");
      const text = root.querySelector("p")!.firstChild as Text;
      const selection = document.getSelection()!;
      selection.setBaseAndExtent(text, 0, text, text.length);
      const range = document.createRange();
      range.setStart(text, 2);
      range.setEnd(text, 9);
      const event = new InputEvent("beforeinput", {
        inputType: "insertReplacementText",
        data: "校正",
        cancelable: true,
      });
      Object.defineProperty(event, "getTargetRanges", { value: () => [range] });
      if (root.dispatchEvent(event)) {
        text.replaceData(2, 7, "校正");
        selection.collapse(text, 4);
      }
      shell.editor.flush();
      expect(shell.snapshot.draft).toBe("前缀校正后缀");
      expect(shell.editor.undo()).toBe(true);
      expect(shell.snapshot.draft).toBe(original);
      root.dispatchEvent(new CompositionEvent("compositionstart"));
      const replacement = "第一段。\n第二段。\n第三段。";
      root.querySelector("p")!.textContent = `前缀${replacement}后缀`;
      const input = () =>
        root.dispatchEvent(
          new InputEvent("input", { inputType: "insertCompositionText", data: replacement }),
        );
      input();
      await Promise.resolve();
      root.dispatchEvent(new CompositionEvent("compositionend", { data: replacement }));
      input();
      expect(shell.snapshot.draft).toBe(`前缀${replacement}后缀`);
      expect(root.textContent).not.toMatch(/[\r\n]/u);
      expect(shell.editor.undo()).toBe(true);
      expect(shell.snapshot.draft).toBe(original);
    } finally {
      shell.dispose();
      Reflect.deleteProperty(Range.prototype, "getClientRects");
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  it.each([true, false])(
    "keeps earlier native paragraphs across voice revisions (observer first: %s)",
    async (observerFirst) => {
      const { shell } = createShell();
      const root = document.createElement("div");
      document.body.append(root);
      shell.editor.setRootElement(root);
      try {
        shell.setDraft("原来的完整语音");
        root.dispatchEvent(new CompositionEvent("compositionstart"));
        root.innerHTML = "<p>第一段。</p><p>第二段。</p><p>第三段。</p>";
        if (observerFirst) await Promise.resolve();
        root.dispatchEvent(new InputEvent("input", { inputType: "insertCompositionText" }));
        root.dispatchEvent(new CompositionEvent("compositionend"));
        expect(shell.snapshot.draft).toBe("第一段。\n第二段。\n第三段。");
        root.lastElementChild!.innerHTML = "第三段修订。<br>附加一句。";
        shell.editor.flush();
        expect(shell.snapshot.draft).toBe("第一段。\n第二段。\n第三段修订。\n附加一句。");
      } finally {
        shell.dispose();
      }
    },
  );

  it("coalesces native voice deletions and submits the final same-task DOM correction", async () => {
    const { shell, defaultSink } = createShell();
    const root = document.createElement("div");
    document.body.append(root);
    shell.editor.setRootElement(root);
    try {
      const prefix = "保留原来的长句".repeat(100);
      shell.setDraft(prefix + "删".repeat(40));
      const drafts: string[] = [];
      shell.state.subscribe(() => drafts.push(shell.snapshot.draft));
      const text = root.querySelector("p")!.firstChild as Text;
      for (let i = 0; i < 40; i++) {
        text.deleteData(text.length - 1, 1);
        root.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward" }));
      }
      await Promise.resolve();
      expect(shell.editor.detectText).toBe(prefix);
      expect(drafts).toEqual([]);
      text.appendData("校正后的结尾。");
      root.dispatchEvent(
        new InputEvent("input", { inputType: "insertText", data: "校正后的结尾。" }),
      );
      shell.submit();
      expect(defaultSink.mock.calls[0]?.[0]).toBe(prefix + "校正后的结尾。");
      await Promise.resolve();
      expect(shell.snapshot.draft).toBe("");
      expect(shell.editor.undo()).toBe(false);
    } finally {
      shell.dispose();
    }
  });

  it("keeps paste, async insertion and reference batches independently undoable across remount", () => {
    const { shell } = createShell();
    try {
      shell.setDraft("初始\r\n");
      shell.paste("粘贴\r");
      shell.actions.insertText("语音", shell.actions.captureInsertion("end"));
      shell.addFiles([{ source: "file", ref: "a", label: "a", clipboardText: "@a" }], []);
      expect(shell.snapshot.draft).toBe("初始\n粘贴\n语音 @a ");
      const reference = shell.snapshot.occurrences[0]!;
      const root = document.createElement("div");
      shell.editor.setRootElement(root);
      expect(root.querySelector("[data-composer-chip=file]")).not.toBeNull();
      expect(shell.editor.undo()).toBe(true);
      expect(root.querySelector("[data-composer-chip]")).toBeNull();
      root.dispatchEvent(
        new InputEvent("beforeinput", { inputType: "historyRedo", cancelable: true }),
      );
      shell.editor.flush();
      expect(shell.snapshot.occurrences).toEqual([reference]);
      shell.editor.setRootElement(null);
      for (const draft of ["初始\n粘贴\n语音", "初始\n粘贴\n", "初始\n"]) {
        expect(shell.editor.undo()).toBe(true);
        expect(shell.snapshot.draft).toBe(draft);
      }
      expect(shell.editor.undo()).toBe(false);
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

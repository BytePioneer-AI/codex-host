import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadQuestion } from "@codexhost/shared-contracts";
import { THREAD_QUESTIONS_LIST_METHOD } from "@codexhost/shared-contracts";

const createdCards = vi.hoisted(
  () =>
    [] as Array<{
      root: { isConnected: boolean; remove: ReturnType<typeof vi.fn> };
      readAnswers: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
      submit: (answers: Record<string, string[]>, cancelled: boolean) => Promise<void>;
    }>,
);

vi.mock("../src/renderer-question-card.js", () => ({
  createQuestionCard: vi.fn(
    (
      _document: Document,
      _question: ThreadQuestion,
      submit: (answers: Record<string, string[]>, cancelled: boolean) => Promise<void>,
    ) => {
      const card = {
        root: { isConnected: true, remove: vi.fn() },
        readAnswers: vi.fn(() => ({})),
        dispose: vi.fn(() => {
          card.root.isConnected = false;
        }),
        submit,
      };
      createdCards.push(card);
      return card;
    },
  ),
}));

import { installRendererQuestions, type QuestionContext } from "../src/renderer-questions.js";

function createTestWindow(initialVisibility: DocumentVisibilityState = "visible") {
  const windowEvents = new EventTarget();
  const documentEvents = new EventTarget();
  let visibilityState = initialVisibility;
  const composerDocument = {} as Document;

  const doc = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
    dispatchEvent: documentEvents.dispatchEvent.bind(documentEvents),
  };

  const win = {
    document: doc,
    setTimeout,
    clearTimeout,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    dispatchEvent: windowEvents.dispatchEvent.bind(windowEvents),
  } as unknown as Window;

  return {
    win,
    composerDocument,
    setVisibility(next: DocumentVisibilityState, dispatch = true) {
      visibilityState = next;
      if (dispatch) doc.dispatchEvent(new Event("visibilitychange"));
    },
    focus() {
      win.dispatchEvent(new Event("focus"));
    },
  };
}

function makeContext(
  composerDocument: Document,
  threadId: string,
  sendRequest: ReturnType<typeof vi.fn>,
  active?: boolean,
): QuestionContext {
  return {
    hostId: "local",
    threadId,
    composer: {
      ownerDocument: composerDocument,
      before: vi.fn(),
    } as unknown as Element,
    route: { sendRequest },
    ...(active !== undefined ? { active } : {}),
  };
}

function sampleQuestion(interactionId = "q-1"): ThreadQuestion {
  return {
    turnId: "turn-1",
    interactionId,
    title: "Confirm",
    questions: [
      {
        id: "field-1",
        type: "choice",
        prompt: "Proceed?",
        multiple: true,
        allowOther: false,
        optional: false,
        options: [{ value: "yes", label: "Yes" }],
      },
    ],
  };
}

describe("installRendererQuestions", () => {
  afterEach(() => {
    vi.useRealTimers();
    createdCards.length = 0;
    vi.clearAllMocks();
  });

  it("checks immediately on mount and on thread switch", async () => {
    vi.useFakeTimers();
    const { win, composerDocument } = createTestWindow("visible");
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    let current = makeContext(composerDocument, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(sendRequest).toHaveBeenLastCalledWith(
      THREAD_QUESTIONS_LIST_METHOD,
      { threadId: "thread-1" },
      { priority: "background", timeoutMs: 5000 },
    );

    // Switch thread and trigger refreshContext
    current = makeContext(composerDocument, "thread-2", sendRequest);
    control.refreshContext();
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(2);
    expect(sendRequest).toHaveBeenLastCalledWith(
      THREAD_QUESTIONS_LIST_METHOD,
      { threadId: "thread-2" },
      { priority: "background", timeoutMs: 5000 },
    );

    control.dispose();
  });

  it("skips timer polls while hidden and refreshes immediately when becoming visible", async () => {
    vi.useFakeTimers();
    const { win, composerDocument, setVisibility } = createTestWindow("visible");
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    const current = makeContext(composerDocument, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(1);

    setVisibility("hidden", false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Returning to visible immediately triggers a refresh
    setVisibility("visible", true);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(2);

    // After dispose, visibilitychange/focus listeners no longer trigger refreshes
    control.dispose();
    setVisibility("hidden", false);
    setVisibility("visible", true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(2);
  });

  it("polls at 750ms while active or question card open, and throttles to 10000ms when idle", async () => {
    vi.useFakeTimers();
    const { win, composerDocument } = createTestWindow("visible");
    let pendingQuestions: ThreadQuestion[] = [];
    const sendRequest = vi.fn(async () => ({ questions: pendingQuestions }));
    let current = makeContext(composerDocument, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Within 15_000ms active window, polls every 750ms
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(3);

    // Advance through the rest of the 15_000ms window (20 * 750ms = 15_000ms total)
    await vi.advanceTimersByTimeAsync(13_500);
    const callsAt15s = sendRequest.mock.calls.length;
    expect(callsAt15s).toBe(21);

    // Beyond 15_000ms with no card and !active: throttled to 10_000ms
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 1);

    // While context.active === true on the same composer, fast 750ms polling applies even past 15_000ms
    current = { ...current, active: true };
    control.refreshContext();
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 2);
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 3);

    // Clear active flag and let idle window expire; open a question card -> keeps 750ms polling
    current = { ...current, active: false };
    control.refreshContext();
    pendingQuestions = [sampleQuestion("q-open")];
    await vi.advanceTimersByTimeAsync(15_000);
    const callsWithCard = sendRequest.mock.calls.length;
    expect(createdCards.length).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsWithCard + 1);

    control.dispose();
  });

  it("notifyActivity immediately refreshes and restores the 750ms fast polling window", async () => {
    vi.useFakeTimers();
    const { win, composerDocument } = createTestWindow("visible");
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    const current = makeContext(composerDocument, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();

    // Advance into idle throttling (past 15_000ms)
    await vi.advanceTimersByTimeAsync(15_000);
    const callsBeforeIdleWait = sendRequest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendRequest).toHaveBeenCalledTimes(callsBeforeIdleWait);

    // notifyActivity triggers an immediate refresh and resets the 750ms polling window
    control.notifyActivity();
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(callsBeforeIdleWait + 1);

    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsBeforeIdleWait + 2);
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsBeforeIdleWait + 3);

    control.dispose();
  });
});

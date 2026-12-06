import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type { ThreadQuestion } from "@codexhost/shared-contracts";
import { THREAD_QUESTIONS_LIST_METHOD } from "@codexhost/shared-contracts";
import { installRendererQuestions, type QuestionContext } from "../src/renderer-questions.js";

function createTestEnvironment(initialVisibility: DocumentVisibilityState = "visible") {
  const dom = new JSDOM("<!doctype html><html><body><div id='composer'></div></body></html>");
  const win = dom.window as unknown as Window;
  const doc = dom.window.document;
  const composer = doc.getElementById("composer")!;
  let visibilityState = initialVisibility;
  Object.defineProperty(doc, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLInputElement", dom.window.HTMLInputElement);

  return {
    dom,
    win,
    doc,
    composer,
    setVisibility(next: DocumentVisibilityState, dispatch = true) {
      visibilityState = next;
      if (dispatch) doc.dispatchEvent(new dom.window.Event("visibilitychange"));
    },
    focus() {
      win.dispatchEvent(new dom.window.Event("focus"));
    },
  };
}

function makeContext(
  composer: Element,
  threadId: string,
  sendRequest: ReturnType<typeof vi.fn>,
  active?: boolean,
): QuestionContext {
  return {
    hostId: "local",
    threadId,
    composer,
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
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("checks immediately on mount and on thread switch", async () => {
    vi.useFakeTimers();
    const { win, composer } = createTestEnvironment("visible");
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    let current = makeContext(composer, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(sendRequest).toHaveBeenLastCalledWith(
      THREAD_QUESTIONS_LIST_METHOD,
      { threadId: "thread-1" },
      { priority: "background", timeoutMs: 5000 },
    );

    current = makeContext(composer, "thread-2", sendRequest);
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
    const { win, composer, setVisibility } = createTestEnvironment("visible");
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    const current = makeContext(composer, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(1);

    setVisibility("hidden", false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    setVisibility("visible", true);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(2);

    control.dispose();
    setVisibility("hidden", false);
    setVisibility("visible", true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(2);
  });

  it("coalesces visibility/focus refreshes arriving during an in-flight request and skips them after dispose", async () => {
    vi.useFakeTimers();
    const { win, composer, setVisibility, focus } = createTestEnvironment("visible");
    const first = Promise.withResolvers<{ questions: ThreadQuestion[] }>();
    const sendRequest = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ questions: [] });
    const current = makeContext(composer, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Multiple wake events while request #1 is in flight coalesce into a single follow-up refresh
    setVisibility("visible", true);
    focus();
    setVisibility("visible", true);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    first.resolve({ questions: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(2);

    // If disposed while a request is in flight, a queued refresh must not run on completion
    const second = Promise.withResolvers<{ questions: ThreadQuestion[] }>();
    sendRequest.mockReturnValueOnce(second.promise);
    control.notifyActivity();
    expect(sendRequest).toHaveBeenCalledTimes(3);
    focus();
    control.dispose();
    second.resolve({ questions: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(3);
  });

  it("polls at 750ms while active or real question card is mounted, and throttles to 10000ms when idle", async () => {
    vi.useFakeTimers();
    const { win, composer } = createTestEnvironment("visible");
    let pendingQuestions: ThreadQuestion[] = [];
    const sendRequest = vi.fn(async () => ({ questions: pendingQuestions }));
    let current = makeContext(composer, "thread-1", sendRequest);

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

    // Clear active flag and open a real question card -> verify mounted DOM node and 750ms polling
    current = { ...current, active: false };
    control.refreshContext();
    pendingQuestions = [sampleQuestion("q-open")];
    await vi.advanceTimersByTimeAsync(15_000);
    const mountedCard = composer.previousElementSibling;
    expect(mountedCard?.getAttribute("data-codexhost-question")).toBe("q-open");
    expect(mountedCard?.isConnected).toBe(true);
    const callsWithCard = sendRequest.mock.calls.length;

    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsWithCard + 1);

    control.dispose();
    expect(mountedCard?.isConnected).toBe(false);
  });

  it("notifyActivity immediately refreshes and restores the 750ms fast polling window", async () => {
    vi.useFakeTimers();
    const { win, composer } = createTestEnvironment("visible");
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    const current = makeContext(composer, "thread-1", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(15_000);
    const callsBeforeIdleWait = sendRequest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendRequest).toHaveBeenCalledTimes(callsBeforeIdleWait);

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

import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import type { ThreadQuestion } from "@codexhost/shared-contracts";
import { THREAD_QUESTIONS_LIST_METHOD } from "@codexhost/shared-contracts";
import { installRendererQuestions, type QuestionContext } from "../src/renderer-questions.js";
import {
  readNativeManagerThreadRunning,
  readRendererThreadRunning,
} from "../src/renderer-thread-running.js";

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
  options?: Pick<QuestionContext, "active" | "isThreadRunning">,
): QuestionContext {
  return {
    hostId: "local",
    threadId,
    composer,
    route: { sendRequest },
    ...(options?.active !== undefined ? { active: options.active } : {}),
    ...(options?.isThreadRunning !== undefined ? { isThreadRunning: options.isThreadRunning } : {}),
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

    setVisibility("hidden");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    setVisibility("visible", true);
    await Promise.resolve();
    expect(sendRequest).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(sendRequest).toHaveBeenCalledTimes(3);
    // The timer must also check visibility if the event hasn't been delivered yet.
    setVisibility("hidden", false);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(3);
    control.dispose();
    setVisibility("hidden", false);
    setVisibility("visible", true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sendRequest).toHaveBeenCalledTimes(3);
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

  it("defers a queued pending refresh if the window becomes hidden before the in-flight request completes", async () => {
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

    // Queue a wake refresh while request #1 is in flight, then hide the window before #1 settles.
    focus();
    setVisibility("hidden", false);
    first.resolve({ questions: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Becoming visible again triggers the deferred refresh immediately.
    setVisibility("visible", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(2);

    control.dispose();
  });

  it("immediately clears a stale card on thread switch during an in-flight request and refreshes the new thread", async () => {
    vi.useFakeTimers();
    const { win, composer } = createTestEnvironment("visible");
    const inFlightA = Promise.withResolvers<{ questions: ThreadQuestion[] }>();
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ questions: [sampleQuestion("q-a")] })
      .mockReturnValueOnce(inFlightA.promise)
      .mockResolvedValueOnce({ questions: [sampleQuestion("q-b")] });
    let current = makeContext(composer, "thread-a", sendRequest);

    const control = installRendererQuestions(win, () => current);
    await vi.advanceTimersByTimeAsync(0);
    const cardA = composer.previousElementSibling;
    expect(cardA?.getAttribute("data-codexhost-question")).toBe("q-a");
    expect(cardA?.isConnected).toBe(true);

    // Start a second poll for thread-a that remains in flight when the user switches to thread-b.
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(2);

    current = makeContext(composer, "thread-b", sendRequest);
    control.refreshContext();

    // Thread-a's card must be invalidated immediately, without waiting for request #2 to settle.
    expect(cardA?.isConnected).toBe(false);
    expect(composer.previousElementSibling).toBeNull();
    expect(sendRequest).toHaveBeenCalledTimes(2);

    // When thread-a's stale response arrives, it must not resurrect q-a; instead thread-b refreshes.
    inFlightA.resolve({ questions: [sampleQuestion("q-a")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(3);
    expect(sendRequest).toHaveBeenLastCalledWith(
      THREAD_QUESTIONS_LIST_METHOD,
      { threadId: "thread-b" },
      { priority: "background", timeoutMs: 5000 },
    );
    const cardB = composer.previousElementSibling;
    expect(cardB?.getAttribute("data-codexhost-question")).toBe("q-b");
    expect(cardB?.isConnected).toBe(true);

    control.dispose();
  });

  it("keeps 750ms polling past 15s while a locked thread has an in-progress turn via RPC execution state", async () => {
    vi.useFakeTimers();
    const { win, composer } = createTestEnvironment("visible");
    let executionState: { inProgress: boolean; activeTurnId: string | null } = {
      inProgress: true,
      activeTurnId: "turn-running",
    };
    let disposedResults = 0;
    const rpcManager = {
      getThreadExecutionState: vi.fn((threadId: string) => {
        expect(threadId).toBe("thread-locked");
        const result = Promise.resolve(executionState) as Promise<typeof executionState> & {
          [Symbol.dispose](): void;
        };
        result[Symbol.dispose] = () => {
          disposedResults += 1;
        };
        return result;
      }),
    };
    (win as unknown as { __codexhostRpcSteeringV1?: unknown }).__codexhostRpcSteeringV1 = {
      controller: {
        forHost: (hostId: string) => (hostId === "local" ? rpcManager : null),
      },
    };

    let pendingQuestions: ThreadQuestion[] = [];
    const sendRequest = vi.fn(async () => ({ questions: pendingQuestions }));
    const mainProcessRoute = { kind: "main-process-rpc" as const, sendRequest };
    // Locked thread: context.active is unset (isSubmissionPending is false).
    const current = makeContext(composer, "thread-locked", sendRequest, {
      isThreadRunning: () =>
        readRendererThreadRunning(win, mainProcessRoute, "local", "thread-locked"),
    });

    const control = installRendererQuestions(win, () => current);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Advance past the 15_000ms activity window; running turn must stay on 750ms polling.
    await vi.advanceTimersByTimeAsync(15_000);
    const callsAt15s = sendRequest.mock.calls.length;
    expect(callsAt15s).toBe(21);

    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 1);
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 2);

    // A question emitted after >15s of tool execution appears within a single 750ms tick.
    pendingQuestions = [sampleQuestion("q-late")];
    await vi.advanceTimersByTimeAsync(750);
    const mountedCard = composer.previousElementSibling;
    expect(mountedCard?.getAttribute("data-codexhost-question")).toBe("q-late");
    expect(mountedCard?.isConnected).toBe(true);

    // Once the question clears and the turn finishes, polling throttles back to 10_000ms.
    pendingQuestions = [];
    executionState = { inProgress: false, activeTurnId: null };
    await vi.advanceTimersByTimeAsync(750);
    expect(mountedCard?.isConnected).toBe(false);
    const callsAfterTurnComplete = sendRequest.mock.calls.length;

    await vi.advanceTimersByTimeAsync(9_999);
    expect(sendRequest).toHaveBeenCalledTimes(callsAfterTurnComplete);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendRequest).toHaveBeenCalledTimes(callsAfterTurnComplete + 1);
    expect(disposedResults).toBeGreaterThan(0);

    control.dispose();
  });

  it("reuses an in-flight running probe across 750ms polls so a delayed false still backs off to 10000ms", async () => {
    vi.useFakeTimers();
    const { win, composer } = createTestEnvironment("visible");
    let slowFalse = false;
    const isThreadRunning = vi.fn(() => {
      if (!slowFalse) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        win.setTimeout(() => resolve(false), 1_000);
      });
    });
    const sendRequest = vi.fn(async () => ({ questions: [] }));
    const current = makeContext(composer, "thread-slow-probe", sendRequest, {
      isThreadRunning,
    });

    const control = installRendererQuestions(win, () => current);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    // Expire the 15_000ms activity window while the turn is running at 750ms cadence.
    await vi.advanceTimersByTimeAsync(15_000);
    const callsAt15s = sendRequest.mock.calls.length;
    expect(callsAt15s).toBe(21);

    // List polls finish within 750ms while the running-state probe resolves to false after 1_000ms.
    slowFalse = true;
    const probesBeforeSlow = isThreadRunning.mock.calls.length;
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 1);
    expect(isThreadRunning).toHaveBeenCalledTimes(probesBeforeSlow + 1);

    // Next 750ms poll must reuse the in-flight probe rather than superseding it.
    await vi.advanceTimersByTimeAsync(750);
    expect(sendRequest).toHaveBeenCalledTimes(callsAt15s + 2);
    expect(isThreadRunning).toHaveBeenCalledTimes(probesBeforeSlow + 1);

    // At +1_000ms the reused probe resolves to false and switches polling to 10_000ms.
    await vi.advanceTimersByTimeAsync(250);
    const callsWhenFalseSettled = sendRequest.mock.calls.length;
    expect(callsWhenFalseSettled).toBe(callsAt15s + 2);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(sendRequest).toHaveBeenCalledTimes(callsWhenFalseSettled);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendRequest).toHaveBeenCalledTimes(callsWhenFalseSettled + 1);
    expect(isThreadRunning).toHaveBeenCalledTimes(probesBeforeSlow + 2);

    control.dispose();
  });

  it("detects in-progress turns on legacy native managers via submissionHost", () => {
    let activeTurnId: string | null = "turn-1";
    let pendingStart = false;
    const manager = {
      getTurnCoordinator: () => ({
        options: {
          submissionHost: {
            getActiveTurnId: (threadId: string) => (threadId === "thread-1" ? activeTurnId : null),
            hasPendingTurnStart: (threadId: string) =>
              threadId === "thread-1" ? pendingStart : false,
          },
        },
      }),
    };

    expect(readNativeManagerThreadRunning(manager, "thread-1")).toBe(true);
    expect(readNativeManagerThreadRunning(manager, "other-thread")).toBe(false);

    activeTurnId = null;
    expect(readNativeManagerThreadRunning(manager, "thread-1")).toBe(false);

    pendingStart = true;
    expect(readNativeManagerThreadRunning(manager, "thread-1")).toBe(true);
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

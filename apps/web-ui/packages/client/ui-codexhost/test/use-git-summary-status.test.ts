// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { INITIAL_GIT_SESSION_STATE } from "../src/client/git/git-initial-state.ts";
import type { GitSummaryStoreLike } from "../src/client/git/git-store-loader.ts";
import { useGitSummaryStatus } from "../src/client/summary-island/useGitSummaryStatus.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness(props: {
  readonly gitStore: GitSummaryStoreLike;
  readonly sessionId?: SessionId;
  readonly enabled: boolean;
  readonly refreshToken?: boolean | number;
}) {
  useGitSummaryStatus(props);
  return null;
}

describe("useGitSummaryStatus lazy fetch and session-switch cancellation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("skips git/status fetches when disabled and aborts in-flight refresh on session switch", async () => {
    const calls: Array<{ sessionId: string; signal?: AbortSignal }> = [];
    const store: GitSummaryStoreLike = {
      subscribe: () => () => undefined,
      getSnapshot: () => INITIAL_GIT_SESSION_STATE,
      getChangeCount: () => 0,
      refreshStatusThrottled: vi.fn(async (sessionId, options) => {
        calls.push({ sessionId, signal: options?.signal });
        return undefined;
      }),
      refreshStatus: vi.fn(async (sessionId, options) => {
        calls.push({ sessionId, signal: options?.signal });
        return undefined;
      }),
    };

    // Disabled (e.g., summary island & Git panel closed): triggers zero fetches.
    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "s1" as SessionId,
          enabled: false,
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(calls).toHaveLength(0);

    // Enabling opens lazy fetch for s1.
    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "s1" as SessionId,
          enabled: true,
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sessionId).toBe("s1");
    expect(calls[0]?.signal?.aborted).toBe(false);

    // Switching to s2 immediately aborts s1's signal and starts s2's fetch.
    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "s2" as SessionId,
          enabled: true,
        }),
      );
    });
    expect(calls[0]?.signal?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.sessionId).toBe("s2");
    expect(calls[1]?.signal?.aborted).toBe(false);
  });

  it("keeps an in-flight git status read alive when only refreshToken changes for the same session", async () => {
    const pending = Promise.withResolvers<undefined>();
    const calls: Array<{ sessionId: string; signal?: AbortSignal }> = [];
    const store: GitSummaryStoreLike = {
      subscribe: () => () => undefined,
      getSnapshot: () => INITIAL_GIT_SESSION_STATE,
      getChangeCount: () => 0,
      refreshStatusThrottled: vi.fn((sessionId, options) => {
        calls.push({ sessionId, signal: options?.signal });
        return pending.promise;
      }),
      refreshStatus: vi.fn(async (sessionId, options) => {
        calls.push({ sessionId, signal: options?.signal });
        return undefined;
      }),
    };

    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "group-s1" as SessionId,
          enabled: true,
          refreshToken: 1,
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal?.aborted).toBe(false);

    // Simulating incoming group messages updating room.updatedAt while the first read is still running.
    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "group-s1" as SessionId,
          enabled: true,
          refreshToken: 2,
        }),
      );
    });
    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "group-s1" as SessionId,
          enabled: true,
          refreshToken: 3,
        }),
      );
    });
    expect(calls[0]?.signal?.aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(calls).toHaveLength(1);

    // Once the in-flight read settles, a subsequent refreshToken triggers a new fetch.
    await act(async () => {
      pending.resolve(undefined);
      await Promise.resolve();
    });
    act(() => {
      root.render(
        createElement(Harness, {
          gitStore: store,
          sessionId: "group-s1" as SessionId,
          enabled: true,
          refreshToken: 4,
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.signal?.aborted).toBe(false);
    expect(calls[1]?.signal?.aborted).toBe(false);
  });
});

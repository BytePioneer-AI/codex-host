import { SessionId } from "@deepseek-ai/dsh-session/types";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { describe, expect, it, vi } from "vitest";
import type {
  RemoteStream,
  RemoteStreamItem,
  RemoteStreamOptions,
} from "../../gateway/src/client/remote-stream.ts";
import type { SessionRemotes } from "../src/client/sessions/remotes.ts";
import { Session } from "../src/client/sessions/session.ts";

// Load Gateway client source directly in Node instead of the browser loader bundle.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

const sessionId = SessionId("thread-open-error");

function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function createRawStreamRemotes(
  factory: (signal: AbortSignal) => AsyncIterable<RemoteStreamItem<unknown>>,
): SessionRemotes {
  return {
    $stream<Item>(_options: RemoteStreamOptions<Item>): RemoteStream<Item> {
      const controller = new AbortController();
      const iterable = factory(controller.signal) as AsyncIterable<RemoteStreamItem<Item>>;
      const stream: Partial<RemoteStream<Item>> = {
        signal: controller.signal,
        [Symbol.asyncIterator]() {
          return iterable[Symbol.asyncIterator]();
        },
        async dispose() {
          controller.abort();
        },
        restart() {
          // No-op in synthetic stream boundary.
        },
      };
      return stream as RemoteStream<Item>;
    },
    session: {
      follow: () => {
        throw new Error("follow should not be called directly by raw stream boundary");
      },
    },
  } as unknown as SessionRemotes;
}

function openedItem(): RemoteStreamItem<unknown> {
  return {
    generation: 1,
    signal: new AbortController().signal,
    value: {
      type: "opened",
      cursor: -1,
      page: {
        records: [],
        hasMore: false,
        assistantStream: {
          revision: 0,
        },
      },
    },
    accept() {},
  };
}

describe("Session open and event stream error containment", () => {
  it("wraps non-RemoteFailure errors during doOpen into gateway/internal and enters openState = error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldFail = true;

    const session = new Session(
      sessionId,
      createRawStreamRemotes(async function* (signal) {
        if (shouldFail) {
          throw new Error("unexpected protocol schema mismatch");
        }
        yield openedItem();
        await waitUntilAborted(signal);
      }),
    );

    await expect(session.open()).resolves.toBeUndefined();
    const errored = session.getSnapshot();
    expect(errored.openState).toBe("error");
    expect(errored.openError?.code).toBe("gateway/internal");
    expect(errored.openError?.message).toBe("unexpected protocol schema mismatch");
    expect(consoleError).toHaveBeenCalled();

    // Explicit resync recovers cleanly once the stream succeeds.
    shouldFail = false;
    await expect(session.resync()).resolves.toBeUndefined();
    expect(session.getSnapshot().openState).toBe("open");
    expect(session.getSnapshot().openError).toBeNull();

    await session.dispose();
    consoleError.mockRestore();
  });

  it("wraps non-RemoteFailure errors during live event stream into openState = error without throwing", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let triggerFailure!: () => void;
    const waitForFailure = new Promise<void>((resolve) => {
      triggerFailure = resolve;
    });
    let attempt = 0;

    const session = new Session(
      sessionId,
      createRawStreamRemotes(async function* (signal) {
        attempt += 1;
        yield openedItem();
        if (attempt === 1) {
          await waitForFailure;
          throw new Error("unexpected live event failure");
        }
        await waitUntilAborted(signal);
      }),
    );

    await session.open();
    expect(session.getSnapshot().openState).toBe("open");

    triggerFailure();
    await vi.waitFor(() => {
      expect(session.getSnapshot().openState).toBe("error");
    });
    expect(session.getSnapshot().openError?.code).toBe("gateway/internal");
    expect(session.getSnapshot().openError?.message).toBe("unexpected live event failure");
    expect(consoleError).toHaveBeenCalled();

    // Resync recovers cleanly from the failed stream state.
    await expect(session.resync()).resolves.toBeUndefined();
    expect(session.getSnapshot().openState).toBe("open");
    expect(session.getSnapshot().openError).toBeNull();

    await session.dispose();
    consoleError.mockRestore();
  });

  it("preserves explicit RemoteFailure codes when doOpen fails", async () => {
    const session = new Session(
      sessionId,
      createRawStreamRemotes(async function* () {
        throw new RemoteError("session/not-found", "session missing", { sessionId });
      }),
    );

    await expect(session.open()).resolves.toBeUndefined();
    const snapshot = session.getSnapshot();
    expect(snapshot.openState).toBe("error");
    expect(snapshot.openError?.code).toBe("session/not-found");
    expect(snapshot.openError?.message).toBe("session missing");

    await session.dispose();
  });
});

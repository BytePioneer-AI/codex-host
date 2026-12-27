import type { AttachmentId, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { WEB_ACTIVE_TURN_PROJECTION } from "@codexhost/shared-contracts/constants";
import { CommandId } from "@deepseek-ai/dsh-commands/brand";
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session/types";
import { carrierFailure } from "@deepseek-ai/dsh-api-gateway/client";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { LlmAttemptId, MessageId } from "@deepseek-ai/dsh-llm/brand";
import { expect, it, vi } from "vitest";
import { TYPERT_REMOTE } from "../generated/remote.js";
import {
  COMPOSER_SUGGESTIONS_STORAGE_KEY,
  storeComposerSuggestionsEnabled,
} from "../src/client/composer-suggestions-switch.ts";
import { ProjectionValueStore } from "../src/client/sessions/projection-store.ts";
import type { SessionRemotes } from "../src/client/sessions/remotes.ts";
import { Session } from "../src/client/sessions/session.ts";

// The browser export is a loader bundle. Load the same Gateway source in Node.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

const lostReply = carrierFailure("session/prompt", new Error("HTTP 503")).error;
const sessionId = SessionId("thread");
const text = "Steer the visible Turn";
const content = [{ type: "text" as const, text }];

function fixture(id = sessionId) {
  const prompt = vi
    .fn<SessionRemotes["session"]["prompt"]>()
    .mockResolvedValue({ ok: true, value: { accepted: true } });
  const projections = new ProjectionValueStore();
  const session = new Session(id, { session: { prompt } } as unknown as SessionRemotes, {
    projections,
  });
  return { prompt, projections, session };
}

it("keeps the browser-local clock anchor across observed echo retirement, idle relays, and follow-ups", async () => {
  const frames: FrameRequestCallback[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }) as typeof globalThis.requestAnimationFrame;

  const { push, session } = createLiveFollowFixture({ cursor: -1, records: [] });
  const submittedAt = 1_700_000_000_000;
  vi.useFakeTimers({ now: submittedAt, toFake: ["Date"] });
  try {
    await session.open();
    const first = session.beginSubmission({ mode: "queue", text, attachments: [] });
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    // A repeated idle relay (e.g. session list refresh during upload) must not drop the anchor.
    session.handleRunning(false);
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    // Durable admission retires the echo before running=true arrives, while preserving the anchor.
    push({
      type: "event",
      event: {
        type: "user/message",
        seq: SessionSeq(0),
        time: submittedAt - 30_000,
        surfaceOp: "append",
        data: {
          id: MessageId("msg-anchor-1"),
          role: "user",
          content,
          source: { kind: "user", rpcId: first.requestId },
        },
      },
    });
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(1));
    while (frames.length > 0) frames.shift()!(16);
    expect(session.getSnapshot().pendingSubmissions).toEqual([]);
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    // A follow-up submitted while running=true is still in flight must not reset the anchor.
    vi.setSystemTime(submittedAt + 5_000);
    session.beginSubmission({ mode: "queue", text: "Follow-up", attachments: [] });
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    session.handleRunning(true);
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    // Queued additions during the run do not reset the clock; ending the run clears it.
    vi.setSystemTime(submittedAt + 12_000);
    session.beginSubmission({ mode: "queue", text: "Queued while running", attachments: [] });
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    session.handleRunning(false);
    expect(session.getSnapshot().localRunStartTime).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await session.dispose();
    globalThis.requestAnimationFrame = originalRaf;
  }
});

it("clears the local clock anchor on definite failure while keeping unconfirmed sends until retry", async () => {
  const { prompt, session } = fixture();
  const baseTime = 1_700_000_000_000;
  vi.useFakeTimers({ now: baseTime });
  try {
    // Pre-prompt abandon (e.g. attachment failure) clears the anchor so another client's run
    // does not inherit a stale local timestamp.
    const abandoned = session.beginSubmission({ mode: "queue", text, attachments: [] });
    expect(session.getSnapshot().localRunStartTime).toBe(baseTime);
    abandoned.abandon();
    expect(session.getSnapshot().localRunStartTime).toBeUndefined();
    session.handleRunning(true);
    expect(session.getSnapshot().localRunStartTime).toBeUndefined();
    session.handleRunning(false);

    // Definite prompt rejection clears the anchor for both echo-backed and direct prompt paths.
    vi.setSystemTime(baseTime + 10_000);
    prompt.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError("host/rejected", "Busy", { hostCode: -32072 }),
    });
    const rejected = session.beginSubmission({ mode: "queue", text, attachments: [] });
    await session.prompt(content, "queue", undefined, rejected.requestId);
    expect(session.getSnapshot().localRunStartTime).toBeUndefined();

    vi.setSystemTime(baseTime + 20_000);
    prompt.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError("host/rejected", "Busy", { hostCode: -32072 }),
    });
    await session.prompt(content, "queue");
    expect(session.getSnapshot().localRunStartTime).toBeUndefined();

    // Unconfirmed send keeps the anchor if Host starts running, but a new idle retry refreshes it.
    vi.setSystemTime(baseTime + 30_000);
    prompt.mockResolvedValueOnce({ ok: false, error: lostReply });
    const uncertain = session.beginSubmission({ mode: "queue", text, attachments: [] });
    await session.prompt(content, "queue", undefined, uncertain.requestId);
    expect(session.getSnapshot().localRunStartTime).toBe(baseTime + 30_000);

    vi.setSystemTime(baseTime + 45_000);
    session.beginSubmission({ mode: "queue", text: "Retry", attachments: [] });
    expect(session.getSnapshot().localRunStartTime).toBe(baseTime + 45_000);
  } finally {
    vi.useRealTimers();
    await session.dispose();
  }
});

it("clears the local clock anchor when a reconnect snapshot shows the anchored turn ended", async () => {
  const { replace, session } = createLiveFollowFixture({ cursor: -1, records: [] });
  const submittedAt = 1_700_000_000_000;
  vi.useFakeTimers({ now: submittedAt, toFake: ["Date"] });
  try {
    await session.open();
    const submission = session.beginSubmission({ mode: "queue", text, attachments: [] });
    expect(session.getSnapshot().localRunStartTime).toBe(submittedAt);

    // Browser missed both running=true and running=false; resync delivers the completed turn.
    replace({
      cursor: 2,
      records: [
        {
          type: "event",
          event: {
            type: "turn/start",
            seq: SessionSeq(0),
            time: submittedAt,
            data: { turn: 1 },
          },
        },
        {
          type: "event",
          event: {
            type: "user/message",
            seq: SessionSeq(1),
            time: submittedAt,
            surfaceOp: "append",
            data: {
              id: MessageId("msg-missed-run"),
              role: "user",
              content,
              source: { kind: "user", rpcId: submission.requestId },
            },
          },
        },
        {
          type: "event",
          event: {
            type: "turn/end",
            seq: SessionSeq(2),
            time: submittedAt + 5_000,
            data: { turn: 1, reason: { kind: "completed" } },
          },
        },
      ],
    });
    await vi.waitFor(() => expect(session.getSnapshot().localRunStartTime).toBeUndefined());
  } finally {
    vi.useRealTimers();
    await session.dispose();
  }
});

it("rejects a prepared steer after its Session retires the submission", async () => {
  const { prompt, projections, session } = fixture();
  projections.apply(WEB_ACTIVE_TURN_PROJECTION, "original-turn", SessionSeq(1));
  const onRetire = vi.fn();
  const submission = session.beginSubmission({ mode: "steer", text, attachments: [], onRetire });

  await session.dispose();
  projections.apply(WEB_ACTIVE_TURN_PROJECTION, "replacement-turn", SessionSeq(2));

  await expect(
    session.prompt(content, "steer", undefined, submission.requestId),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: "remote/turn-changed" },
  });
  expect(prompt).not.toHaveBeenCalled();
  expect(onRetire).toHaveBeenCalledExactlyOnceWith({ reason: "failed" });
});

it.each(["original-turn", null])(
  "sends the registered target %s even when the projection has changed",
  async (target) => {
    const { prompt, projections, session } = fixture();
    projections.apply(WEB_ACTIVE_TURN_PROJECTION, target, SessionSeq(1));
    const submission = session.beginSubmission({ mode: "steer", text, attachments: [] });
    projections.apply(WEB_ACTIVE_TURN_PROJECTION, "replacement-turn", SessionSeq(2));

    await session.prompt(content, "steer", undefined, submission.requestId);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedTurnId: target }),
      undefined,
    );
    await session.dispose();
  },
);

it("uses the current projection for a direct steer without a registered submission", async () => {
  const { prompt, projections, session } = fixture();
  projections.apply(WEB_ACTIVE_TURN_PROJECTION, "current-turn", SessionSeq(1));

  await session.prompt(content, "steer");
  expect(prompt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedTurnId: "current-turn" }),
    undefined,
  );
  await session.dispose();
});

it("retires only the matching typed command echo without a user message", async () => {
  const { session: draft } = fixture(SessionId("draft-thread"));
  const { session } = fixture();
  const send = () => draft.beginSubmission({ mode: "queue", text: "/compress", attachments: [] });
  const first = send();
  const second = send();
  session.eventSource.replace(
    [
      {
        type: "event",
        event: {
          type: "command/run",
          seq: SessionSeq(0),
          time: 1,
          data: {
            commandId: CommandId("manual"),
            name: "compress",
            source: { kind: "user", rpcId: first.requestId },
          },
        },
      },
    ],
    false,
  );
  draft.handoffSubmissions(session);
  await draft.dispose();
  await vi.waitFor(() =>
    expect(session.getSnapshot().pendingSubmissions.map((s) => s.requestId)).toEqual([
      second.requestId,
    ]),
  );
  await session.dispose();
});

it("keeps the first echo across canonical binding and draft disposal", async () => {
  const { session: draft } = fixture(SessionId("draft-thread"));
  const { session: canonical } = fixture(SessionId("canonical-thread"));
  const retired: unknown[] = [];
  const submission = draft.beginSubmission({
    mode: "queue",
    text: "First message",
    attachments: [],
    onRetire: (result) => retired.push(result),
  });
  const echo = draft.getSnapshot().pendingSubmissions[0];

  draft.handoffSubmissions(canonical);
  draft.handoffSubmissions(canonical);
  expect(draft.getSnapshot().pendingSubmissions).toEqual([echo]);
  expect(canonical.getSnapshot().pendingSubmissions).toEqual([echo]);
  await draft.dispose();
  expect(canonical.getSnapshot().pendingSubmissions).toEqual([echo]);
  expect(retired).toEqual([]);

  // A pre-prompt failure still reaches the new owner, including after draft disposal.
  submission.abandon();
  expect(canonical.getSnapshot().pendingSubmissions).toEqual([]);
  expect(retired).toEqual([{ reason: "failed" }]);
  await canonical.dispose();
  expect(retired).toHaveLength(1);
});

it("routes an in-flight prompt rejection to its canonical echo", async () => {
  const { session: draft, prompt } = fixture(SessionId("draft-thread"));
  const { session: canonical } = fixture(SessionId("canonical-thread"));
  let reject!: (value: Awaited<ReturnType<typeof prompt>>) => void;
  prompt.mockReturnValue(
    new Promise((resolve) => {
      reject = resolve;
    }),
  );
  const submission = draft.beginSubmission({ mode: "queue", text, attachments: [] });
  const sending = draft.prompt(content, "queue", undefined, submission.requestId);
  draft.handoffSubmissions(canonical);
  await draft.dispose();

  reject({ ok: false, error: new RemoteError("test/rejected", "Rejected", {}) });
  await sending;
  expect(canonical.getSnapshot().pendingSubmissions).toEqual([]);
  expect(canonical.getSnapshot().promptError?.error.code).toBe("test/rejected");
  await canonical.dispose();
});

it.each([
  new RemoteError("remote/outcome-unknown", "Disconnected", {}),
  lostReply,
  new RemoteError("host/rejected", "Timeout", { hostCode: -32093 }),
])("retires a transferred echo once when history confirms the send before %s", async (error) => {
  const { session: draft, prompt } = fixture(SessionId("draft-thread"));
  const { session: canonical } = fixture(SessionId("canonical-thread"));
  let complete!: (value: Awaited<ReturnType<typeof prompt>>) => void;
  prompt.mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const retired: unknown[] = [];
  const submission = draft.beginSubmission({
    mode: "queue",
    text,
    attachments: [],
    onRetire: (result) => retired.push(result),
  });
  const sending = draft.prompt(content, "queue", undefined, submission.requestId);
  canonical.eventSource.replace(
    [
      {
        type: "event",
        event: {
          type: "user/message",
          seq: SessionSeq(0),
          time: 1,
          data: {
            id: MessageId("message"),
            role: "user",
            content,
            source: { kind: "user", rpcId: submission.requestId },
          },
        },
      },
    ],
    false,
  );

  draft.handoffSubmissions(canonical);
  await draft.dispose();
  await vi.waitFor(() => expect(canonical.getSnapshot().pendingSubmissions).toEqual([]));
  expect(retired).toEqual([{ reason: "observed", attachments: [] }]);
  canonical.eventSource.replace([], false);
  complete({ ok: false, error });
  await expect(sending).resolves.toEqual({ ok: true, value: { accepted: true } });
  expect(canonical.getSnapshot().promptError).toBeNull();
  submission.abandon();
  await canonical.dispose();
  expect(retired).toHaveLength(1);
});

it.each([
  [lostReply, true],
  [new RemoteError("host/rejected", "Timeout", { hostCode: -32093 }), true],
  [new RemoteError("host/rejected", "Unavailable", { hostCode: -32090 }), true],
  [new RemoteError("host/rejected", "Busy", { hostCode: -32072 }), false],
  [new RemoteError("gateway/internal", "Dispatch failed", {}), false],
] as const)("reconciles only uncertain sends for %s", async (error, uncertain) => {
  const { session, projections, prompt } = fixture();
  const submission = session.beginSubmission({ mode: "queue", text, attachments: [] });
  prompt.mockResolvedValue({ ok: false, error });
  await session.prompt(content, "queue", undefined, submission.requestId);

  const receipt = (rpcId: string, seq: number) =>
    projections.apply(
      "inbox",
      {
        "next-turn": [
          { id: MessageId("queued"), role: "user", content, source: { kind: "user", rpcId } },
        ],
        "next-step": [],
      },
      SessionSeq(seq),
    );
  receipt("another-send", 1);
  await Promise.resolve();
  expect(session.getSnapshot().promptError?.error).toBe(error);
  receipt(submission.requestId, 2);
  await Promise.resolve();
  expect(session.getSnapshot().promptError?.error).toBe(uncertain ? undefined : error);
  await session.dispose();
});

it("states with each prompt whether this page shows next-message suggestions", async () => {
  const { prompt, session } = fixture();
  const stated = async () => {
    await session.prompt(content, "queue");
    return prompt.mock.lastCall?.[0].composerSuggestions;
  };
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  try {
    expect(await stated()).toBe(false);
    // Another window of this browser turns it on.
    stored.set(COMPOSER_SUGGESTIONS_STORAGE_KEY, "true");
    expect(await stated()).toBe(true);
    storeComposerSuggestionsEnabled(false);
    expect(await stated()).toBe(false);
    // The browser denies storage: the switch lasts until the page is reloaded.
    vi.stubGlobal("localStorage", undefined);
    storeComposerSuggestionsEnabled(true);
    expect(await stated()).toBe(true);
  } finally {
    storeComposerSuggestionsEnabled(false);
    vi.unstubAllGlobals();
    await session.dispose();
  }
});

it("preserves the remote delivery fields in the strict prompt wire codecs", () => {
  const prompt = TYPERT_REMOTE.descriptors.find(
    (descriptor) => descriptor.namespace === "session" && descriptor.method === "prompt",
  );
  const request = prompt?.parameters[0]?.codec;
  const receipt = prompt?.result;
  if (request?.mode !== "strict" || receipt?.mode !== "strict") throw new Error("missing codec");

  const input = { requestId: "request", sessionId, mode: "steer", content };
  expect(request.create().parse(input)).toEqual(input);
  expect(request.create().parse({ ...input, expectedTurnId: "original-turn" })).toEqual({
    ...input,
    expectedTurnId: "original-turn",
  });
  expect(request.create().parse({ ...input, expectedTurnId: null })).toEqual({
    ...input,
    expectedTurnId: null,
  });
  const idle = { ...input, mode: "queue", sendWhenIdle: true, composerSuggestions: true };
  expect(request.create().parse(idle)).toEqual(idle);
  expect(receipt.create().parse({ accepted: true, queueStartUnconfirmed: true })).toEqual({
    accepted: true,
    queueStartUnconfirmed: true,
  });
});

it("fires onObserved synchronously on durable user/message before the echo retirement frame", async () => {
  const frames: FrameRequestCallback[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }) as typeof globalThis.requestAnimationFrame;

  const peerAttachment: ImageAttachmentRef = {
    attachmentId: "peer-image:sha256-deadbeef" as AttachmentId,
    name: "image-1.webp",
    mediaType: "image/png",
    bytes: 0,
    width: 64,
    height: 64,
  };

  let deliverLive!: (event: unknown) => void;
  let releaseStream!: () => void;
  const liveEvent = new Promise<unknown>((resolve) => {
    deliverLive = resolve;
  });
  const keepOpen = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });

  const makeStream = <Frame>(open: (signal: AbortSignal) => AsyncIterable<Frame>) => {
    const controller = new AbortController();
    return {
      async *[Symbol.asyncIterator]() {
        for await (const value of open(controller.signal)) {
          yield { value, generation: 1, accept: () => {} };
        }
      },
      dispose: vi.fn(async () => {
        controller.abort();
      }),
    };
  };

  const session = new Session(sessionId, {
    $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) =>
      makeStream(open),
    session: {
      prompt: vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } }),
      follow: async function* (_req: unknown, signal: AbortSignal) {
        yield {
          type: "snapshot",
          epoch: "ep-1",
          cursor: -1,
          records: [],
          hasMore: false,
          assistantStream: { revision: 0, blocks: [] },
        };
        const event = await liveEvent;
        yield {
          type: "event",
          event,
        };
        await Promise.race([
          keepOpen,
          new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      },
    },
  } as unknown as SessionRemotes);

  try {
    await session.open();
    const onObserved = vi.fn();
    const onRetire = vi.fn();
    const submission = session.beginSubmission({
      mode: "queue",
      text: "check remote image",
      attachments: [],
      onObserved,
      onRetire,
    });

    deliverLive({
      type: "user/message",
      seq: SessionSeq(0),
      time: 2,
      surfaceOp: "append",
      data: {
        id: MessageId("msg-peer-1"),
        role: "user",
        content: [
          { type: "image", attachment: peerAttachment },
          { type: "text", text: "check remote image" },
        ],
        source: { kind: "user", rpcId: submission.requestId },
      },
    });

    await vi.waitFor(() => {
      expect(session.eventSource.getSnapshot().entries).toHaveLength(1);
    });

    // Before the scheduled retirement animation frame runs, onObserved has already fired
    // synchronously while the echo remains in pendingSubmissions until onRetire.
    expect(onObserved).toHaveBeenCalledExactlyOnceWith([peerAttachment]);
    expect(onRetire).not.toHaveBeenCalled();
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1);
    expect(frames.length).toBeGreaterThanOrEqual(1);

    // Flushing animation frames retires the echo once without firing onObserved a second time.
    while (frames.length > 0) frames.shift()!(16);
    expect(onObserved).toHaveBeenCalledTimes(1);
    expect(onRetire).toHaveBeenCalledExactlyOnceWith({
      reason: "observed",
      attachments: [peerAttachment],
    });
    expect(session.getSnapshot().pendingSubmissions).toEqual([]);
  } finally {
    releaseStream();
    await session.dispose();
    globalThis.requestAnimationFrame = originalRaf;
  }
});

it("does not notify SessionSnapshot subscribers on assistant live-chunk frames while tracking transient bytes", async () => {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (frame: unknown) => {
    queue.push(frame);
    wake?.();
    wake = undefined;
  };

  const makeStream = <Frame>(open: (signal: AbortSignal) => AsyncIterable<Frame>) => {
    const controller = new AbortController();
    return {
      async *[Symbol.asyncIterator]() {
        for await (const value of open(controller.signal)) {
          yield { value, generation: 1, accept: () => {} };
        }
      },
      dispose: vi.fn(async () => {
        closed = true;
        wake?.();
        controller.abort();
      }),
    };
  };

  const session = new Session(sessionId, {
    $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) =>
      makeStream(open),
    session: {
      prompt: vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } }),
      follow: async function* (_req: unknown, signal: AbortSignal) {
        yield {
          type: "snapshot",
          epoch: "ep-1",
          cursor: 1,
          records: [
            {
              type: "event",
              event: { type: "turn/start", seq: SessionSeq(0), time: 1, data: { turn: 1 } },
            },
            {
              type: "event",
              event: {
                type: "step/start",
                seq: SessionSeq(1),
                time: 2,
                data: { turn: 1, step: 1 },
              },
            },
          ],
          hasMore: false,
          assistantStream: { revision: 0, blocks: [] },
        };
        while (!closed && !signal.aborted) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            continue;
          }
          yield queue.shift();
        }
      },
    },
  } as unknown as SessionRemotes);

  try {
    await session.open();
    // Flush any post-open microtask notifications before subscribing to measure chunk churn.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const listener = vi.fn();
    const unsubscribe = session.subscribe(listener);
    const snapshotBefore = session.getSnapshot();
    const bytesBefore = session.estimatedBytes();
    const attemptId = LlmAttemptId("attempt-1");

    push({
      type: "assistant-stream",
      frame: {
        type: "start",
        revision: 1,
        attemptId,
        startedAfterSeq: SessionSeq(1),
        turn: 1,
        step: 1,
      },
    });
    for (let index = 0; index < 20; index += 1) {
      push({
        type: "assistant-stream",
        frame: {
          type: "chunk",
          revision: index + 2,
          attemptId,
          index,
          time: 10 + index,
          chunk: { type: "text-delta", index: 0, text: "x".repeat(128) },
        },
      });
    }

    await vi.waitFor(() => {
      expect(session.eventSource.getSnapshot().entries).toHaveLength(22);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Zero SessionSnapshot rebuilds or subscriber notifications for live chunks.
    expect(listener).not.toHaveBeenCalled();
    expect(session.getSnapshot()).toBe(snapshotBefore);
    expect(session.estimatedBytes()).toBeGreaterThan(bytesBefore + 4_000);

    // Abandonment retires transient rows and releases their estimated bytes without snapshot churn.
    push({
      type: "assistant-stream",
      frame: {
        type: "end",
        revision: 22,
        attemptId,
        index: 20,
        outcome: { kind: "abandoned" },
      },
    });
    await vi.waitFor(() => {
      expect(session.eventSource.getSnapshot().entries).toHaveLength(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).not.toHaveBeenCalled();
    expect(session.estimatedBytes()).toBe(bytesBefore);

    // Real snapshot-visible changes (running, errors) still notify subscribers immediately.
    session.handleRunning(true);
    await vi.waitFor(() => {
      expect(listener).toHaveBeenCalledTimes(1);
    });
    expect(session.getSnapshot().running).toBe(true);
    unsubscribe();
  } finally {
    await session.dispose();
  }
});

it("skips redundant eventSource.replace on 0-delta resume opening while finishing openState and projections", async () => {
  const cachedRecord = {
    type: "event" as const,
    event: {
      seq: 0,
      time: 1,
      type: "user/message",
      data: {
        id: MessageId("m0"),
        source: { kind: "user" },
        content: [{ type: "text", text: "hi" }],
      },
    },
  };
  let followCalls = 0;
  const session = new Session(
    sessionId,
    {
      session: {
        follow: async function* (_req: unknown, signal: AbortSignal) {
          followCalls += 1;
          yield {
            type: "snapshot",
            epoch: "epoch-1",
            resumedAfter: 0,
            cursor: 0,
            records: [],
            hasMore: false,
            header: {
              version: 4,
              id: sessionId,
              createdAt: 1,
              cwd: "/tmp/ws",
              isSeeded: false,
              agentPreset: "standard",
            },
            projections: { asOfSeq: 0, values: { title: "Resumed Title" } },
            assistantStream: { revision: 0 },
          };
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        events: vi.fn(),
        prompt: vi.fn(),
      },
      $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) => {
        const controller = new AbortController();
        return {
          signal: controller.signal,
          restart: () => {},
          dispose: async () => {
            controller.abort();
          },
          [Symbol.asyncIterator]: async function* () {
            for await (const value of open(controller.signal)) {
              yield { generation: 1, signal: controller.signal, value, accept: () => {} };
            }
          },
        };
      },
    } as unknown as SessionRemotes,
    {
      projections: new ProjectionValueStore(),
      cachedView: {
        entries: [cachedRecord as never],
        hasMore: false,
        baseSeq: 0 as never,
        projections: {},
        journal: {
          epoch: "epoch-1",
          cursor: 0,
          records: [cachedRecord as never],
          hasMore: false,
        },
      },
    },
  );
  try {
    const revBefore = session.eventSource.getSnapshot().revision;
    const eventListener = vi.fn();
    const stop = session.eventSource.subscribe(eventListener);

    await session.open();

    expect(followCalls).toBe(1);
    expect(session.getSnapshot().openState).toBe("open");
    expect(session.projections.get("title")).toBe("Resumed Title");
    // 0-delta resume must keep the pre-populated eventSource window untouched (no second replaceWindow).
    expect(session.eventSource.getSnapshot().revision).toBe(revBefore);
    expect(eventListener).not.toHaveBeenCalled();
    stop();
  } finally {
    await session.dispose();
  }
});

it("still replaces eventSource on 0-delta resume when transient assistant chunks remain from a prior attempt", async () => {
  const cachedRecord = {
    type: "event" as const,
    event: {
      seq: 0,
      time: 1,
      type: "user/message",
      data: {
        id: MessageId("m0"),
        source: { kind: "user" },
        content: [{ type: "text", text: "hi" }],
      },
    },
  };
  let attempt = 0;
  let restartStream: (() => void) | undefined;
  const session = new Session(
    sessionId,
    {
      session: {
        follow: async function* (_req: unknown, signal: AbortSignal) {
          attempt += 1;
          yield {
            type: "snapshot",
            epoch: "epoch-1",
            resumedAfter: 0,
            cursor: 0,
            records: [],
            hasMore: false,
            header: {
              version: 4,
              id: sessionId,
              createdAt: 1,
              cwd: "/tmp/ws",
              isSeeded: false,
              agentPreset: "standard",
            },
            projections: { asOfSeq: 0, values: { title: "Transient Title" } },
            assistantStream: { revision: attempt },
          };
          if (attempt === 1) {
            yield {
              type: "assistant-stream",
              frame: {
                type: "start",
                revision: 2,
                attemptId: "attempt-1",
                startedAfterSeq: 0,
                turn: 1,
                step: 1,
              },
            };
            yield {
              type: "assistant-stream",
              frame: {
                type: "chunk",
                revision: 3,
                attemptId: "attempt-1",
                index: 0,
                time: 2,
                chunk: { type: "text-delta", text: "partial" },
              },
            };
          }
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        events: vi.fn(),
        prompt: vi.fn(),
      },
      $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) => {
        let controller = new AbortController();
        let disposed = false;
        let wake: (() => void) | undefined;
        restartStream = () => {
          controller.abort();
          controller = new AbortController();
          wake?.();
        };
        return {
          get signal() {
            return controller.signal;
          },
          restart: () => restartStream?.(),
          dispose: async () => {
            disposed = true;
            controller.abort();
            wake?.();
          },
          [Symbol.asyncIterator]: async function* () {
            let generation = 0;
            while (!disposed) {
              generation += 1;
              const current = controller;
              for await (const value of open(current.signal)) {
                yield { generation, signal: current.signal, value, accept: () => {} };
              }
              if (disposed) break;
              if (current === controller) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
            }
          },
        };
      },
    } as unknown as SessionRemotes,
    {
      projections: new ProjectionValueStore(),
      cachedView: {
        entries: [cachedRecord as never],
        hasMore: false,
        baseSeq: 0 as never,
        projections: {},
        journal: {
          epoch: "epoch-1",
          cursor: 0,
          records: [cachedRecord as never],
          hasMore: false,
        },
      },
    },
  );
  try {
    await session.open();
    // Wait until the live transient chunk from attempt-1 lands in eventSource.
    await vi.waitFor(() => {
      expect(session.eventSource.getSnapshot().entries.some((e) => e.type === "transient")).toBe(
        true,
      );
    });
    // Trigger a 0-delta resume with no activeAttempt: stale transient rows must be cleared.
    restartStream?.();
    await vi.waitFor(() => {
      expect(attempt).toBe(2);
      expect(session.eventSource.getSnapshot().entries.some((e) => e.type === "transient")).toBe(
        false,
      );
    });
    expect(session.eventSource.getSnapshot().entries).toHaveLength(1);
  } finally {
    await session.dispose();
  }
});

it("suppresses promptError when options.suppressError returns true, while still retiring the failed echo and forwarding across handoff", async () => {
  const { session: draft, prompt: draftPrompt } = fixture(SessionId("draft-suppress"));
  const { session: canonical, prompt: canonicalPrompt } = fixture(SessionId("canonical-suppress"));
  const fileNotStaged = new RemoteError(
    "session/attachment-invalid",
    "File was not uploaded for this session.",
    { reason: "FILE_NOT_STAGED" },
  );
  canonicalPrompt
    .mockResolvedValueOnce({ ok: false, error: fileNotStaged })
    .mockResolvedValueOnce({ ok: false, error: fileNotStaged });
  draftPrompt.mockResolvedValueOnce({ ok: false, error: fileNotStaged });

  const retired: unknown[] = [];
  const first = canonical.beginSubmission({
    mode: "queue",
    text,
    attachments: [],
    onRetire: (result) => retired.push(result),
  });
  const firstResult = await canonical.prompt(content, "queue", undefined, first.requestId, {
    suppressError: (error) =>
      error.code === "session/attachment-invalid" && error.details.reason === "FILE_NOT_STAGED",
  });
  expect(firstResult.ok).toBe(false);
  expect(canonical.getSnapshot().pendingSubmissions).toEqual([]);
  expect(retired).toEqual([{ reason: "failed" }]);
  expect(canonical.getSnapshot().promptError).toBeNull();

  // When suppressError returns false, promptError is populated normally.
  const second = canonical.beginSubmission({ mode: "queue", text, attachments: [] });
  await canonical.prompt(content, "queue", undefined, second.requestId, {
    suppressError: () => false,
  });
  expect(canonical.getSnapshot().promptError).toMatchObject({
    op: "send",
    requestId: second.requestId,
    error: { code: "session/attachment-invalid", details: { reason: "FILE_NOT_STAGED" } },
  });

  // Handoff forwards options.suppressError to the canonical target.
  canonicalPrompt.mockResolvedValueOnce({ ok: false, error: fileNotStaged });
  const handed = draft.beginSubmission({ mode: "queue", text, attachments: [] });
  draft.handoffSubmissions(canonical);
  await draft.prompt(content, "queue", undefined, handed.requestId, {
    suppressError: (error) =>
      error.code === "session/attachment-invalid" && error.details.reason === "FILE_NOT_STAGED",
  });
  expect(canonical.getSnapshot().promptError).toBeNull();
  expect(draftPrompt).not.toHaveBeenCalled();

  await draft.dispose();
  await canonical.dispose();
});

function createLiveFollowFixture(initialSnapshot: {
  readonly cursor: number;
  readonly records: readonly unknown[];
  readonly projections: { readonly asOfSeq: number; readonly values: Record<string, unknown> };
}) {
  const queue: unknown[] = [];
  let currentSnapshot = initialSnapshot;
  let wake: (() => void) | undefined;
  let closed = false;
  let snapshotIndex = 0;
  let restartStream: (() => void) | undefined;
  const push = (frame: unknown) => {
    queue.push(frame);
    wake?.();
    wake = undefined;
  };
  const replace = (nextSnapshot: typeof initialSnapshot) => {
    currentSnapshot = nextSnapshot;
    queue.length = 0;
    restartStream?.();
  };
  const prompt = vi
    .fn<SessionRemotes["session"]["prompt"]>()
    .mockResolvedValue({ ok: true, value: { accepted: true } });
  const projections = new ProjectionValueStore();

  const session = new Session(
    sessionId,
    {
      $stream: ({ open }: { open: (signal: AbortSignal) => AsyncIterable<unknown> }) => {
        let controller = new AbortController();
        restartStream = () => {
          controller.abort();
          controller = new AbortController();
          wake?.();
        };
        return {
          get signal() {
            return controller.signal;
          },
          restart: () => restartStream?.(),
          dispose: vi.fn(async () => {
            closed = true;
            wake?.();
            controller.abort();
          }),
          [Symbol.asyncIterator]: async function* () {
            let generation = 0;
            while (!closed) {
              generation += 1;
              const current = controller;
              for await (const value of open(current.signal)) {
                yield { generation, signal: current.signal, value, accept: () => {} };
              }
              if (closed) break;
              if (current === controller) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
            }
          },
        };
      },
      session: {
        prompt,
        follow: async function* (_req: unknown, signal: AbortSignal) {
          snapshotIndex += 1;
          yield {
            type: "snapshot",
            epoch: `ep-${snapshotIndex}`,
            cursor: currentSnapshot.cursor,
            records: currentSnapshot.records,
            hasMore: false,
            projections: currentSnapshot.projections,
            assistantStream: { revision: 0, blocks: [] },
          };
          while (!closed && !signal.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
              continue;
            }
            yield queue.shift();
          }
        },
      },
    } as unknown as SessionRemotes,
    { projections },
  );

  return { session, prompt, projections, push, replace };
}

it("retires unadmitted steering echoes when the steered turn ends or is interrupted", async () => {
  const { session, push } = createLiveFollowFixture({
    cursor: 0,
    records: [
      {
        type: "event",
        event: { type: "turn/start", seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      },
    ],
    projections: { asOfSeq: 0, values: { [WEB_ACTIVE_TURN_PROJECTION]: "turn-1" } },
  });

  try {
    await session.open();
    session.handleRunning(true);

    const retiredFirst: unknown[] = [];
    const retiredSecond: unknown[] = [];
    const first = session.beginSubmission({
      mode: "steer",
      text: "first steer",
      attachments: [],
      onRetire: (result) => retiredFirst.push(result),
    });
    const second = session.beginSubmission({
      mode: "steer",
      text: "second steer",
      attachments: [],
      onRetire: (result) => retiredSecond.push(result),
    });

    await session.prompt(
      [{ type: "text", text: "first steer" }],
      "steer",
      undefined,
      first.requestId,
    );
    await session.prompt(
      [{ type: "text", text: "second steer" }],
      "steer",
      undefined,
      second.requestId,
    );

    expect(session.getSnapshot().pendingSubmissions).toHaveLength(2);
    expect(session.getSnapshot().pendingSubmissions.every((s) => s.placement === "steering")).toBe(
      true,
    );

    push({
      type: "event",
      event: {
        type: "turn/end",
        seq: SessionSeq(1),
        time: 2,
        data: { turn: 1, reason: { kind: "aborted" } },
      },
    });
    push({
      type: "projection",
      sessionId,
      key: WEB_ACTIVE_TURN_PROJECTION,
      value: null,
      seq: 1,
    });

    await vi.waitFor(() => {
      expect(session.getSnapshot().pendingSubmissions).toEqual([]);
    });
    expect(retiredFirst).toEqual([{ reason: "failed" }]);
    expect(retiredSecond).toEqual([{ reason: "failed" }]);
  } finally {
    await session.dispose();
  }
});

it("preserves newTurn external steers and active-turn reconnects, while retiring unadmitted steers on turn-change replace", async () => {
  const frames: FrameRequestCallback[] = [];
  const originalRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }) as typeof globalThis.requestAnimationFrame;

  const { session, push, replace } = createLiveFollowFixture({
    cursor: 0,
    records: [
      {
        type: "event",
        event: { type: "turn/start", seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      },
    ],
    projections: { asOfSeq: 0, values: { [WEB_ACTIVE_TURN_PROJECTION]: "turn-1" } },
  });

  try {
    await session.open();
    session.handleRunning(true);

    // Case A: external harness newTurn steer ends turn-1, starts turn-2, admits r1, then updates projection.
    const observedA: unknown[] = [];
    const retiredA: unknown[] = [];
    const r1 = session.beginSubmission({
      mode: "steer",
      text: "newTurn steer",
      attachments: [],
      onObserved: (attachments) => observedA.push(attachments),
      onRetire: (result) => retiredA.push(result),
    });
    await session.prompt(
      [{ type: "text", text: "newTurn steer" }],
      "steer",
      undefined,
      r1.requestId,
    );

    push({
      type: "event",
      event: {
        type: "turn/end",
        seq: SessionSeq(1),
        time: 2,
        data: { turn: 1, reason: { kind: "aborted" } },
      },
    });
    push({
      type: "event",
      event: { type: "turn/start", seq: SessionSeq(2), time: 3, data: { turn: 2 } },
    });
    push({
      type: "event",
      event: {
        type: "user/message",
        seq: SessionSeq(3),
        time: 4,
        surfaceOp: "append",
        data: {
          id: MessageId("msg-newturn-1"),
          role: "user",
          content: [{ type: "text", text: "newTurn steer" }],
          source: { kind: "user", rpcId: r1.requestId },
        },
      },
    });
    push({
      type: "projection",
      sessionId,
      key: WEB_ACTIVE_TURN_PROJECTION,
      value: "turn-2",
      seq: 3,
    });

    await vi.waitFor(() => {
      expect(observedA).toEqual([[]]);
    });
    while (frames.length > 0) frames.shift()!(16);
    expect(retiredA).toEqual([{ reason: "observed", attachments: [] }]);
    expect(session.getSnapshot().pendingSubmissions).toEqual([]);

    // Case B: reconnect replace keeps steering targeting still-open turn-2, then retires when turn-3 replaces it.
    const retiredB: unknown[] = [];
    const r2 = session.beginSubmission({
      mode: "steer",
      text: "turn-2 steer",
      attachments: [],
      onRetire: (result) => retiredB.push(result),
    });
    await session.prompt(
      [{ type: "text", text: "turn-2 steer" }],
      "steer",
      undefined,
      r2.requestId,
    );

    replace({
      cursor: 2,
      records: [
        {
          type: "event",
          event: { type: "turn/start", seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        },
        {
          type: "event",
          event: {
            type: "turn/end",
            seq: SessionSeq(1),
            time: 2,
            data: { turn: 1, reason: { kind: "aborted" } },
          },
        },
        {
          type: "event",
          event: { type: "turn/start", seq: SessionSeq(2), time: 3, data: { turn: 2 } },
        },
      ],
      projections: { asOfSeq: 2, values: { [WEB_ACTIVE_TURN_PROJECTION]: "turn-2" } },
    });

    await vi.waitFor(() => {
      expect(session.eventSource.getSnapshot().entries).toHaveLength(3);
    });
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1);
    expect(retiredB).toEqual([]);

    replace({
      cursor: 3,
      records: [
        {
          type: "event",
          event: { type: "turn/start", seq: SessionSeq(0), time: 3, data: { turn: 2 } },
        },
        {
          type: "event",
          event: {
            type: "turn/end",
            seq: SessionSeq(1),
            time: 5,
            data: { turn: 2, reason: { kind: "aborted" } },
          },
        },
        {
          type: "event",
          event: { type: "turn/start", seq: SessionSeq(2), time: 6, data: { turn: 3 } },
        },
        {
          type: "event",
          event: {
            type: "user/message",
            seq: SessionSeq(3),
            time: 7,
            surfaceOp: "append",
            data: {
              id: MessageId("msg-turn3"),
              role: "user",
              content: [{ type: "text", text: "unrelated turn 3" }],
              source: { kind: "user" },
            },
          },
        },
      ],
      projections: { asOfSeq: 3, values: { [WEB_ACTIVE_TURN_PROJECTION]: "turn-3" } },
    });

    await vi.waitFor(() => {
      expect(session.getSnapshot().pendingSubmissions).toEqual([]);
    });
    expect(retiredB).toEqual([{ reason: "failed" }]);
  } finally {
    await session.dispose();
    globalThis.requestAnimationFrame = originalRaf;
  }
});

it("retires unadmitted steering echoes on live turn/end when WEB_ACTIVE_TURN_PROJECTION is absent", async () => {
  const { session, push } = createLiveFollowFixture({
    cursor: 0,
    records: [
      {
        type: "event",
        event: { type: "turn/start", seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      },
    ],
    projections: { asOfSeq: 0, values: {} },
  });

  try {
    await session.open();
    session.handleRunning(true);

    const retired: unknown[] = [];
    const submission = session.beginSubmission({
      mode: "steer",
      text: "steer without active turn projection",
      attachments: [],
      onRetire: (result) => retired.push(result),
    });
    await session.prompt(
      [{ type: "text", text: "steer without active turn projection" }],
      "steer",
      undefined,
      submission.requestId,
    );
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1);

    push({
      type: "event",
      event: {
        type: "turn/end",
        seq: SessionSeq(1),
        time: 2,
        data: { turn: 1, reason: { kind: "aborted" } },
      },
    });

    await vi.waitFor(() => {
      expect(session.getSnapshot().pendingSubmissions).toEqual([]);
    });
    expect(retired).toEqual([{ reason: "failed" }]);
  } finally {
    await session.dispose();
  }
});

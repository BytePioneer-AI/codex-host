import { afterEach, describe, expect, it, vi } from "vitest";
import {
  composeFullSubmissionPrompt,
  hasExternalComposerDraft,
  registerComposerExternalDraftProvider,
  runDetachedSinkFlight,
} from "../src/client/input/composer-submission-pipeline.ts";

let disposers: Array<() => void> = [];

afterEach(() => {
  for (const off of disposers) off();
  disposers = [];
});

describe("composer-submission-pipeline external draft provider", () => {
  it("appends external blocks and invokes onSent only when defaultSink succeeds", async () => {
    const onSent = vi.fn();
    let pending = true;
    const listeners = new Set<() => void>();

    disposers.push(
      registerComposerExternalDraftProvider({
        id: "test-artifacts",
        hasPending: (sessionId) => sessionId === "sess_1" && pending,
        prepareSubmission: (sessionId) =>
          sessionId === "sess_1" && pending
            ? {
                blockText: '<artifact-annotations>\n[{"id":"cmt_1"}]\n</artifact-annotations>',
                onSent: () => {
                  pending = false;
                  onSent();
                  for (const l of listeners) l();
                },
              }
            : null,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    );

    expect(hasExternalComposerDraft("sess_1")).toBe(true);
    expect(hasExternalComposerDraft("sess_other")).toBe(false);

    // 1. Failed send must NOT call onSent so drafts stay in the capsule for retry.
    const failedTexts: string[] = [];
    const onFailure = vi.fn();
    const ac1 = new AbortController();
    runDetachedSinkFlight({
      sessionId: "sess_1",
      attempt: { seq: 1, signal: ac1.signal, draftSnapshot: "", mode: "queue" },
      draft: "",
      mode: "queue",
      occurrences: [],
      attachmentIds: [],
      responseAnnotations: [],
      browserAnnotations: [],
      annotationInputs: [],
      hasAnnotationAnchor: false,
      inputTriggers: undefined,
      retainFlight: () => () => {},
      isDisposed: () => false,
      isDead: () => false,
      rememberSubmittedAnnotations: () => {},
      onRecordRequestId: () => {},
      defaultSink: async (text) => {
        failedTexts.push(text);
        return { kind: "error", text: "network error" };
      },
      onSuccess: vi.fn(),
      onFailure,
    });

    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    expect(failedTexts[0]).toContain("<artifact-annotations>");
    expect(onSent).not.toHaveBeenCalled();
    expect(hasExternalComposerDraft("sess_1")).toBe(true);

    // 2. Successful send invokes onSent and clears pending state.
    const onSuccess = vi.fn();
    const ac2 = new AbortController();
    runDetachedSinkFlight({
      sessionId: "sess_1",
      attempt: { seq: 2, signal: ac2.signal, draftSnapshot: "Please revise", mode: "queue" },
      draft: "Please revise",
      mode: "queue",
      occurrences: [],
      attachmentIds: [],
      responseAnnotations: [],
      browserAnnotations: [],
      annotationInputs: [],
      hasAnnotationAnchor: false,
      inputTriggers: undefined,
      retainFlight: () => () => {},
      isDisposed: () => false,
      isDead: () => false,
      rememberSubmittedAnnotations: () => {},
      onRecordRequestId: () => {},
      defaultSink: async () => ({ kind: "success" }),
      onSuccess,
      onFailure: vi.fn(),
    });

    await vi.waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(hasExternalComposerDraft("sess_1")).toBe(false);
  });

  it("composes empty-body prompt cleanly with external annotation block", () => {
    expect(
      composeFullSubmissionPrompt([], [], "", [
        "<artifact-annotations>\n[]\n</artifact-annotations>",
      ]),
    ).toBe("<artifact-annotations>\n[]\n</artifact-annotations>");
    expect(
      composeFullSubmissionPrompt([], [], "Check this", [
        "<artifact-annotations>\n[]\n</artifact-annotations>",
      ]),
    ).toBe("Check this\n\n<artifact-annotations>\n[]\n</artifact-annotations>");
  });

  it("prevents duplicate external blocks on rapid double-send and releases reservation on failure or throw", async () => {
    const reserved = new Set<string>();
    const sent: string[] = [];
    const draftId = "cmt_rapid_1";

    disposers.push(
      registerComposerExternalDraftProvider({
        id: "test-reserve",
        hasPending: (sessionId) =>
          sessionId === "sess_rapid" && !sent.includes(draftId) && !reserved.has(draftId),
        prepareSubmission: (sessionId) => {
          if (sessionId !== "sess_rapid" || sent.includes(draftId) || reserved.has(draftId)) {
            return null;
          }
          reserved.add(draftId);
          return {
            blockText: `<artifact-annotations>\n[{"id":"${draftId}"}]\n</artifact-annotations>`,
            onSent: () => {
              reserved.delete(draftId);
              sent.push(draftId);
            },
            onCancel: () => {
              reserved.delete(draftId);
            },
          };
        },
        subscribe: () => () => {},
      }),
    );

    let resolveFirst!: (outcome: { kind: "success" } | { kind: "error"; text: string }) => void;
    const sentTexts: string[] = [];
    const onFailure1 = vi.fn();
    const onSuccess2 = vi.fn();

    // Send #1 starts and reserves draftId synchronously before the sink resolves.
    runDetachedSinkFlight({
      sessionId: "sess_rapid",
      attempt: {
        seq: 1,
        signal: new AbortController().signal,
        draftSnapshot: "First",
        mode: "queue",
      },
      draft: "First",
      mode: "queue",
      occurrences: [],
      attachmentIds: [],
      responseAnnotations: [],
      browserAnnotations: [],
      annotationInputs: [],
      hasAnnotationAnchor: false,
      inputTriggers: undefined,
      retainFlight: () => () => {},
      isDisposed: () => false,
      isDead: () => false,
      rememberSubmittedAnnotations: () => {},
      onRecordRequestId: () => {},
      defaultSink: async (text) => {
        sentTexts.push(text);
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      },
      onSuccess: vi.fn(),
      onFailure: onFailure1,
    });

    // Send #2 fires immediately while Send #1 is still in flight — must NOT duplicate annotations.
    runDetachedSinkFlight({
      sessionId: "sess_rapid",
      attempt: {
        seq: 2,
        signal: new AbortController().signal,
        draftSnapshot: "Second",
        mode: "queue",
      },
      draft: "Second",
      mode: "queue",
      occurrences: [],
      attachmentIds: [],
      responseAnnotations: [],
      browserAnnotations: [],
      annotationInputs: [],
      hasAnnotationAnchor: false,
      inputTriggers: undefined,
      retainFlight: () => () => {},
      isDisposed: () => false,
      isDead: () => false,
      rememberSubmittedAnnotations: () => {},
      onRecordRequestId: () => {},
      defaultSink: async (text) => {
        sentTexts.push(text);
        return { kind: "success" };
      },
      onSuccess: onSuccess2,
      onFailure: vi.fn(),
    });

    await vi.waitFor(() => expect(onSuccess2).toHaveBeenCalledTimes(1));
    expect(sentTexts[0]).toContain(draftId);
    expect(sentTexts[1]).toBe("Second");
    expect(hasExternalComposerDraft("sess_rapid")).toBe(false);

    // Send #1 fails -> onCancel releases reservation so draft is available again.
    resolveFirst({ kind: "error", text: "timeout" });
    await vi.waitFor(() => expect(onFailure1).toHaveBeenCalledTimes(1));
    expect(hasExternalComposerDraft("sess_rapid")).toBe(true);

    // Synchronous throw in defaultSink also invokes onCancel to release reservation.
    expect(() =>
      runDetachedSinkFlight({
        sessionId: "sess_rapid",
        attempt: {
          seq: 3,
          signal: new AbortController().signal,
          draftSnapshot: "Throw",
          mode: "queue",
        },
        draft: "Throw",
        mode: "queue",
        occurrences: [],
        attachmentIds: [],
        responseAnnotations: [],
        browserAnnotations: [],
        annotationInputs: [],
        hasAnnotationAnchor: false,
        inputTriggers: undefined,
        retainFlight: () => () => {},
        isDisposed: () => false,
        isDead: () => false,
        rememberSubmittedAnnotations: () => {},
        onRecordRequestId: () => {},
        defaultSink: () => {
          throw new Error("sync sink boom");
        },
        onSuccess: vi.fn(),
        onFailure: vi.fn(),
      }),
    ).toThrow("sync sink boom");
    expect(hasExternalComposerDraft("sess_rapid")).toBe(true);
  });

  it("still invokes onSent or onCancel when user switches session (isDead === true) before response", async () => {
    const onSent = vi.fn();
    const onCancel = vi.fn();
    let mode: "sent" | "cancel" = "sent";

    disposers.push(
      registerComposerExternalDraftProvider({
        id: "test-dead-session",
        hasPending: () => true,
        prepareSubmission: () => ({
          blockText: "<artifact-annotations>\n[]\n</artifact-annotations>",
          onSent: () => {
            if (mode === "sent") onSent();
          },
          onCancel: () => {
            if (mode === "cancel") onCancel();
          },
        }),
        subscribe: () => () => {},
      }),
    );

    // 1. Succeeds after session switch (isDead -> true): onSent MUST run, local onSuccess skipped.
    let resolveSuccess!: (outcome: { kind: "success" }) => void;
    let dead = false;
    const onSuccess = vi.fn();
    runDetachedSinkFlight({
      sessionId: "sess_switch",
      attempt: { seq: 1, signal: new AbortController().signal, draftSnapshot: "Hi", mode: "queue" },
      draft: "Hi",
      mode: "queue",
      occurrences: [],
      attachmentIds: [],
      responseAnnotations: [],
      browserAnnotations: [],
      annotationInputs: [],
      hasAnnotationAnchor: false,
      inputTriggers: undefined,
      retainFlight: () => () => {},
      isDisposed: () => false,
      isDead: () => dead,
      rememberSubmittedAnnotations: () => {},
      onRecordRequestId: () => {},
      defaultSink: () =>
        new Promise((resolve) => {
          resolveSuccess = resolve;
        }),
      onSuccess,
      onFailure: vi.fn(),
    });

    dead = true;
    resolveSuccess({ kind: "success" });
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(onSuccess).not.toHaveBeenCalled();

    // 2. Rejects after session switch (isDead -> true): onCancel MUST run, local onFailure skipped.
    mode = "cancel";
    dead = false;
    let rejectFlight!: (error: Error) => void;
    const onFailure = vi.fn();
    runDetachedSinkFlight({
      sessionId: "sess_switch",
      attempt: { seq: 2, signal: new AbortController().signal, draftSnapshot: "Hi", mode: "queue" },
      draft: "Hi",
      mode: "queue",
      occurrences: [],
      attachmentIds: [],
      responseAnnotations: [],
      browserAnnotations: [],
      annotationInputs: [],
      hasAnnotationAnchor: false,
      inputTriggers: undefined,
      retainFlight: () => () => {},
      isDisposed: () => false,
      isDead: () => dead,
      rememberSubmittedAnnotations: () => {},
      onRecordRequestId: () => {},
      defaultSink: () =>
        new Promise((_resolve, reject) => {
          rejectFlight = reject;
        }),
      onSuccess: vi.fn(),
      onFailure,
    });

    dead = true;
    rejectFlight(new Error("disconnected"));
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(onFailure).not.toHaveBeenCalled();
  });
});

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
});

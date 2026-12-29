/**
 * Extracted composer submission pipeline and external draft provider hooks for `SessionInputShell`.
 * Keeps `facade.ts` concise while allowing feature plugins (e.g., Artifact draft annotations)
 * to attach blocks to outgoing prompts and mark them sent only on confirmed success.
 */
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { InputSubmitMode, MessageSubmission } from "../contract/composer-submission.ts";
import type { Occurrence } from "../contract/draft-editor.ts";
import type {
  DraftAttachmentId,
  DraftResponseAnnotation,
  DraftResponseAnnotationInput,
  InputTriggerController,
  SubmitAttempt,
  SubmitOutcome,
} from "../contract/input.ts";
import { composeSubmissionPromptText } from "./browser-annotations.ts";

export interface ComposerExternalDraftPayload {
  readonly blockText: string;
  readonly onSent: () => void;
  readonly onCancel?: (() => void) | undefined;
}

export interface ComposerExternalDraftProvider {
  readonly id: string;
  hasPending(sessionId: string): boolean;
  prepareSubmission(sessionId: string): ComposerExternalDraftPayload | null;
  subscribe(listener: () => void): () => void;
}

const externalProviders = new Map<string, ComposerExternalDraftProvider>();
const externalListeners = new Set<() => void>();
const providerUnsubscribes = new Map<string, () => void>();

function notifyExternalDraftListeners(): void {
  for (const listener of [...externalListeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

/** Register an external draft provider (such as Artifact annotations) for 1:1 session composers. */
export function registerComposerExternalDraftProvider(
  provider: ComposerExternalDraftProvider,
): () => void {
  providerUnsubscribes.get(provider.id)?.();
  externalProviders.set(provider.id, provider);
  const off = provider.subscribe(notifyExternalDraftListeners);
  providerUnsubscribes.set(provider.id, off);
  notifyExternalDraftListeners();
  return () => {
    if (externalProviders.get(provider.id) !== provider) return;
    externalProviders.delete(provider.id);
    providerUnsubscribes.get(provider.id)?.();
    providerUnsubscribes.delete(provider.id);
    notifyExternalDraftListeners();
  };
}

export function subscribeExternalComposerDrafts(listener: () => void): () => void {
  externalListeners.add(listener);
  return () => {
    externalListeners.delete(listener);
  };
}

export function hasExternalComposerDraft(sessionId: string | undefined): boolean {
  if (sessionId === undefined || sessionId.length === 0) return false;
  for (const provider of externalProviders.values()) {
    try {
      if (provider.hasPending(sessionId)) return true;
    } catch {
      // Ignore provider read errors.
    }
  }
  return false;
}

export function prepareExternalComposerSubmissions(
  sessionId: string | undefined,
): readonly ComposerExternalDraftPayload[] {
  if (sessionId === undefined || sessionId.length === 0) return [];
  const payloads: ComposerExternalDraftPayload[] = [];
  for (const provider of externalProviders.values()) {
    try {
      const prepared = provider.prepareSubmission(sessionId);
      if (prepared !== null && prepared.blockText.trim().length > 0) {
        payloads.push(prepared);
      }
    } catch {
      // Ignore provider preparation errors.
    }
  }
  return payloads;
}

/** Combine core composer prompt text with any external annotation blocks. */
export function composeFullSubmissionPrompt(
  responseAnnotations: readonly DraftResponseAnnotation[],
  browserAnnotations: readonly BrowserElementAnnotation[],
  trimmedDraft: string,
  externalBlocks: readonly string[],
): string {
  const base = composeSubmissionPromptText(responseAnnotations, browserAnnotations, trimmedDraft);
  const nonEmptyBlocks = externalBlocks.map((b) => b.trim()).filter((b) => b.length > 0);
  if (nonEmptyBlocks.length === 0) return base;
  const externalJoined = nonEmptyBlocks.join("\n\n");
  return base.length > 0 ? `${base}\n\n${externalJoined}` : externalJoined;
}

/** Expand inline chip occurrences to their model text form. */
export async function serializeReferenceOccurrences(
  draft: string,
  occurrences: readonly Occurrence[],
  inputTriggers: InputTriggerController | undefined,
  signal: AbortSignal,
): Promise<string> {
  if (occurrences.length === 0) return draft;
  const parts = await Promise.all(
    occurrences.map(async (occ) => {
      if (inputTriggers === undefined) {
        throw new Error(`no serializer for reference source "${occ.source}"`);
      }
      return {
        offset: occ.offset,
        length: occ.length,
        text: await inputTriggers.serializeReference(occ.source, occ.ref, signal),
      };
    }),
  );
  let out = "";
  let cursor = 0;
  for (const part of parts) {
    out += draft.slice(cursor, part.offset) + part.text;
    cursor = part.offset + part.length;
  }
  out += draft.slice(cursor);
  return out;
}

export interface DetachedSinkFlightParams {
  readonly sessionId?: string | undefined;
  readonly attempt: SubmitAttempt;
  readonly draft: string;
  readonly mode: InputSubmitMode;
  readonly occurrences: readonly Occurrence[];
  readonly attachmentIds: readonly DraftAttachmentId[];
  readonly responseAnnotations: readonly DraftResponseAnnotation[];
  readonly browserAnnotations: readonly BrowserElementAnnotation[];
  readonly annotationInputs: readonly DraftResponseAnnotationInput[];
  readonly hasAnnotationAnchor: boolean;
  readonly inputTriggers: InputTriggerController | undefined;
  readonly retainFlight: () => () => void;
  readonly isDisposed: () => boolean;
  readonly isDead: (attempt: SubmitAttempt) => boolean;
  readonly rememberSubmittedAnnotations: (
    requestId: string,
    annotations: readonly DraftResponseAnnotation[],
  ) => void;
  readonly onRecordRequestId: (requestId: string) => void;
  readonly onSubmissionRegistered?:
    | ((
        requestId: string,
        snapshot: {
          readonly draft: string;
          readonly occurrences: readonly Occurrence[];
          readonly responseAnnotations: readonly DraftResponseAnnotationInput[];
          readonly browserAnnotations: readonly BrowserElementAnnotation[];
          readonly attachmentIds: readonly DraftAttachmentId[];
          readonly externalBlocks?: readonly string[] | undefined;
        },
      ) => void)
    | undefined;
  readonly defaultSink: (
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
    onRequestId?: (requestId: string) => void,
  ) => Promise<SubmitOutcome>;
  readonly onSuccess: (attempt: SubmitAttempt, outcome: SubmitOutcome) => void;
  readonly onFailure: (attempt: SubmitAttempt, message?: string) => void;
}

/** Execute one detached default-sink send, committing external draft callbacks only on success. */
export function runDetachedSinkFlight(params: DetachedSinkFlightParams): void {
  const release = params.retainFlight();
  const externalPayloads = prepareExternalComposerSubmissions(params.sessionId);
  const externalBlocks = externalPayloads.map((p) => p.blockText);
  let externalSettled = false;

  const commitExternalPayloads = (): void => {
    if (externalSettled) return;
    externalSettled = true;
    for (const payload of externalPayloads) {
      try {
        payload.onSent();
      } catch {
        // Post-send acknowledgement errors must not revert a delivered message.
      }
    }
  };

  const cancelExternalPayloads = (): void => {
    if (externalSettled) return;
    externalSettled = true;
    for (const payload of externalPayloads) {
      try {
        payload.onCancel?.();
      } catch {
        // Isolate cancellation errors so cleanup always completes.
      }
    }
  };

  const onRequestId =
    params.hasAnnotationAnchor || params.onSubmissionRegistered !== undefined
      ? (requestId: string): void => {
          params.onRecordRequestId(requestId);
          if (params.hasAnnotationAnchor) {
            params.rememberSubmittedAnnotations(requestId, params.responseAnnotations);
          }
          params.onSubmissionRegistered?.(requestId, {
            draft: params.draft,
            occurrences: params.occurrences,
            responseAnnotations: params.annotationInputs,
            browserAnnotations: params.browserAnnotations,
            attachmentIds: params.attachmentIds,
            ...(externalBlocks.length > 0 ? { externalBlocks } : {}),
          });
        }
      : undefined;

  const dispatchSink = (serializedDraft: string): void => {
    let pending: Promise<SubmitOutcome>;
    try {
      const promptText = composeFullSubmissionPrompt(
        params.responseAnnotations,
        params.browserAnnotations,
        serializedDraft.trim(),
        externalBlocks,
      );
      pending = params.defaultSink(
        promptText,
        params.attachmentIds,
        params.mode,
        params.attempt.signal,
        onRequestId,
      );
    } catch (error) {
      cancelExternalPayloads();
      release();
      throw error;
    }
    pending
      .then(
        (outcome) => {
          if (outcome.kind === "success") {
            commitExternalPayloads();
            if (params.isDead(params.attempt)) return;
            params.onSuccess(params.attempt, outcome);
            return;
          }
          cancelExternalPayloads();
          if (params.isDead(params.attempt)) return;
          params.onFailure(params.attempt, outcome.text);
        },
        (error: unknown) => {
          cancelExternalPayloads();
          if (params.isDead(params.attempt)) return;
          params.onFailure(params.attempt, error instanceof Error ? error.message : String(error));
        },
      )
      .finally(release);
  };

  if (params.occurrences.length === 0) {
    dispatchSink(params.draft);
    return;
  }

  void serializeReferenceOccurrences(
    params.draft,
    params.occurrences,
    params.inputTriggers,
    params.attempt.signal,
  ).then(
    (serialized) => {
      if (params.isDisposed()) {
        cancelExternalPayloads();
        release();
        return;
      }
      dispatchSink(serialized);
    },
    (error: unknown) => {
      try {
        cancelExternalPayloads();
        if (params.isDead(params.attempt)) return;
        params.onFailure(params.attempt, error instanceof Error ? error.message : String(error));
      } finally {
        release();
      }
    },
  );
}

export interface AttachmentOnlyFlightParams {
  readonly attachmentIds: readonly DraftAttachmentId[];
  readonly mode: InputSubmitMode;
  readonly submission: MessageSubmission;
  readonly signal: AbortSignal;
  readonly retainFlight: () => () => void;
  readonly onSubmissionRegistered?: DetachedSinkFlightParams["onSubmissionRegistered"];
  readonly onSubmissionFailed?: ((requestId: string) => void) | undefined;
  readonly defaultSink: DetachedSinkFlightParams["defaultSink"];
  readonly shouldContinue: () => boolean;
  readonly onSuccess: () => void;
  readonly onRestore: (attachmentIds: readonly DraftAttachmentId[], errorText?: string) => void;
}

/** Execute an attachment-only send when the draft text and annotations are empty. */
export function runAttachmentOnlyFlight(params: AttachmentOnlyFlightParams): void {
  const requestIds: string[] = [];
  const release = params.retainFlight();
  const onRequestId =
    params.onSubmissionRegistered === undefined
      ? undefined
      : (requestId: string): void => {
          requestIds.push(requestId);
          params.onSubmissionRegistered?.(requestId, {
            draft: "",
            occurrences: [],
            responseAnnotations: [],
            browserAnnotations: [],
            attachmentIds: params.attachmentIds,
          });
        };
  let pending: Promise<SubmitOutcome>;
  try {
    pending = params.defaultSink("", params.attachmentIds, params.mode, params.signal, onRequestId);
  } catch (error) {
    release();
    throw error;
  }
  void pending
    .then(
      (outcome) => {
        if (!params.shouldContinue()) return;
        if (outcome.kind === "success") {
          params.onSuccess();
          return;
        }
        for (const requestId of requestIds) params.onSubmissionFailed?.(requestId);
        params.onRestore(params.attachmentIds, outcome.text);
      },
      (error: unknown) => {
        if (!params.shouldContinue()) return;
        for (const requestId of requestIds) params.onSubmissionFailed?.(requestId);
        params.onRestore(
          params.attachmentIds,
          error instanceof Error ? error.message : String(error),
        );
      },
    )
    .finally(release);
}

/** Pure helpers shared by SessionInputShell without bloating the facade file. */
import type { SessionEventLikeEntry } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { ResponseAnnotation } from "@codexhost/shared-contracts/annotations";
import type {
  DraftAttachmentId,
  DraftResponseAnnotation,
  DraftResponseAnnotationInput,
} from "../contract/input.ts";

/** Attachment replacement reservation and failure states transferred across draft binding. */
export interface AttachmentReplacementTransfer {
  readonly replacing?: readonly DraftAttachmentId[] | undefined;
  readonly failed?: Readonly<Record<string, string>> | undefined;
}

/** Apply transferred replacement reservations and failure blocks scoped to newly added ids. */
export function applyAttachmentReplacementState(
  ids: readonly DraftAttachmentId[],
  state: AttachmentReplacementTransfer | undefined,
  replacing: Set<DraftAttachmentId>,
  failed: Map<DraftAttachmentId, string>,
): void {
  if (state === undefined) return;
  const added = new Set(ids);
  for (const id of state.replacing ?? []) {
    if (added.has(id)) replacing.add(id);
  }
  for (const [id, reason] of Object.entries(state.failed ?? {})) {
    const attachmentId = id as DraftAttachmentId;
    if (added.has(attachmentId)) failed.set(attachmentId, reason);
  }
}

/** Drop replacement reservations and failure entries whose attachment ids are no longer live. */
export function pruneAttachmentReplacementState(
  keep: ReadonlySet<DraftAttachmentId>,
  replacing: Set<DraftAttachmentId>,
  failed: Map<DraftAttachmentId, string>,
): boolean {
  let changed = false;
  for (const id of [...replacing]) {
    if (!keep.has(id)) {
      replacing.delete(id);
      changed = true;
    }
  }
  for (const id of [...failed.keys()]) {
    if (!keep.has(id)) {
      failed.delete(id);
      changed = true;
    }
  }
  return changed;
}

/** Clone a response annotation input with trimmed quoted text and optional metadata preserved. */
export function copyAnnotationInput(
  annotation: DraftResponseAnnotationInput,
): DraftResponseAnnotationInput {
  return {
    text: annotation.text.trim(),
    ...(annotation.annotation === undefined ? {} : { annotation: annotation.annotation }),
    ...(annotation.from === undefined ? {} : { from: annotation.from }),
    ...(annotation.sourceId === undefined ? {} : { sourceId: annotation.sourceId }),
    ...(annotation.seq === undefined ? {} : { seq: annotation.seq }),
    ...(annotation.anchor === undefined ? {} : { anchor: annotation.anchor }),
  };
}

/** One recallable prompt; a run of consecutive identical prompts folds into one, spanning `oldest`..`newest`. */
export interface LoadedPrompt {
  readonly text: string;
  readonly newest: SessionSeq;
  oldest: SessionSeq;
}

/**
 * The recallable human prompts of a loaded event window, newest first:
 * their joined text blocks, skipping prompts without text and folding
 * consecutive repeats.
 * @param entries - the loaded window, oldest first.
 * @returns prompts newest first.
 */
export function loadedPrompts(entries: readonly SessionEventLikeEntry[]): readonly LoadedPrompt[] {
  const prompts: LoadedPrompt[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry?.type !== "event" ||
      entry.event.type !== "user/message" ||
      entry.event.data.source.kind !== "user"
    )
      continue;
    const text = entry.event.data.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("");
    if (text.trim() === "") continue;
    const last = prompts.at(-1);
    if (last?.text === text) last.oldest = entry.event.seq;
    else prompts.push({ text, newest: entry.event.seq, oldest: entry.event.seq });
  }
  return prompts;
}

/** Update the optional comment on one attached response annotation in place. */
export function updateResponseAnnotationItem(
  list: readonly DraftResponseAnnotation[],
  id: DraftAttachmentId,
  annotation: string | undefined,
): {
  readonly next: readonly DraftResponseAnnotation[];
  readonly updated: DraftResponseAnnotation | undefined;
} {
  const trimmed = annotation?.trim() ?? "";
  let updated: DraftResponseAnnotation | undefined;
  const next = list.map((entry) => {
    if (entry.id !== id) return entry;
    const nextNote = trimmed === "" ? undefined : trimmed;
    if (entry.annotation === nextNote) return entry;
    updated = {
      id: entry.id,
      ...copyAnnotationInput({
        text: entry.text,
        ...(nextNote === undefined ? {} : { annotation: nextNote }),
        ...(entry.from === undefined ? {} : { from: entry.from }),
        ...(entry.sourceId === undefined ? {} : { sourceId: entry.sourceId }),
        ...(entry.seq === undefined ? {} : { seq: entry.seq }),
        ...(entry.anchor === undefined ? {} : { anchor: entry.anchor }),
      }),
    };
    return updated;
  });
  return { next: updated === undefined ? list : next, updated };
}

/** Re-attach remembered DOM anchors for a queued message submitted from this tab. */
export function takeSubmittedAnnotationAnchorsFromStore(
  store: Map<string, readonly DraftResponseAnnotationInput[]>,
  rpcId: string | undefined,
  annotations: readonly ResponseAnnotation[],
): readonly DraftResponseAnnotationInput[] {
  if (rpcId === undefined) return annotations;
  const saved = store.get(rpcId);
  store.delete(rpcId);
  if (saved === undefined || saved.length !== annotations.length) return annotations;
  for (let i = 0; i < annotations.length; i += 1) {
    if (saved[i]?.text !== annotations[i]?.text) return annotations;
  }
  return annotations.map((entry, index) => {
    const anchor = saved[index]?.anchor;
    return anchor === undefined ? entry : { ...entry, anchor };
  });
}

/** Remember submitted response annotations by requestId with bounded FIFO retention. */
export function rememberSubmittedAnnotationsInStore(
  store: Map<string, readonly DraftResponseAnnotationInput[]>,
  requestId: string,
  annotations: readonly DraftResponseAnnotation[],
  maxEntries: number,
): void {
  const entries: DraftResponseAnnotationInput[] = annotations.map((entry) =>
    copyAnnotationInput(entry),
  );
  store.delete(requestId);
  store.set(requestId, entries);
  while (store.size > maxEntries) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

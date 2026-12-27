/** Pure helpers shared by SessionInputShell without bloating the facade file. */
import type { SessionEventLikeEntry } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { DraftAttachmentId, DraftResponseAnnotationInput } from "../contract/input.ts";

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

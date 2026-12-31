import { createHash } from "node:crypto";

import type { HostTextInput } from "@codexhost/harness-adapter";
import type { InjectedTurnPrefix, StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  decodeThreadInjectItemsRequest,
  type ExternalThreadRpcError,
  type JsonObject,
  type JsonRpcRequest,
} from "@codexhost/protocol-core";
import type { HostTurnId } from "@codexhost/shared-contracts";

import { errorMessage } from "./desktop-rpc.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { ExternalThread, ExternalThreadRuntime } from "./external-thread-runtime.js";

export function isDeferredPendingRecord(
  record: Pick<StoredThreadRecordV1, "state" | "nativeSessionRef" | "pendingInjectedText">,
): boolean {
  return (
    record.state === "creating" &&
    !record.nativeSessionRef &&
    (record.pendingInjectedText?.length ?? 0) > 0
  );
}

type EmptySeatRecord = Pick<
  StoredThreadRecordV1,
  | "state"
  | "nativeSessionRef"
  | "subagent"
  | "archived"
  | "forkSource"
  | "importSourceRef"
  | "attachedToThreadId"
  | "turnMappings"
  | "failedTurns"
  | "inheritedTurnCount"
  | "injectedTurnPrefixes"
>;

function hasNoOwnedHistory(record: EmptySeatRecord): boolean {
  return (
    !record.subagent &&
    !record.archived &&
    !record.forkSource &&
    !record.importSourceRef &&
    !record.attachedToThreadId &&
    record.turnMappings.length === 0 &&
    (record.failedTurns?.length ?? 0) === 0 &&
    (record.inheritedTurnCount ?? 0) === 0 &&
    (record.injectedTurnPrefixes?.length ?? 0) === 0
  );
}

/**
 * Whether a stored External Thread has never executed a Turn and owns no imported/forked history,
 * so a vanished Native Session (e.g. a Harness that only persists Sessions on first Turn) can be
 * recreated on wake without losing any conversation state.
 */
export function isRecreateableEmptyRecord(record: EmptySeatRecord): boolean {
  return (
    record.state === "ready" && record.nativeSessionRef !== undefined && hasNoOwnedHistory(record)
  );
}

/**
 * Whether a zero-turn `creating` record without a committed Native Session identity (e.g. a group
 * seat opened on a deferred Harness) can be reopened via `open({ kind: "create" })`.
 */
export function isRecoverableCreatingRecord(record: StoredThreadRecordV1): boolean {
  return (
    isDeferredPendingRecord(record) ||
    (record.state === "creating" && !record.nativeSessionRef && hasNoOwnedHistory(record))
  );
}

/**
 * Holds `thread/inject_items` text, such as Desktop's Side Chat boundary, for the next Turn.
 * External Harnesses have no item-history API, so the text leads that Turn's native input.
 */
export async function holdInjectedItems(input: {
  request: JsonRpcRequest;
  record: StoredThreadRecordV1;
  repository: ExternalThreadRepository;
  runtime: ExternalThreadRuntime;
}): Promise<ExternalThreadRpcError | null> {
  if (input.record.subagent) {
    return {
      code: -32076,
      message: "External Subagent Thread does not support thread/inject_items",
    };
  }
  let texts: string[];
  try {
    texts = decodeThreadInjectItemsRequest(input.request)?.texts ?? [];
  } catch (error) {
    return { code: -32602, message: errorMessage(error) };
  }
  try {
    const record = await input.repository.appendPendingInjectedText(
      input.record.hostThreadId,
      texts,
    );
    const live = input.runtime.get(record.hostThreadId);
    if (live) live.record = record;
    return null;
  } catch (error) {
    return { code: -32081, message: `Injected items could not be saved: ${errorMessage(error)}` };
  }
}

export interface InjectedTurnText {
  text: string;
  /** Position after the last held text this Turn carries; released once the Harness accepts it. */
  through: number;
  prefix?: Omit<InjectedTurnPrefix, "hostTurnId">;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Desktop's request heading, which closes the attachment context that may open a Turn. */
const REQUEST_HEADING = /(?:^|\n)## My request:[ \t]*(?:\r?\n|$)/u;

/**
 * Split a Turn text that opens with Desktop's attachment context into that context, through its
 * request heading, and the request that follows. The heading only counts behind a context that
 * opens the text, the rule every attachment parser applies.
 */
function splitAttachmentContext(text: string): { context: string; request: string } | undefined {
  if (!/^\s*# Files mentioned by the user:/u.test(text)) return undefined;
  const heading = REQUEST_HEADING.exec(text);
  if (!heading) return undefined;
  const end = heading.index + heading[0].length;
  return { context: text.slice(0, end), request: text.slice(end) };
}

/**
 * Native Turn text that carries the held injected text ahead of the user's message, and how to
 * recognize that text on replay. It opens the Turn, unless the Turn opens with Desktop's
 * attachment context: Harnesses read attached images only from a context that opens the Turn, so
 * the injected text then follows the context's request heading. Nothing the user wrote moves.
 */
export function withInjectedText(
  held:
    Pick<StoredThreadRecordV1, "pendingInjectedText" | "releasedInjectedTexts"> | null | undefined,
  text: string,
  hideInput = false,
  extraPrefixes: readonly string[] = [],
): InjectedTurnText {
  const pending = held?.pendingInjectedText ?? [];
  const released = held?.releasedInjectedTexts ?? 0;
  const allPrefixes = extraPrefixes.length ? [...pending, ...extraPrefixes] : pending;
  const heldPrefix = allPrefixes.length ? `${allPrefixes.join("\n\n")}\n\n` : "";
  const attachmentContext = splitAttachmentContext(text);
  // A request heading at the very end has no newline for the held text to follow. Supply one so
  // the heading still closes the attachment context, and include it in the prefix so replay
  // removes both.
  const eofHeading =
    attachmentContext !== undefined &&
    attachmentContext.request.length === 0 &&
    !attachmentContext.context.endsWith("\n");
  const injectedPrefix = eofHeading && heldPrefix.length > 0 ? `\n${heldPrefix}` : heldPrefix;
  const delivered = attachmentContext
    ? attachmentContext.context + injectedPrefix + attachmentContext.request
    : injectedPrefix + text;
  const prefix = hideInput ? delivered : injectedPrefix;
  const offset = !hideInput && attachmentContext ? attachmentContext.context.length : 0;
  return {
    text: delivered,
    through: released + pending.length,
    ...(prefix && {
      prefix: {
        length: prefix.length,
        sha256: sha256(prefix),
        offset,
        ...(hideInput ? { hideInput: true as const } : {}),
      },
    }),
  };
}

/**
 * For public group wakes, deliver only the Thread's initial startup injections
 * (`<codexhost_role>` and/or verified `<handoff_context>` while still unreleased at index 0)
 * and keep any 1:1 `thread/inject_items` entries queued for the next private 1:1 Turn.
 */
export function withRoleOnlyInjectedText(
  held:
    | Pick<StoredThreadRecordV1, "pendingInjectedText" | "releasedInjectedTexts" | "roleSnapshot">
    | null
    | undefined,
  text: string,
  options?: { readonly handoffPreview?: string | undefined },
): InjectedTurnText {
  const pending = held?.pendingInjectedText;
  const released = held?.releasedInjectedTexts ?? 0;
  if (released !== 0 || !pending?.length) {
    return { text, through: released };
  }
  let count = 0;
  const roleEntry = pending[count];
  if (
    held?.roleSnapshot !== undefined &&
    roleEntry !== undefined &&
    roleEntry.startsWith(`<codexhost_role slug="${held.roleSnapshot.slug}" `) &&
    roleEntry.endsWith("</codexhost_role>")
  ) {
    count += 1;
  }
  const handoffEntry = pending[count];
  if (
    options?.handoffPreview !== undefined &&
    options.handoffPreview.length > 0 &&
    handoffEntry === options.handoffPreview
  ) {
    count += 1;
  }
  if (count > 0) {
    const prefix = `${pending.slice(0, count).join("\n\n")}\n\n`;
    return {
      text: `${prefix}${text}`,
      through: count,
      prefix: { length: prefix.length, sha256: sha256(prefix), offset: 0 },
    };
  }
  return { text, through: released };
}

/**
 * Prepend an ephemeral compacted Role envelope ahead of an already-built `InjectedTurnText`
 * without altering `through`, preserving replay stripping metadata and queued 1:1 injections.
 */
export function prependCompactedRoleInjectedText(
  injected: InjectedTurnText,
  envelope: string,
): InjectedTurnText {
  if (injected.text.trimStart().startsWith("<codexhost_role ")) return injected;
  // Never shift or drop a non-zero offset prefix (e.g. after Desktop attachment context).
  if (injected.prefix && injected.prefix.offset !== 0) return injected;
  const lead = `${envelope}\n\n`;
  const existingLength = injected.prefix?.offset === 0 ? injected.prefix.length : 0;
  const combinedPrefix = `${lead}${injected.text.slice(0, existingLength)}`;
  return {
    text: `${lead}${injected.text}`,
    through: injected.through,
    prefix: {
      length: combinedPrefix.length,
      sha256: sha256(combinedPrefix),
      offset: 0,
      ...(injected.prefix?.hideInput ? { hideInput: true as const } : {}),
    },
  };
}

/** Once the Harness accepted the Turn, release the held text it carried. */
export async function releaseInjectedText(input: {
  thread: ExternalThread;
  turnId: HostTurnId;
  injected: InjectedTurnText;
  repository: ExternalThreadRepository;
}): Promise<void> {
  if (!input.injected.prefix) return;
  input.thread.record = await input.repository.consumePendingInjectedText(
    input.thread.id,
    input.injected.through,
    { hostTurnId: input.turnId, ...input.injected.prefix },
  );
}

/**
 * A replayed Turn shows the user's own message: drop the injected text delivered with it, at the
 * offset recorded with the Turn. Older records try the input start and the attachment context's
 * request heading instead.
 */
export function withoutInjectedText(
  input: HostTextInput[],
  prefix: InjectedTurnPrefix | undefined,
  options?: { readonly requireParagraphBoundary?: boolean | undefined },
): HostTextInput[] {
  const first = input[0];
  if (!prefix || !first || first.text.length < prefix.length) return input;
  let start: number | undefined;
  if (prefix.offset !== undefined) {
    const offset = prefix.offset;
    if (
      offset < 0 ||
      offset > first.text.length - prefix.length ||
      sha256(first.text.slice(offset, offset + prefix.length)) !== prefix.sha256
    ) {
      return input;
    }
    start = offset;
  } else {
    const attachmentContext = splitAttachmentContext(first.text);
    const candidates = new Set([0]);
    if (attachmentContext) {
      // An EOF heading's separator newline belongs to the prefix, so it starts right before the
      // heading end that splitAttachmentContext reports for the delivered text.
      for (const offset of [
        attachmentContext.context.length,
        attachmentContext.context.length - 1,
      ]) {
        if (offset >= 0 && offset <= first.text.length - prefix.length) candidates.add(offset);
      }
    }
    start = [...candidates].find(
      (offset) => sha256(first.text.slice(offset, offset + prefix.length)) === prefix.sha256,
    );
    if (start === undefined) return input;
  }
  if (
    options?.requireParagraphBoundary &&
    !first.text.slice(start, start + prefix.length).endsWith("\n\n")
  ) {
    return input;
  }
  const remaining = first.text.slice(0, start) + first.text.slice(start + prefix.length);
  return remaining ? [{ ...first, text: remaining }, ...input.slice(1)] : input.slice(1);
}

/**
 * Strip the recorded injected prefix for `turnId`, falling back to any other recorded non-hidden
 * preamble prefix on the same Thread whose exact SHA-256 hash matches the Turn's text. This
 * handles steered first Turns whose native history splits into multiple Turns (moving `hostTurnId`
 * onto the trailing steer Turn while the injected prefix remains at the start of `turn-0`), while
 * keeping `hideInput` whole-message hiding strictly scoped to its owning `turnId`.
 */
export function withoutMatchingInjectedText(
  input: HostTextInput[],
  turnId: HostTurnId,
  prefixes: readonly InjectedTurnPrefix[] | undefined,
): HostTextInput[] {
  if (!prefixes?.length) return input;
  const exact = prefixes.find(({ hostTurnId }) => hostTurnId === turnId);
  if (exact) {
    const stripped = withoutInjectedText(input, exact);
    if (stripped !== input) return stripped;
  }
  for (const candidate of prefixes) {
    if (candidate === exact || candidate.hideInput) continue;
    // Non-hidden host preambles always terminate with "\n\n"; requiring that boundary and
    // non-empty remaining input keeps legacy hideInput records (without `hideInput: true`)
    // from truncating or dropping another Turn's message.
    const stripped = withoutInjectedText(input, candidate, { requireParagraphBoundary: true });
    if (stripped !== input && stripped.length > 0) return stripped;
  }
  return input;
}

/**
 * Distinguish an explicit `inheritedTurnCount` (including explicit `0`) from a missing or
 * invalid boundary so read-only Side Chat viewers never leak inherited parent history.
 */
export function hasKnownSideChatBoundary(
  record: Pick<StoredThreadRecordV1, "attachedToThreadId" | "inheritedTurnCount">,
): boolean {
  if (!record.attachedToThreadId) return true;
  return (
    typeof record.inheritedTurnCount === "number" &&
    Number.isInteger(record.inheritedTurnCount) &&
    record.inheritedTurnCount >= 0
  );
}

/**
 * Like native Codex, an attached Side Chat lists only its own Turns; the history it inherited
 * from its source stays in the Native Session as context.
 */
export function ownTurns(record: StoredThreadRecordV1, turns: JsonObject[]): JsonObject[] {
  const count = record.attachedToThreadId ? (record.inheritedTurnCount ?? 0) : 0;
  if (count === 0) return turns;
  const inherited = new Set<string>(
    record.turnMappings.slice(0, count).map(({ hostTurnId }) => hostTurnId),
  );
  return turns.filter((turn) => !inherited.has(String(turn.id)));
}

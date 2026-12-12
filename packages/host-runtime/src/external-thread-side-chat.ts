import { createHash } from "node:crypto";

import type { HostTextInput } from "@codexhost/harness-adapter";
import type { InjectedTurnPrefix, StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  decodeThreadInjectItemsRequest,
  type ExternalThreadRpcError,
  type JsonObject,
  type JsonRpcRequest,
} from "@codexhost/protocol-core";
import {
  isPeerGroupWakeId,
  PEER_INPUT_ORIGIN_PARAM,
  type HostTurnId,
} from "@codexhost/shared-contracts";

import { errorMessage } from "./desktop-rpc.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { ExternalThread, ExternalThreadRuntime } from "./external-thread-runtime.js";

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
  /** An authorized handback can sit behind private text that must stay queued. */
  groupHandback?: number;
  prefix?: Omit<InjectedTurnPrefix, "hostTurnId">;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function holdsPrivateInjections(params: JsonObject): boolean {
  return (
    params[PEER_INPUT_ORIGIN_PARAM] !== undefined || isPeerGroupWakeId(params.clientUserMessageId)
  );
}

/** Only a coordinator-local seat binding can authorize a pending handback for a group wake. */
export async function groupInjectedText(
  repository: ExternalThreadRepository,
  stored: StoredThreadRecordV1 | null,
  text: string,
  options: { handbackInjection?: number | undefined; hideInput?: boolean } = {},
): Promise<InjectedTurnText> {
  const handoffPreview =
    stored?.pendingInjectedText?.length && (stored.releasedInjectedTexts ?? 0) === 0
      ? (await repository.getThreadHandoff(stored.hostThreadId))?.preview
      : undefined;
  const returnPreview =
    options.handbackInjection !== undefined &&
    options.handbackInjection === stored?.pendingGroupHandback
      ? (await repository.getThreadHandoffReturn(stored.hostThreadId))?.preview
      : undefined;
  return withRoleOnlyInjectedText(stored, text, {
    handoffPreview,
    returnPreview,
    hideInput: options.hideInput,
  });
}

function injectedTurnText(
  text: string,
  entries: readonly string[],
  through: number,
  hideInput: boolean,
): InjectedTurnText {
  const prefix = entries.length ? `${entries.join("\n\n")}\n\n` : "";
  const delivered = prefix + text;
  const hidden = hideInput ? delivered : prefix;
  return {
    text: delivered,
    through,
    ...(hidden && { prefix: { length: hidden.length, sha256: sha256(hidden) } }),
  };
}

/** Native Turn text that leads with held injected text, and how to recognize it on replay. */
export function withInjectedText(
  held:
    Pick<StoredThreadRecordV1, "pendingInjectedText" | "releasedInjectedTexts"> | null | undefined,
  text: string,
  hideInput = false,
): InjectedTurnText {
  const pending = held?.pendingInjectedText ?? [];
  const released = held?.releasedInjectedTexts ?? 0;
  return injectedTurnText(text, pending, released + pending.length, hideInput);
}

/**
 * Public group wakes may carry verified startup context and a handback addressed to this
 * member binding. Private injections stay in their original order for the next 1:1 Turn.
 */
export function withRoleOnlyInjectedText(
  held:
    | Pick<
        StoredThreadRecordV1,
        "pendingInjectedText" | "releasedInjectedTexts" | "roleSnapshot" | "pendingGroupHandback"
      >
    | null
    | undefined,
  text: string,
  options?: {
    readonly handoffPreview?: string | undefined;
    readonly returnPreview?: string | undefined;
    readonly hideInput?: boolean | undefined;
  },
): InjectedTurnText {
  const pending = held?.pendingInjectedText;
  const released = held?.releasedInjectedTexts ?? 0;
  if (!pending?.length) {
    return injectedTurnText(text, [], released, options?.hideInput === true);
  }
  let count = 0;
  const roleEntry = pending[count];
  if (
    released === 0 &&
    held?.roleSnapshot !== undefined &&
    roleEntry !== undefined &&
    roleEntry.startsWith(`<codexhost_role slug="${held.roleSnapshot.slug}" `) &&
    roleEntry.endsWith("</codexhost_role>")
  ) {
    count += 1;
  }
  const handoffEntry = pending[count];
  if (
    released === 0 &&
    options?.handoffPreview !== undefined &&
    options.handoffPreview.length > 0 &&
    handoffEntry === options.handoffPreview
  ) {
    count += 1;
  }
  const entries = pending.slice(0, count);
  const position = held?.pendingGroupHandback;
  const offset = position !== undefined ? position - released - 1 : -1;
  const returnContext = options?.returnPreview;
  const includeReturn = !!returnContext && offset >= count && pending[offset] === returnContext;
  if (includeReturn) entries.push(returnContext);
  return {
    ...injectedTurnText(text, entries, released + count, options?.hideInput === true),
    ...(includeReturn && position !== undefined ? { groupHandback: position } : {}),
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
    input.injected.groupHandback,
  );
}

/** A replayed Turn shows the user's own message: drop the delivered prefix it starts with. */
export function withoutInjectedText(
  input: HostTextInput[],
  prefix: InjectedTurnPrefix | undefined,
): HostTextInput[] {
  const first = input[0];
  if (!prefix || !first || first.text.length < prefix.length) return input;
  if (sha256(first.text.slice(0, prefix.length)) !== prefix.sha256) return input;
  const remaining = first.text.slice(prefix.length);
  return remaining ? [{ ...first, text: remaining }, ...input.slice(1)] : input.slice(1);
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

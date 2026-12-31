import {
  GROUP_CONTEXT_MAX_BYTES,
  type GroupMessage,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import type { RemoteGroupMemberBridge } from "./group-remote-members.js";

/** Keeps the JSON-encoded text well below the loopback bridge's 2 MiB request limit. */
export const GROUP_UNREAD_FILE_MAX_BYTES = 512 * 1024;
const GROUP_UNREAD_FILE_TIMEOUT_MS = 20_000;
const RESERVED_PATH_BYTES = 512;

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Full text of the unread messages a remote member's wake leaves out or shortens. */
export interface GroupUnreadFile {
  readonly name: string;
  readonly text: string;
  /** The same wake naming the stored file, or undefined when that note cannot be written safely. */
  contextWithPath(path: string): string | undefined;
}

/** Unread messages in seq order; both lists are already limited to what the member was due. */
export interface GroupUnreadGap {
  readonly omitted: readonly GroupMessage[];
  readonly shortened: readonly GroupMessage[];
}

const omittedRange = (first: number, last: number, count: number) =>
  `Earlier messages (seq ${first}..${last}, ${count} unread) omitted from this wake`;

function gapSubject(range: string, shortenedSeqs: readonly number[]): string {
  return [
    ...(range ? [`${range}.`] : []),
    ...(shortenedSeqs.length ? [`Messages shortened below: seq ${shortenedSeqs.join(", ")}.`] : []),
  ].join(" ");
}

function undeliveredNote(range: string, shortenedSeqs: readonly number[]): string {
  return `<![CDATA[${gapSubject(range, shortenedSeqs)} Their full text could not be delivered to this machine. Ask for what you need before acting on incomplete context.]]>\n`;
}

function fileNote(
  range: string,
  shortenedSeqs: readonly number[],
  path: string,
  cutBeforeSeq: number | undefined,
): string {
  const cut =
    cutBeforeSeq === undefined
      ? ""
      : ` The file reached its ${GROUP_UNREAD_FILE_MAX_BYTES / 1024} KiB limit: it starts at seq ${cutBeforeSeq}, and text marked [truncated] is incomplete.`;
  return `<![CDATA[${gapSubject(range, shortenedSeqs)} Their full text is in this file on this machine: ${path}\nRead it before acting.${cut}]]>\n`;
}

const MAX_SEQ = Number.MAX_SAFE_INTEGER;
const WORST_RANGE = omittedRange(MAX_SEQ, MAX_SEQ, MAX_SEQ);
// About four shortened messages (4 KiB each) fit in one 16 KiB wake.
const WORST_SHORTENED = Array<number>(4).fill(MAX_SEQ);
export const UNDELIVERED_NOTE_MAX_BYTES = bytes(undeliveredNote(WORST_RANGE, WORST_SHORTENED));
export const UNREAD_FILE_NOTE_MAX_BYTES = bytes(
  fileNote(WORST_RANGE, WORST_SHORTENED, "x".repeat(RESERVED_PATH_BYTES), MAX_SEQ),
);

function rangeOf({ omitted }: GroupUnreadGap): string {
  return omitted.length
    ? omittedRange(omitted[0]!.seq, omitted[omitted.length - 1]!.seq, omitted.length)
    : "";
}

const shortenedSeqsOf = ({ shortened }: GroupUnreadGap) => shortened.map((message) => message.seq);

/** The note for a wake whose file did not reach the member. */
export function undeliveredUnreadNote(gap: GroupUnreadGap): string {
  if (!gap.omitted.length && !gap.shortened.length) return "";
  return undeliveredNote(rangeOf(gap), shortenedSeqsOf(gap));
}

/**
 * `serialize` returns the escaped message, shortened to `maxBytes` when needed. The newest messages
 * win when the file reaches its limit.
 */
export function buildGroupUnreadFile(
  gap: GroupUnreadGap,
  serialize: (
    message: GroupMessage,
    maxBytes: number,
  ) => { readonly serialized: string; readonly truncated: boolean } | null,
  compose: (note: string) => string,
): GroupUnreadFile | undefined {
  const messages = [...gap.omitted, ...gap.shortened];
  if (!messages.length) return undefined;
  const open = "<messages>\n";
  const close = "</messages>\n";
  let remaining = GROUP_UNREAD_FILE_MAX_BYTES - bytes(open) - bytes(close);
  const kept: string[] = [];
  let cutBeforeSeq: number | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const fitted = serialize(messages[index]!, remaining);
    if (fitted && (!fitted.truncated || !kept.length)) {
      kept.push(fitted.serialized);
      remaining -= bytes(fitted.serialized);
      if (!fitted.truncated) continue;
      cutBeforeSeq = messages[index]!.seq;
    } else {
      cutBeforeSeq = messages[index + 1]!.seq;
    }
    break;
  }
  const first = messages[0]!.seq;
  const last = messages[messages.length - 1]!.seq;
  const shortenedSeqs = shortenedSeqsOf(gap);
  return {
    name: `group-unread-seq-${first}-${last}.txt`,
    text: `${open}${kept.reverse().join("")}${close}`,
    contextWithPath(path) {
      // The path comes from the peer. It must not be able to close the note.
      if (!path || /[\p{Cc}<>]/u.test(path)) return undefined;
      const context = compose(fileNote(rangeOf(gap), shortenedSeqs, path, cutBeforeSeq));
      return bytes(context) <= GROUP_CONTEXT_MAX_BYTES ? context : undefined;
    },
  };
}

/**
 * Store the unread file on the member's machine and return the wake that names it. Every failure
 * keeps the original wake, whose note already says the text was not delivered. The peer stores by
 * content hash, so a retried wake reuses the same file.
 */
export async function deliverGroupUnreadFile(
  bridge: RemoteGroupMemberBridge,
  input: {
    readonly hostId: RemotePeerHostId;
    readonly roomId: string;
    readonly context: string;
    readonly unreadFile?: GroupUnreadFile | undefined;
  },
  diagnose: (error: unknown) => void,
): Promise<string> {
  const { hostId, roomId, context, unreadFile } = input;
  if (!unreadFile) return context;
  try {
    const stored = await bridge.call(
      {
        hostId,
        operation: "storeUnreadFile",
        input: { roomId, name: unreadFile.name, text: unreadFile.text },
      },
      { timeoutMs: GROUP_UNREAD_FILE_TIMEOUT_MS },
    );
    const path = (stored as { path?: unknown } | null | undefined)?.path;
    const delivered = typeof path === "string" ? unreadFile.contextWithPath(path) : undefined;
    if (delivered === undefined) throw new Error("Remote peer returned an unusable file path");
    return delivered;
  } catch (error) {
    diagnose(error);
    return context;
  }
}

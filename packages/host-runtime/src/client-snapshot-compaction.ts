/**
 * Optional bandwidth reductions for client channel snapshots. The snapshot stays
 * absolute: a placeholder only stands for a completed Turn whose served form is
 * byte-identical to the copy the client says it holds.
 */
import { createHash } from "node:crypto";
import {
  clientThreadSnapshotSchema,
  measureTruncatedDiffStats,
  type ClientItemTruncation,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
} from "@codexhost/shared-contracts";
import { copyAsJson, matchesJsonCopy } from "./client-snapshot-copy.js";

/** A tool output string longer than this many characters is shortened when the client opts in. */
export const SNAPSHOT_TOOL_OUTPUT_LIMIT = 64 * 1024;
/** Characters kept from the head of a shortened string. */
export const SNAPSHOT_TOOL_OUTPUT_PREVIEW = 8 * 1024;

type Turn = ClientThreadSnapshot["turnsPage"]["data"][number];
type Item = Turn["items"][number];
type Path = Array<string | number>;

/** Tool Item fields that carry output. Messages and Reasoning are never shortened. */
const OUTPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  commandExecution: ["aggregatedOutput"],
  fileChange: ["changes"],
  mcpToolCall: ["result", "error"],
  dynamicToolCall: ["contentItems"],
};

/** Only these Turns are served identically by `thread/items/list`, so only they
 * may be shortened or replaced by a placeholder. The live Turn is always full. */
function settled(turn: Turn, activeTurnId: string | null | undefined): boolean {
  return turn.status !== "inProgress" && turn.id !== activeTurnId;
}

function shorten(text: string): string {
  let end = SNAPSHOT_TOOL_OUTPUT_PREVIEW;
  // Never split a UTF-16 surrogate pair.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function truncateValue(
  value: unknown,
  path: Path,
  fields: ClientItemTruncation["fields"],
  itemType: string,
  parentRecord?: Record<string, unknown>,
): unknown {
  if (typeof value === "string") {
    if (value.length <= SNAPSHOT_TOOL_OUTPUT_LIMIT) return value;
    const isFileChangeDiff =
      itemType === "fileChange" &&
      path.length === 3 &&
      path[0] === "changes" &&
      typeof path[1] === "number" &&
      (path[2] === "diff" || path[2] === "unifiedDiff");
    fields.push({
      path,
      originalLength: value.length,
      ...(isFileChangeDiff
        ? { diffStats: measureTruncatedDiffStats(value, parentRecord?.kind) }
        : {}),
    });
    return shorten(value);
  }
  if (Array.isArray(value))
    return value.map((entry, index) => truncateValue(entry, [...path, index], fields, itemType));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [
        key,
        truncateValue(entry, [...path, key], fields, itemType, record),
      ]),
    );
  }
  return value;
}

function truncateItem(item: Item): Item {
  const keys = OUTPUT_FIELDS[item.type];
  if (!keys || item.status === "inProgress") return item;
  const fields: ClientItemTruncation["fields"] = [];
  const next: Item = { ...item };
  for (const key of keys)
    if (key in next) next[key] = truncateValue(next[key], [key], fields, item.type);
  return fields.length ? { ...next, codexhostTruncated: { fields } } : item;
}

/** Bound to the epoch, so a fingerprint from a previous Host never matches. */
function fingerprint(epoch: string, turn: Turn): string {
  return createHash("sha256")
    .update(epoch)
    .update("\0")
    .update(JSON.stringify(turn))
    .digest("base64url")
    .slice(0, 32);
}

type Projection = { turn: Turn; hash?: { epoch: string; value: string } };

function serve(projection: Projection, epoch: string, known?: Map<string, string>): Turn {
  const { turn } = projection;
  if (!known) return turn;
  if (projection.hash?.epoch !== epoch)
    projection.hash = { epoch, value: fingerprint(epoch, turn) };
  const { value } = projection.hash;
  return known.get(turn.id) === value
    ? { id: turn.id, status: turn.status, items: [], fingerprint: value, unchanged: true }
    : { ...turn, fingerprint: value };
}

function truncated(turn: Turn): Projection {
  return { turn: { ...turn, items: turn.items.map(truncateItem) } };
}

type CachedTurn = {
  source: unknown;
  clientId: string | undefined;
  full: Projection;
  preview?: Projection;
};

/** One page per loaded Thread. Neither runtime objects nor returned responses are cache storage. */
export class ExternalSnapshotPage {
  private turns = new Map<string, CachedTurn>();

  capture(
    data: readonly Record<string, unknown>[],
    snapshot: ClientThreadSnapshot,
    options: ClientSnapshotOptions,
    receipt: (turnId: string) => string | undefined,
  ): Turn[] {
    const next = new Map<string, CachedTurn>();
    const known =
      options.knownTurns && new Map(options.knownTurns.map((t) => [t.id, t.fingerprint]));
    const turns = data.map((raw) => {
      const id = typeof raw.id === "string" ? raw.id : "";
      const clientId = receipt(id);
      let entry = this.turns.get(id);
      if (!entry || entry.clientId !== clientId || !matchesJsonCopy(raw, entry.source)) {
        const source = copyAsJson(raw);
        const turn = clientThreadSnapshotSchema.shape.turnsPage.shape.data.element.parse(source);
        const user = turn.items.find((item) => item.type === "userMessage");
        if (clientId && user && typeof user.clientId !== "string") user.clientId = clientId;
        entry = { source, clientId, full: { turn } };
      }
      const { turn } = entry.full;
      if (!settled(turn, snapshot.activeTurnId) || (!known && !options.truncateToolOutput))
        return turn;
      next.set(id, entry);
      const projection = options.truncateToolOutput
        ? (entry.preview ??= truncated(turn))
        : entry.full;
      const served = serve(projection, snapshot.cursor.epoch, known);
      // Only placeholders are entirely fresh; full replies can contain shared nested Items.
      return served.items === projection.turn.items ? (copyAsJson(served) as Turn) : served;
    });
    this.turns = next;
    return turns;
  }
}

/**
 * Apply the request's opt-in options to an already captured snapshot. Without
 * options the snapshot is returned unchanged.
 */
export function compactClientSnapshot(
  snapshot: ClientThreadSnapshot,
  options: ClientSnapshotOptions,
): ClientThreadSnapshot {
  const { knownTurns, truncateToolOutput } = options;
  if (!knownTurns && !truncateToolOutput) return snapshot;
  const known = knownTurns && new Map(knownTurns.map((turn) => [turn.id, turn.fingerprint]));
  const data = snapshot.turnsPage.data.map((turn): Turn => {
    if (!settled(turn, snapshot.activeTurnId)) return turn;
    return serve(truncateToolOutput ? truncated(turn) : { turn }, snapshot.cursor.epoch, known);
  });
  return { ...snapshot, turnsPage: { ...snapshot.turnsPage, data } };
}

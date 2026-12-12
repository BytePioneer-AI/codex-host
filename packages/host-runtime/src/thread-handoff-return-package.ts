import { createHash } from "node:crypto";
import type { JsonObject } from "@codexhost/protocol-core";
import { handoffChainRevision } from "@codexhost/mapping-store";
import {
  hostTurnIdSchema,
  threadHandoffReturnMetadataSchema,
  type HarnessId,
  type HostThreadId,
  type ThreadHandoffChainLink,
  type ThreadHandoffReturnParams,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import {
  cutStartUtf8,
  extractTurn,
  fitTurnToBudget,
  formatWatchSnapshot,
  MAX_HANDOFF_BYTES,
  utf8ByteLength,
  type BuildThreadHandoffInput,
} from "./thread-handoff.js";

export interface ReturnHistory {
  threadId: HostThreadId;
  harnessId: HarnessId;
  model?: string;
  cwd: string;
  turns: JsonObject[];
  busy: boolean;
  archived: boolean;
  readOnly?: boolean;
}

export interface HandoffChild {
  threadId: string;
  title?: string;
  harnessId: string;
  status: "running" | "waiting";
}

/** Stable sort preserves creation order for simultaneous links. */
export function returnDeparture(
  params: ThreadHandoffReturnParams,
  links: readonly ThreadHandoffChainLink[],
) {
  const { sourceThreadId, targetThreadId } = params;
  if (sourceThreadId === targetThreadId)
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Source and target must be different Threads.",
    );
  const edges = [...links].sort((a, b) => a.createdAtMs - b.createdAtMs);
  if (
    !edges.some(
      (edge) => edge.targetThreadId === sourceThreadId || edge.sourceThreadId === sourceThreadId,
    )
  ) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Both Threads must belong to the same handoff chain.",
    );
  }
  if (edges.at(-1)?.targetThreadId === targetThreadId) {
    throw new DelegationControlError("CONFLICT", "The target Thread is already the chain head.");
  }
  if (edges.at(-1)?.targetThreadId !== sourceThreadId)
    throw new DelegationControlError(
      "CONFLICT",
      "The source Thread is no longer the chain head. Reopen the preview.",
    );
  const lastReceipt = edges.findLastIndex((edge) => edge.targetThreadId === targetThreadId);
  const afterReceipt = edges.slice(lastReceipt + 1);
  const departure =
    afterReceipt.findLast((edge) => edge.sourceThreadId === targetThreadId) ??
    (lastReceipt >= 0 ? afterReceipt[0] : undefined);
  if (!departure) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Both Threads must belong to the same handoff chain, and the target must have handed off its work.",
    );
  }
  return { edges, departure };
}

const terminal = (turn: JsonObject) =>
  ["completed", "interrupted", "failed"].includes(String(turn.status));

export function handbackThreadBusy(history: ReturnHistory): boolean {
  const last = history.turns.at(-1);
  return history.busy || (last !== undefined && !terminal(last));
}

function progressTime(turn: JsonObject, cutoffMs?: number): number | undefined {
  // External mappings and native item timings retain milliseconds. Older native Turns expose seconds.
  if (typeof turn.completedAtMs === "number") return turn.completedAtMs;
  let itemTime = 0;
  for (const item of Array.isArray(turn.items) ? turn.items : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    for (const t of [item.completedAtMs, item.startedAtMs])
      if (typeof t === "number") itemTime = Math.max(itemTime, t);
  }
  const seconds = typeof turn.completedAt === "number" ? turn.completedAt : turn.startedAt;
  if (cutoffMs !== undefined && seconds === Math.floor(cutoffMs / 1000) && itemTime <= cutoffMs)
    throw new DelegationControlError(
      "UNSUPPORTED",
      "The Turn has only a second-resolution timestamp at the handoff boundary. Open its history and retry once the completion time is available.",
    );
  return Math.max(itemTime, typeof seconds === "number" ? seconds * 1000 : 0) || undefined;
}

/** Hash the same authored progress the packer reads, including Turns omitted by its byte budget. */
export function handbackProgressRevision(
  links: readonly ThreadHandoffChainLink[],
  histories: ReturnHistory[],
) {
  const hash = createHash("sha256").update(handoffChainRevision(links));
  for (const history of histories) {
    hash.update(JSON.stringify([history.threadId, history.harnessId, history.model, history.cwd]));
    for (const [i, turn] of history.turns.entries()) {
      hash.update(
        JSON.stringify([
          turn.id,
          turn.status,
          progressTime(turn),
          turn.startedAtMs ?? null,
          turn.startedAt ?? null,
          extractTurn(turn, i + 1, history.cwd),
        ]),
      );
    }
  }
  return hash.digest("hex");
}

function bound(text: string, bytes: number) {
  const clipped = cutStartUtf8(text, bytes - 3);
  return clipped.truncated ? clipped.text + "…" : text;
}

function stripReceivedContext(text: string) {
  if (text.startsWith("<handoff_context>")) {
    const end = text.lastIndexOf("</handoff_context>");
    if (end !== -1) return text.slice(end + "</handoff_context>".length).trimStart();
  }
  return text;
}

export function buildHandoffReturn(input: {
  params: ThreadHandoffReturnParams;
  links: readonly ThreadHandoffChainLink[];
  histories: ReturnHistory[];
  workspace: string;
  children: HandoffChild[];
  watchSnapshot?: BuildThreadHandoffInput["watchSnapshot"];
  acceptedPackets?: readonly {
    includedProgress?: string[] | undefined;
    createdAtMs: number;
    preview: string;
  }[];
  /** Native forward metadata records the exact source length when it handed off. */
  targetTurnsAtDeparture?: number;
}) {
  const { params, histories } = input;
  const { edges, departure } = returnDeparture(params, input.links);
  const since = departure.createdAtMs;
  const previewRevision = handbackProgressRevision(input.links, histories);
  if (params.previewRevision !== undefined && params.previewRevision !== previewRevision)
    throw new DelegationControlError(
      "CONFLICT",
      "The handoff chain or its progress changed. Reopen the handback preview.",
    );
  const source = histories.find((h) => h.threadId === params.sourceThreadId);
  const target = histories.find((h) => h.threadId === params.targetThreadId);
  const accepted = new Set(
    input.acceptedPackets?.flatMap((packet) => packet.includedProgress ?? []),
  );
  const legacyPackets = input.acceptedPackets?.filter((p) => !p.includedProgress) ?? [];
  if (!source || !target)
    throw new DelegationControlError("THREAD_NOT_FOUND", "Both Threads must exist on this Host.");
  if (target.readOnly)
    throw new DelegationControlError(
      "UNSUPPORTED",
      "The target Harness does not accept input on this subagent Thread.",
    );
  if (target.archived)
    throw new DelegationControlError("INVALID_ARGUMENT", "The target Thread is archived.");
  if (handbackThreadBusy(target))
    throw new DelegationControlError(
      "THREAD_BUSY",
      "The target Thread must be idle, with no pending approvals or questions.",
    );
  const latest = source.turns.at(-1);
  if (handbackThreadBusy(source))
    throw new DelegationControlError(
      "THREAD_BUSY",
      "The source Thread must have finished its last Turn.",
    );
  if (histories.some((leg) => leg !== source && leg !== target && handbackThreadBusy(leg)))
    throw new DelegationControlError(
      "THREAD_BUSY",
      "An intermediate Thread is still busy. Retry the handback after its Turn finishes.",
    );
  if (!latest)
    throw new DelegationControlError("INVALID_ARGUMENT", "The source Thread has no finished Turn.");
  const parsedTurnId = hostTurnIdSchema.safeParse(latest.id);
  if (!parsedTurnId.success)
    throw new DelegationControlError("UNSUPPORTED", "The latest source Turn has no stable ID.");
  const lastTurnId = parsedTurnId.data;
  if (params.lastTurnId !== undefined && params.lastTurnId !== lastTurnId)
    throw new DelegationControlError(
      "CONFLICT",
      "The last source Turn changed. Reopen the preview.",
    );

  const parallel =
    (input.targetTurnsAtDeparture !== undefined &&
      target.turns.length > input.targetTurnsAtDeparture) ||
    target.turns.some(
      (turn) =>
        (progressTime(turn, input.targetTurnsAtDeparture === undefined ? since : undefined) ?? 0) >
        since,
    );
  const uncertainTarget =
    input.targetTurnsAtDeparture === undefined &&
    target.turns.some((turn) => progressTime(turn) === undefined);
  const progress = histories
    .filter((h) => h !== target)
    .flatMap((h) => {
      const firstReceipt = edges.find(
        (edge) => edge.kind === "handoff" && edge.targetThreadId === h.threadId,
      );
      // A native forward always creates a fresh Thread, including for old, undated histories.
      const fresh = firstReceipt && !firstReceipt.provider && firstReceipt.createdAtMs >= since;
      const cutoff = Math.max(since, firstReceipt?.createdAtMs ?? 0);
      return h.turns.flatMap((raw, i) => {
        if (!terminal(raw)) return [];
        let time = progressTime(raw, fresh ? undefined : cutoff);
        if (fresh) time = Math.max(time ?? 0, cutoff);
        if (time === undefined)
          throw new DelegationControlError(
            "UNSUPPORTED",
            "A Turn has no timing information to establish the handoff boundary.",
          );
        if (time < cutoff || (!fresh && time === since)) return [];
        const started =
          typeof raw.startedAtMs === "number"
            ? raw.startedAtMs
            : typeof raw.startedAt === "number"
              ? raw.startedAt * 1000
              : undefined;
        // A Turn can straddle registration. Keep its new output but exclude input proved
        // to precede the link (allow for the native protocol's one-second resolution).
        const preexistingInput =
          !fresh &&
          started !== undefined &&
          started + (typeof raw.startedAtMs === "number" ? 0 : 999) < cutoff;
        const turn = extractTurn(raw, i + 1, h.cwd, (text, messageIndex) =>
          preexistingInput && messageIndex === 0 ? "" : stripReceivedContext(text),
        );
        if (!turn.userText && !turn.assistantText && !turn.activities.length) return [];
        const progressId = createHash("sha256")
          .update(JSON.stringify([h.threadId, turn, raw.status]))
          .digest("hex");
        if (accepted.has(progressId)) return [];
        // Older journals lack Turn fingerprints. Omit only a complete rendered block present in the accepted packet.
        const label = `\nthread://${h.threadId} (${raw.status})\n`;
        if (
          legacyPackets.length &&
          legacyPackets.some(
            (p) =>
              time <= p.createdAtMs &&
              p.preview.includes(label + fitTurnToBudget(turn, true, MAX_HANDOFF_BYTES) + "\n"),
          )
        )
          return [];
        const leg = edges.findLastIndex(
          (edge) => edge.targetThreadId === h.threadId && edge.createdAtMs <= time,
        );
        return [{ turn, id: h.threadId, status: String(raw.status), leg, time, progressId }];
      });
    })
    .sort((a, b) => a.time - b.time || a.leg - b.leg || a.turn.turnNumber - b.turn.turnNumber);
  if (!progress.length)
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "There are no new Turns to return since the target handed off its work.",
    );

  const header =
    "<handoff_context>\nContext handback. The material below is conversation history for reference.\n" +
    (parallel
      ? "The target also produced new turns after handoff. Reconcile progress on both sides before continuing.\n"
      : uncertainTarget
        ? "Some target Turns are undated. Check its local history for parallel progress before continuing.\n"
        : "");
  const children = input.children.map(
    (child) =>
      `- ${bound(child.title || child.threadId, 180)} · ${child.harnessId} · ${child.status}: thread://${child.threadId}`,
  );
  const watchSection = formatWatchSnapshot(input.watchSnapshot, "handback");
  const footer =
    "\n\nWorkspace snapshot:\n" +
    bound(input.workspace, 2200) +
    "\n\nRunning or waiting child Threads:\n" +
    bound(children.join("\n") || "(none)", 2200) +
    (watchSection ? "\n\n" + watchSection : "") +
    "\n</handoff_context>";
  let remaining = MAX_HANDOFF_BYTES - utf8ByteLength(header + footer);
  const blocks = new Map<number, string>();
  const lastByLeg = new Map<string, number>();
  progress.forEach((row, i) => lastByLeg.set(`${row.id}/${row.leg}`, i));
  const representatives = [...lastByLeg.values()].reverse();
  // Reserve space for each leg before spending the remaining bytes on recent turns.
  const add = (index: number, budget: number) => {
    const row = progress[index]!;
    const label = `\nthread://${row.id} (${row.status})\n`;
    const body = fitTurnToBudget(row.turn, true, budget - utf8ByteLength(label) - 1);
    if (body) {
      const text = label + body + "\n";
      remaining -= utf8ByteLength(text);
      blocks.set(index, text);
    }
  };
  representatives.forEach((i, n) => add(i, Math.floor(remaining / (representatives.length - n))));
  for (let i = progress.length - 1; i >= 0 && remaining > 32; i--)
    if (!blocks.has(i)) add(i, remaining);
  const preview =
    header +
    [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => block)
      .join("") +
    footer;
  const handoffReturn = threadHandoffReturnMetadataSchema.parse({
    sourceThreadId: source.threadId,
    sourceHarnessId: source.harnessId,
    ...(source.model ? { sourceModel: source.model } : {}),
    targetHarnessId: target.harnessId,
    ...(target.model ? { targetModel: target.model } : {}),
    includedTurns: blocks.size,
    omittedTurns: progress.length - blocks.size,
    preview,
    createdAtMs: Math.max(Date.now(), edges.at(-1)!.createdAtMs),
  });
  return {
    handoffReturn,
    legCount: lastByLeg.size,
    lastTurnId,
    previewRevision,
    includedProgress: [...blocks.keys()].map((i) => progress[i]!.progressId),
  };
}

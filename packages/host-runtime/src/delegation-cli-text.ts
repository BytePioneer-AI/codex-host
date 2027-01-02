import type {
  HarnessAccountInspectResult,
  SessionRecycleHarnessOutcome,
  SessionsRecycleResult,
} from "@codexhost/shared-contracts";
import type { DelegationCliCommand } from "./delegation-cli-help.js";
import { accountSummary, compactDelegationOutput } from "./delegation-cli-output.js";
import { DelegationControlError, type DelegationThreadSnapshot } from "./delegation-types.js";

function accountLines(result: { accounts: HarnessAccountInspectResult[] }): string[] {
  return result.accounts.length === 0
    ? ["accounts: (none)"]
    : result.accounts.flatMap((inspection) => [
        `${inspection.harnessId}${inspection.harnessName === inspection.harnessId ? "" : ` (${inspection.harnessName})`}: ${accountSummary(inspection.account)}`,
      ]);
}

function countBy(values: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${reason}: ${count}`).join(", ");
}

const OFFICIAL_CODEX_TEXT =
  "codex: skipped (unsupported) — the official Codex Harness is not recycled by this command; use the existing official Account entry for it";

/** Summarizes one Harness; a prewarm that was already claimed is reported as a Session. */
function recycleHarnessLines(
  result: SessionsRecycleResult,
  outcome: SessionRecycleHarnessOutcome,
): string[] {
  if (outcome.status === "skipped") return [OFFICIAL_CODEX_TEXT];
  const ofHarness = <T extends { harnessId: string }>(entries: readonly T[]): T[] =>
    entries.filter((entry) => entry.harnessId === outcome.harnessId);
  const released = ofHarness(result.released);
  const releasedIds = new Set(released.map((entry) => entry.threadId));
  // A lease skipped because it was busy is a regular Session that the idle scan may release next.
  const left = ofHarness(result.prewarmsSkipped).filter(
    (entry) => !releasedIds.has(entry.threadId),
  );
  const leftIds = new Set(left.map((entry) => entry.threadId));
  const skipped = ofHarness(result.skipped);
  const skippedSessions = skipped.filter((entry) => !leftIds.has(entry.threadId));
  // A left prewarm kept as a Session shows why it was kept; one that stayed a draft was claimed.
  const leftReasons = left.map(
    (entry) => skipped.find((thread) => thread.threadId === entry.threadId)?.reason ?? "claimed",
  );
  const head = `${outcome.harnessId}: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`;
  if (outcome.status === "failed") return [head];
  return [
    head,
    `released: ${released.length}`,
    `skipped: ${skippedSessions.length}${skippedSessions.length ? ` (${countBy(skippedSessions.map((entry) => entry.reason))})` : ""}`,
    `prewarms discarded: ${ofHarness(result.prewarmsDiscarded).length}`,
    `prewarms left: ${left.length}${leftReasons.length ? ` (${countBy(leftReasons)})` : ""}`,
  ];
}

function recycleText(result: SessionsRecycleResult): string {
  return [
    ...result.harnesses.flatMap((outcome) => recycleHarnessLines(result, outcome)),
    ...(result.accounts
      ? ["refreshed accounts:", ...accountLines({ accounts: result.accounts })]
      : []),
  ].join("\n");
}

/** Flatten compact fields without JSON quoting or string escaping. */
export function fields(value: unknown, prefix = ""): string[] {
  if (value === undefined) return [];
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return [`${prefix}: ${Array.isArray(value) ? "[]" : "{}"}`];
    return entries.flatMap(([key, item]) => fields(item, prefix ? `${prefix}.${key}` : key));
  }
  return [`${prefix}: ${String(value)}`];
}

function singleLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/gu, " ");
}

function snapshotText(
  snapshot: DelegationThreadSnapshot & { timedOut?: boolean },
  view: "result" | "messages",
): string {
  const compact = compactDelegationOutput("thread read", snapshot, view) as Record<string, unknown>;
  const header = [
    `thread: ${compact.thread}   harness: ${snapshot.harnessId}   status: ${snapshot.status}`,
    ...(snapshot.turn ? [`turn: ${snapshot.turn.turnId}   status: ${snapshot.turn.status}`] : []),
    ...(view === "result" && snapshot.status === "running"
      ? fields(snapshot.progress.filter(({ text }) => text.trim()).at(-1)?.text, "progress").map(
          singleLine,
        )
      : []),
    ...fields(compact.timedOut, "timedOut"),
    ...fields(compact.pendingQuestions, "pendingQuestions"),
  ];
  if (view === "messages") {
    const overview = `totalTurns: ${snapshot.totalTurns}   from: ${snapshot.from}   to: ${snapshot.to}`;
    header.push(...fields(compact.error, "error"));
    const turns = (snapshot.turns ?? []).map(({ turnNumber, status, messages }) =>
      [
        `#${turnNumber} ${status}`,
        ...messages.map(
          ({ role, phase, text }) => `role: ${role}${phase ? `   phase: ${phase}` : ""}\n${text}`,
        ),
      ].join("\n\n"),
    );
    return `${overview}\n${header.join("\n")}\n---\n${turns.join("\n\n")}`;
  }
  header.push(
    ...fields(snapshot.result.availability, "availability"),
    ...fields(snapshot.result.message, "error"),
  );
  return `${header.join("\n")}\n---\n${snapshot.result.text ?? ""}`;
}

/** Explicitly scoped so a new command cannot silently fall back to JSON. */
export function assertDelegationTextCommand(command: string): void {
  switch (command) {
    case "host list":
    case "host info":
    case "project list":
    case "thread file":
    case "thread export":
    case "harness list":
    case "harness inspect":
    case "harness recycle":
    case "harness account list":
    case "delegate start":
    case "thread send":
    case "thread cancel":
    case "thread rename":
    case "thread read":
    case "thread wait":
    case "thread answer":
    case "thread unwatch-all":
    case "thread watch-all":
    case "thread watch":
    case "thread unwatch":
    case "thread watches":
    case "thread list":
      return;
    default:
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        `--format text is not supported for '${command}'`,
      );
  }
}

export function textDelegationOutput(
  command: DelegationCliCommand,
  body: unknown,
  view: "result" | "messages" = "result",
): string {
  assertDelegationTextCommand(command);
  if (command === "thread read" || command === "thread wait")
    return snapshotText(body as DelegationThreadSnapshot, view);
  if (command === "harness recycle") return recycleText(body as SessionsRecycleResult);
  if (command === "harness account list")
    return accountLines(body as { accounts: HarnessAccountInspectResult[] }).join("\n");
  const compact = compactDelegationOutput(command, body, view);
  if (command === "thread watches") {
    const { watches, watchSets = [] } = compact as { watches: unknown[]; watchSets?: unknown[] };
    // Watch metadata is kept on one physical line; Thread bodies use snapshotText verbatim.
    return [...watches, ...watchSets]
      .map((watch) => fields(watch).map(singleLine).join("   "))
      .join("\n");
  }
  return fields(compact).join("\n");
}

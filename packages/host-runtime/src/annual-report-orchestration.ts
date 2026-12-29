import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { usageSessionTitle } from "@codexhost/harness-adapter/usage-statistics";
import {
  storedDelegationRecordV1Schema,
  storedThreadHandoffV1Schema,
  storedThreadMetadataV1Schema,
  storedThreadRecordV1Schema,
  type StoredUsageSnapshotV1,
} from "@codexhost/mapping-store";
import {
  groupMessageSchema,
  groupRoomSchema,
  scheduleRunRecordSchema,
  threadRoleSnapshotSchema,
  uiCardRecordSchema,
  usageMeasurementsSchema,
  type AnnualReportCollaboration,
  type AnnualReportHandoffPair,
  type AnnualReportPerformance,
  type AnnualReportTopRole,
  type GroupRoom,
  type ThreadRoleSnapshot,
  type UsageMeasurementsSnapshot,
} from "@codexhost/shared-contracts";

const HOUR_MS = 3_600_000;
const MODERN_UTC_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_CACHED_MINUTES = 65_536;
const MIN_YEAR = 2020;
const MAX_YEAR = 2100;

export interface AnnualCalendarSlot {
  readonly date: string;
  readonly year: number;
  readonly month: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
}

export interface AnnualReportCalendar {
  readonly timeZone: string;
  at(ms: number): AnnualCalendarSlot;
  startOfYearMs(year: number): number;
}

function formatDateKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function createAnnualReportCalendar(timeZone?: string): AnnualReportCalendar {
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = timeZone ?? localZone;
  const byMinute = new Map<number, AnnualCalendarSlot>();
  const yearStarts = new Map<number, number>();

  const compute: (ms: number) => AnnualCalendarSlot =
    zone === localZone
      ? (ms) => {
          const d = new Date(ms);
          const year = d.getFullYear();
          const month = d.getMonth() + 1;
          const day = d.getDate();
          return {
            date: formatDateKey(year, month, day),
            year,
            month,
            weekday: d.getDay(),
            hour: d.getHours(),
            minute: d.getMinutes(),
          };
        }
      : (() => {
          const format = new Intl.DateTimeFormat("en-US", {
            timeZone: zone,
            calendar: "gregory",
            numberingSystem: "latn",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          });
          return (ms: number): AnnualCalendarSlot => {
            const parts = format.formatToParts(ms);
            let year = 0;
            let month = 0;
            let day = 0;
            let hour = 0;
            let minute = 0;
            for (let i = 0; i < parts.length; i += 1) {
              const part = parts[i]!;
              switch (part.type) {
                case "year":
                  year = Number(part.value);
                  break;
                case "month":
                  month = Number(part.value);
                  break;
                case "day":
                  day = Number(part.value);
                  break;
                case "hour":
                  hour = Number(part.value) % 24;
                  break;
                case "minute":
                  minute = Number(part.value);
                  break;
              }
            }
            return {
              date: formatDateKey(year, month, day),
              year,
              month,
              weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
              hour,
              minute,
            };
          };
        })();

  const at = (ms: number): AnnualCalendarSlot => {
    if (ms < MODERN_UTC_EPOCH_MS) return compute(ms);
    const minute = Math.floor(ms / 60_000);
    const cached = byMinute.get(minute);
    if (cached !== undefined) return cached;
    const slot = compute(ms);
    if (byMinute.size < MAX_CACHED_MINUTES) byMinute.set(minute, slot);
    return slot;
  };

  const startOfYearMs = (year: number): number => {
    const cached = yearStarts.get(year);
    if (cached !== undefined) return cached;
    let lo = Date.UTC(year, 0, 1) - 16 * HOUR_MS;
    let hi = Date.UTC(year, 0, 1) + 16 * HOUR_MS;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (at(mid).year >= year) hi = mid;
      else lo = mid + 1;
    }
    yearStarts.set(year, lo);
    return lo;
  };

  return { timeZone: zone, at, startOfYearMs };
}

export interface SessionMappingMetadata {
  readonly title?: string | undefined;
  readonly turns?: number | undefined;
  readonly contextUsagePercent?: number | undefined;
  readonly updatedAt: string;
}

export interface AnnualOrchestrationSnapshot {
  readonly availableYears: ReadonlySet<number>;
  readonly mappingHarnessSessions: ReadonlyMap<string, number>;
  readonly totalTurns: number;
  readonly sessionMetadata: ReadonlyMap<string, SessionMappingMetadata>;
  readonly performance: AnnualReportPerformance;
  readonly collaboration: AnnualReportCollaboration;
}

export interface ReadAnnualOrchestrationInput {
  readonly dataDirectory: string;
  readonly mappingStoreDirectory: string;
  readonly year: number;
  readonly calendar: AnnualReportCalendar;
  readonly diagnose?: ((message: string) => void) | undefined;
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function addValidYear(
  years: Set<number>,
  ms: number | null,
  calendar: AnnualReportCalendar,
): number | null {
  if (ms === null) return null;
  const year = calendar.at(ms).year;
  if (year >= MIN_YEAR && year <= MAX_YEAR) years.add(year);
  return year;
}

async function safeReadDir(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

async function safeReadJson(filePath: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

const MIN_TPS_DURATION_MS = 1_000;
const MIN_TPS_OUTPUT_TOKENS = 50;
const MAX_SANE_TPS = 1_000;
const MAX_FALLBACK_TPS = 500;
const MIN_SANE_TTFT_MS = 50;
const MAX_SANE_TTFT_MS = 60_000;

function contextUsageFromSnapshot(snapshot: StoredUsageSnapshotV1 | undefined): {
  readonly percent: number;
  readonly usedTokens: number | null;
  readonly windowTokens: number | null;
} | null {
  if (!snapshot) return null;
  const { values } = snapshot;
  const usedTokens = values.contextUsedTokens ?? null;
  const windowTokens = values.contextWindowTokens ?? null;
  if (
    values.contextUsagePercent !== undefined &&
    Number.isFinite(values.contextUsagePercent) &&
    values.contextUsagePercent >= 0 &&
    values.contextUsagePercent <= 105
  ) {
    return {
      percent: Math.min(100, values.contextUsagePercent),
      usedTokens,
      windowTokens,
    };
  }
  if (usedTokens !== null && windowTokens !== null && windowTokens > 0) {
    const rawPct = (usedTokens / windowTokens) * 100;
    if (Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 105) {
      return { percent: Math.min(100, rawPct), usedTokens, windowTokens };
    }
  }
  return null;
}

interface PerformanceAccumulator {
  peakTps: number | null;
  tpsOutputTokensSum: number;
  tpsDurationMsSum: number;
  ttftSumMs: number;
  ttftSamples: number;
  maxContextUsagePercent: number | null;
  maxContextUsedTokens: number | null;
  maxContextWindowTokens: number | null;
  readonly measuredSessions: Set<string>;
  readonly seenTimingKeys: Set<string>;
  readonly seenTtftKeys: Set<string>;
  readonly seenTpsKeys: Set<string>;
}

function createPerformanceAccumulator(): PerformanceAccumulator {
  return {
    peakTps: null,
    tpsOutputTokensSum: 0,
    tpsDurationMsSum: 0,
    ttftSumMs: 0,
    ttftSamples: 0,
    maxContextUsagePercent: null,
    maxContextUsedTokens: null,
    maxContextWindowTokens: null,
    measuredSessions: new Set(),
    seenTimingKeys: new Set(),
    seenTtftKeys: new Set(),
    seenTpsKeys: new Set(),
  };
}

function addMeasurementsToPerformance(
  acc: PerformanceAccumulator,
  sessionKey: string,
  measurements: UsageMeasurementsSnapshot,
  year: number,
  calendar: AnnualReportCalendar,
): void {
  let contributed = false;

  const hasTimings = Boolean(measurements.outputTimings && measurements.outputTimings.length > 0);
  if (measurements.outputTimings) {
    for (const timing of measurements.outputTimings) {
      if (timing.version !== 4) continue;
      if (calendar.at(timing.completedAtMs).year !== year) continue;
      const durationMs = timing.completedAtMs - timing.startedAtMs;
      if (durationMs < MIN_TPS_DURATION_MS || timing.outputTokens < MIN_TPS_OUTPUT_TOKENS) continue;
      const tps = (timing.outputTokens * 1000) / durationMs;
      if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_SANE_TPS) continue;
      const key = `${timing.turnId}\u0000${timing.requestId}\u0000${timing.startedAtMs}\u0000${timing.completedAtMs}\u0000${timing.outputTokens}`;
      if (acc.seenTimingKeys.has(key)) continue;
      acc.seenTimingKeys.add(key);
      if (acc.peakTps === null || tps > acc.peakTps) acc.peakTps = tps;
      acc.tpsOutputTokensSum += timing.outputTokens;
      acc.tpsDurationMsSum += durationMs;
      contributed = true;
    }
  }

  const tpsEntry = measurements.outputTokensPerSecond;
  if (
    !hasTimings &&
    tpsEntry &&
    tpsEntry.version === 4 &&
    tpsEntry.value > 0 &&
    tpsEntry.value <= MAX_FALLBACK_TPS &&
    calendar.at(tpsEntry.at).year === year
  ) {
    const key = `${tpsEntry.turnId}\u0000${tpsEntry.at}\u0000${tpsEntry.value}`;
    if (!acc.seenTpsKeys.has(key)) {
      acc.seenTpsKeys.add(key);
      if (acc.peakTps === null || tpsEntry.value > acc.peakTps) acc.peakTps = tpsEntry.value;
      contributed = true;
    }
  }

  const ttftEntry = measurements.timeToFirstOutputMs;
  if (
    ttftEntry &&
    ttftEntry.value >= MIN_SANE_TTFT_MS &&
    ttftEntry.value <= MAX_SANE_TTFT_MS &&
    calendar.at(ttftEntry.at).year === year
  ) {
    const key = `${ttftEntry.turnId}\u0000${ttftEntry.at}\u0000${ttftEntry.value}`;
    if (!acc.seenTtftKeys.has(key)) {
      acc.seenTtftKeys.add(key);
      acc.ttftSumMs += ttftEntry.value;
      acc.ttftSamples += 1;
      contributed = true;
    }
  }

  if (contributed) acc.measuredSessions.add(sessionKey);
}

function addContextSnapshotToPerformance(
  acc: PerformanceAccumulator,
  sessionKey: string,
  snapshot: StoredUsageSnapshotV1 | undefined,
  fallbackInYear: boolean,
  year: number,
  calendar: AnnualReportCalendar,
): number | undefined {
  const ctx = contextUsageFromSnapshot(snapshot);
  if (!ctx) return undefined;
  const inYear =
    snapshot?.updatedAtMs !== undefined
      ? calendar.at(snapshot.updatedAtMs).year === year
      : fallbackInYear;
  if (inYear) {
    if (acc.maxContextUsagePercent === null || ctx.percent > acc.maxContextUsagePercent) {
      acc.maxContextUsagePercent = ctx.percent;
      acc.maxContextUsedTokens = ctx.usedTokens;
      acc.maxContextWindowTokens = ctx.windowTokens;
    }
    acc.measuredSessions.add(sessionKey);
  }
  return ctx.percent;
}

function finalizePerformance(acc: PerformanceAccumulator): AnnualReportPerformance {
  return {
    peakTps: acc.peakTps,
    avgTps:
      acc.tpsDurationMsSum > 0 ? (acc.tpsOutputTokensSum * 1000) / acc.tpsDurationMsSum : null,
    tpsOutputTokensSum: acc.tpsOutputTokensSum,
    tpsDurationMsSum: acc.tpsDurationMsSum,
    avgTtftMs: acc.ttftSamples > 0 ? acc.ttftSumMs / acc.ttftSamples : null,
    ttftSumMs: acc.ttftSumMs,
    ttftSamples: acc.ttftSamples,
    maxContextUsagePercent: acc.maxContextUsagePercent,
    maxContextUsedTokens: acc.maxContextUsedTokens,
    maxContextWindowTokens: acc.maxContextWindowTokens,
    measuredSessions: acc.measuredSessions.size,
  };
}

function computeMaxDelegationTreeSize(edges: readonly { parent: string; child: string }[]): number {
  if (edges.length === 0) return 0;
  const children = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const allNodes = new Set<string>();

  for (const { parent, child } of edges) {
    allNodes.add(parent);
    allNodes.add(child);
    let set = children.get(parent);
    if (!set) {
      set = new Set();
      children.set(parent, set);
    }
    if (!set.has(child)) {
      set.add(child);
      inDegree.set(child, (inDegree.get(child) ?? 0) + 1);
    }
  }

  const reachableSize = (start: string): number => {
    const visited = new Set<string>([start]);
    const queue = [start];
    for (let i = 0; i < queue.length; i += 1) {
      const next = children.get(queue[i]!);
      if (!next) continue;
      for (const node of next) {
        if (!visited.has(node)) {
          visited.add(node);
          queue.push(node);
        }
      }
    }
    return visited.size;
  };

  let maxSize = 0;
  const covered = new Set<string>();
  for (const node of allNodes) {
    if ((inDegree.get(node) ?? 0) === 0) {
      const size = reachableSize(node);
      if (size > maxSize) maxSize = size;
      covered.add(node);
    }
  }
  // Guard pure cycles that have no zero-indegree root.
  if (maxSize === 0) {
    for (const node of allNodes) {
      if (covered.has(node)) continue;
      const size = reachableSize(node);
      if (size > maxSize) maxSize = size;
    }
  }
  return maxSize;
}

/**
 * Read-only scan of CodexHost local orchestration records (`mapping-store/`) and timing snapshots
 * (`usage-measurements-v1/`). Never acquires write locks or throws on missing/corrupt files.
 */
export async function readAnnualOrchestrationAndPerformance(
  input: ReadAnnualOrchestrationInput,
): Promise<AnnualOrchestrationSnapshot> {
  const { dataDirectory, mappingStoreDirectory, year, calendar } = input;
  const availableYears = new Set<number>();
  const mappingHarnessSessions = new Map<string, number>();
  const sessionMetadata = new Map<string, SessionMappingMetadata>();
  const performanceAcc = createPerformanceAccumulator();

  let totalTurns = 0;
  let forksTotal = 0;
  let sideChatsTotal = 0;
  let subagentsTotal = 0;
  const roleCounts = new Map<string, AnnualReportTopRole>();
  const seenThreadRoleIds = new Set<string>();

  const recordRole = (snapshot: ThreadRoleSnapshot): void => {
    const name = snapshot.name.trim().slice(0, 200);
    if (name.length === 0) return;
    const existing = roleCounts.get(snapshot.slug);
    if (existing) {
      roleCounts.set(snapshot.slug, {
        slug: snapshot.slug,
        name,
        avatar: snapshot.avatar,
        accentColor: snapshot.accentColor,
        count: existing.count + 1,
      });
    } else {
      roleCounts.set(snapshot.slug, {
        slug: snapshot.slug,
        name,
        avatar: snapshot.avatar,
        accentColor: snapshot.accentColor,
        count: 1,
      });
    }
  };

  // 1. Threads + per-thread metadata
  const threadsDir = path.join(mappingStoreDirectory, "threads");
  const metadataDir = path.join(mappingStoreDirectory, "thread-metadata");
  const threadFiles = (await safeReadDir(threadsDir)).filter(
    (name) => name.endsWith(".json") && !name.includes(".tmp-"),
  );
  for (const fileName of threadFiles) {
    const raw = await safeReadJson(path.join(threadsDir, fileName));
    if (raw === null) continue;
    const parsed = storedThreadRecordV1Schema.safeParse(raw);
    if (!parsed.success) continue;
    const record = parsed.data;

    const rawMeta = await safeReadJson(path.join(metadataDir, `${record.hostThreadId}.json`));
    const parsedMeta =
      rawMeta !== null
        ? storedThreadMetadataV1Schema.safeParse(rawMeta)
        : { success: false as const };
    const meta = parsedMeta.success ? parsedMeta.data : undefined;

    const usageMeasurements = meta?.usageMeasurements ?? record.usageMeasurements;
    const usageSnapshot = meta?.usageSnapshot ?? record.usageSnapshot;
    const turnTimes = meta?.turnTimes ?? record.turnTimes;

    const createdMs = parseIsoMs(record.createdAt);
    const updatedMs = parseIsoMs(record.updatedAt);
    const createdYear = addValidYear(availableYears, createdMs, calendar);
    const updatedYear = addValidYear(availableYears, updatedMs, calendar);

    let turnsInYear = 0;
    if (record.turnMappings.length > 0) {
      for (const mapping of record.turnMappings) {
        const timing = turnTimes?.[mapping.hostTurnId];
        if (timing) {
          const startYear = calendar.at(timing.startedAtMs).year;
          const endYear = calendar.at(timing.completedAtMs).year;
          if (startYear === year || endYear === year) turnsInYear += 1;
        } else if (createdYear === year || updatedYear === year) {
          turnsInYear += 1;
        }
      }
    } else if (usageSnapshot?.turnCount && usageSnapshot.turnCount > 0) {
      const snapshotInYear =
        usageSnapshot.updatedAtMs !== undefined
          ? calendar.at(usageSnapshot.updatedAtMs).year === year
          : createdYear === year || updatedYear === year;
      if (snapshotInYear) turnsInYear = usageSnapshot.turnCount;
    }

    const activeInYear = createdYear === year || updatedYear === year || turnsInYear > 0;
    if (activeInYear) {
      mappingHarnessSessions.set(
        record.harnessId,
        (mappingHarnessSessions.get(record.harnessId) ?? 0) + 1,
      );
      totalTurns += turnsInYear;
    }

    const sessionPerfKey = record.nativeSessionRef
      ? `${record.nativeSessionRef.harnessId}\u0000${record.nativeSessionRef.nativeSessionId}`
      : `thread:${record.hostThreadId}`;
    if (usageMeasurements?.values) {
      addMeasurementsToPerformance(
        performanceAcc,
        sessionPerfKey,
        usageMeasurements.values,
        year,
        calendar,
      );
    }
    const contextPercent = addContextSnapshotToPerformance(
      performanceAcc,
      sessionPerfKey,
      usageSnapshot,
      activeInYear,
      year,
      calendar,
    );

    if (
      record.state === "ready" &&
      record.nativeSessionRef &&
      record.nativeSessionRef.harnessId === record.harnessId
    ) {
      const key = `${record.harnessId}\u0000${record.nativeSessionRef.nativeSessionId}`;
      const previous = sessionMetadata.get(key);
      if (!previous || record.updatedAt > previous.updatedAt) {
        const title = usageSessionTitle(record.title);
        const turns =
          turnsInYear > 0 ? turnsInYear : record.turnMappings.length || usageSnapshot?.turnCount;
        sessionMetadata.set(key, {
          ...(title ? { title } : {}),
          ...(turns && turns > 0 ? { turns } : {}),
          ...(contextPercent !== undefined ? { contextUsagePercent: contextPercent } : {}),
          updatedAt: record.updatedAt,
        });
      }
    }

    if (createdYear === year) {
      if (record.forkSource) forksTotal += 1;
      if (record.attachedToThreadId) sideChatsTotal += 1;
      if (record.subagent) subagentsTotal += 1;
      if (record.roleSnapshot) {
        recordRole(record.roleSnapshot);
        seenThreadRoleIds.add(record.hostThreadId);
      }
    }
  }

  // 2. Official Codex Role snapshots
  const officialRolesDir = path.join(mappingStoreDirectory, "official-role-snapshots");
  const officialRoleFiles = (await safeReadDir(officialRolesDir)).filter(
    (name) => name.endsWith(".json") && !name.includes(".tmp-"),
  );
  for (const fileName of officialRoleFiles) {
    let threadId: string;
    try {
      threadId = decodeURIComponent(fileName.slice(0, -".json".length));
    } catch {
      continue;
    }
    if (seenThreadRoleIds.has(threadId)) continue;
    const filePath = path.join(officialRolesDir, fileName);
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(filePath)).mtimeMs;
    } catch {
      continue;
    }
    if (calendar.at(mtimeMs).year !== year) continue;
    const raw = await safeReadJson(filePath);
    if (raw === null) continue;
    const parsed = threadRoleSnapshotSchema.safeParse(raw);
    if (parsed.success) recordRole(parsed.data);
  }

  // 3. Standalone usage-measurements-v1/*.json (v4 timings & TTFT)
  const measurementsDir = path.join(dataDirectory, "usage-measurements-v1");
  const measurementFiles = (await safeReadDir(measurementsDir)).filter(
    (name) => name.endsWith(".json") && !name.includes(".tmp-"),
  );
  for (const fileName of measurementFiles) {
    const raw = await safeReadJson(path.join(measurementsDir, fileName));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const doc = raw as { version?: unknown; values?: unknown };
    if (doc.version !== 1) continue;
    const parsed = usageMeasurementsSchema.safeParse(doc.values);
    if (!parsed.success) continue;
    addMeasurementsToPerformance(
      performanceAcc,
      `measurement-file:${fileName}`,
      parsed.data,
      year,
      calendar,
    );
  }

  // 4. Handoffs
  let handoffsTotal = 0;
  const handoffPairs = new Map<string, AnnualReportHandoffPair>();
  const rawHandoffs = await safeReadJson(
    path.join(mappingStoreDirectory, "handoffs", "handoffs.json"),
  );
  if (
    rawHandoffs &&
    typeof rawHandoffs === "object" &&
    !Array.isArray(rawHandoffs) &&
    Array.isArray((rawHandoffs as { handoffs?: unknown }).handoffs)
  ) {
    for (const item of (rawHandoffs as { handoffs: unknown[] }).handoffs) {
      const parsed = storedThreadHandoffV1Schema.safeParse(item);
      if (!parsed.success) continue;
      const { handoff } = parsed.data;
      if (calendar.at(handoff.createdAtMs).year !== year) continue;
      handoffsTotal += 1;
      const pairKey = `${handoff.sourceHarnessId}\u0000${handoff.targetHarnessId}`;
      const existing = handoffPairs.get(pairKey);
      if (existing) existing.count += 1;
      else {
        handoffPairs.set(pairKey, {
          sourceHarness: handoff.sourceHarnessId,
          targetHarness: handoff.targetHarnessId,
          count: 1,
        });
      }
    }
  }

  // 5. Delegations
  let delegationsTotal = 0;
  const delegationEdges: Array<{ parent: string; child: string }> = [];
  const delegationsDir = path.join(mappingStoreDirectory, "delegations");
  const delegationFiles = (await safeReadDir(delegationsDir)).filter(
    (name) => name.endsWith(".json") && !name.includes(".tmp-"),
  );
  for (const fileName of delegationFiles) {
    const raw = await safeReadJson(path.join(delegationsDir, fileName));
    if (raw === null) continue;
    const parsed = storedDelegationRecordV1Schema.safeParse(raw);
    if (!parsed.success) continue;
    const createdMs = parseIsoMs(parsed.data.createdAt);
    if (createdMs === null || calendar.at(createdMs).year !== year) continue;
    delegationsTotal += 1;
    delegationEdges.push({
      parent: parsed.data.parentHostThreadId,
      child: parsed.data.childHostThreadId,
    });
  }
  const maxDelegationTreeSize = computeMaxDelegationTreeSize(delegationEdges);

  // 6. Group Rooms & Agent Messages
  const groupsDir = path.join(mappingStoreDirectory, "groups");
  const groupEntries = await safeReadDir(groupsDir);
  const roomsById = new Map<string, GroupRoom>();
  for (const fileName of groupEntries) {
    if (!fileName.endsWith(".json") || fileName.includes(".tmp-")) continue;
    const raw = await safeReadJson(path.join(groupsDir, fileName));
    if (raw === null) continue;
    const parsed = groupRoomSchema.safeParse(raw);
    if (parsed.success) roomsById.set(parsed.data.roomId, parsed.data);
  }
  const activeRooms = new Set<string>();
  let groupAgentMessages = 0;
  let groupMaxHops = 0;
  const speakers = new Map<string, { name: string; harness?: string; messages: number }>();

  for (const fileName of groupEntries) {
    if (!fileName.endsWith(".messages.jsonl") || fileName.includes(".tmp-")) continue;
    const roomId = fileName.slice(0, -".messages.jsonl".length);
    let text: string;
    try {
      text = await readFile(path.join(groupsDir, fileName), "utf8");
    } catch {
      continue;
    }
    const room = roomsById.get(roomId);
    const membersById = new Map(room?.members.map((m) => [m.memberId, m]) ?? []);
    const lines = text.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const parsed = groupMessageSchema.safeParse(raw);
      if (!parsed.success) continue;
      const msg = parsed.data;
      const createdMs = parseIsoMs(msg.createdAt);
      if (createdMs === null || calendar.at(createdMs).year !== year) continue;
      activeRooms.add(roomId);
      if (msg.senderType !== "agent") continue;
      groupAgentMessages += 1;
      if (msg.hopCount > groupMaxHops) groupMaxHops = msg.hopCount;
      const member = msg.senderMemberId ? membersById.get(msg.senderMemberId) : undefined;
      const rawName =
        msg.senderName?.trim() ||
        member?.displayName?.trim() ||
        msg.senderHandle?.trim() ||
        member?.handle?.trim() ||
        member?.harnessId ||
        "Agent";
      const name = rawName.slice(0, 200);
      const harness = member?.harnessId;
      const speakerKey = `${name}\u0000${harness ?? ""}`;
      const existing = speakers.get(speakerKey);
      if (existing) {
        existing.messages += 1;
      } else {
        speakers.set(speakerKey, {
          name,
          ...(harness ? { harness } : {}),
          messages: 1,
        });
      }
    }
  }
  const groupTopSpeaker =
    speakers.size > 0
      ? [...speakers.values()].sort(
          (a, b) => b.messages - a.messages || a.name.localeCompare(b.name),
        )[0]!
      : null;

  // 7. Schedules run logs
  let scheduleRunsTotal = 0;
  let scheduleSucceededRuns = 0;
  let scheduleNightRuns = 0;
  const schedulesDir = path.join(mappingStoreDirectory, "schedules");
  const scheduleRunFiles = (await safeReadDir(schedulesDir)).filter(
    (name) => name.endsWith(".runs.jsonl") && !name.includes(".tmp-"),
  );
  for (const fileName of scheduleRunFiles) {
    let text: string;
    try {
      text = await readFile(path.join(schedulesDir, fileName), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const parsed = scheduleRunRecordSchema.safeParse(raw);
      if (!parsed.success) continue;
      const run = parsed.data;
      const slot = calendar.at(run.startedAt);
      if (slot.year !== year) continue;
      scheduleRunsTotal += 1;
      if (run.status === "completed" || run.status === "completed_silent") {
        scheduleSucceededRuns += 1;
      }
      if (!run.status.startsWith("skipped_") && slot.hour < 7) {
        scheduleNightRuns += 1;
      }
    }
  }

  // 8. UI Cards
  let uiCardsTotal = 0;
  let uiCardsSubmitted = 0;
  const uiCardsDir = path.join(mappingStoreDirectory, "ui-cards", "cards");
  const uiCardFiles = (await safeReadDir(uiCardsDir)).filter(
    (name) => name.endsWith(".json") && !name.includes(".tmp-"),
  );
  for (const fileName of uiCardFiles) {
    const raw = await safeReadJson(path.join(uiCardsDir, fileName));
    if (raw === null) continue;
    const parsed = uiCardRecordSchema.safeParse(raw);
    if (!parsed.success) continue;
    const createdMs = parseIsoMs(parsed.data.createdAt);
    if (createdMs === null || calendar.at(createdMs).year !== year) continue;
    uiCardsTotal += 1;
    if (parsed.data.status === "submitted") uiCardsSubmitted += 1;
  }

  const topRole =
    roleCounts.size > 0
      ? [...roleCounts.values()].sort(
          (a, b) => b.count - a.count || a.slug.localeCompare(b.slug),
        )[0]!
      : null;

  const topHandoffPairs = [...handoffPairs.values()]
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.sourceHarness.localeCompare(b.sourceHarness) ||
        a.targetHarness.localeCompare(b.targetHarness),
    )
    .slice(0, 6);

  return {
    availableYears,
    mappingHarnessSessions,
    totalTurns,
    sessionMetadata,
    performance: finalizePerformance(performanceAcc),
    collaboration: {
      handoffsTotal,
      topHandoffPairs,
      delegationsTotal,
      maxDelegationTreeSize,
      forksTotal,
      sideChatsTotal,
      subagentsTotal,
      groupRoomsActive: activeRooms.size,
      groupAgentMessages,
      groupMaxHops,
      groupTopSpeaker,
      scheduleRunsTotal,
      scheduleSucceededRuns,
      scheduleNightRuns,
      topRole,
      uiCardsTotal,
      uiCardsSubmitted,
    },
  };
}

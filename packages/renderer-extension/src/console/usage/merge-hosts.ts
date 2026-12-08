import type { UsageStatisticsResult, UsageStatisticsSession } from "@codexhost/shared-contracts";

import { addTotals, emptyTotals, tokensWithoutCache, type Totals } from "./format.js";

/** Sessions each ranking (cost, tokens, recency) keeps, as a single Host returns them. */
const SESSIONS_PER_MEASURE = 50;

/**
 * Combines the answers of several Hosts to the same query into one result. Every figure is a sum
 * over requests and each Host deduplicates only its own machine, so the figures add up: rows with
 * the same key (date and Harness, Model, project, hour) are summed, never averaged. Session
 * rankings are recomputed from the union of each Host's top sessions, which contains the overall
 * top sessions because each machine's own ranking does.
 */
export function mergeUsageStatistics(
  results: readonly UsageStatisticsResult[],
): UsageStatisticsResult | null {
  const [first] = results;
  if (first === undefined) return null;
  if (results.length === 1) return first;

  const totals = emptyTotals();
  for (const result of results) addTotals(totals, result.totals);

  const sessions = mergeSessions(results.flatMap((result) => result.sessions));
  const recent = results.some((result) => result.recentSessions !== undefined)
    ? results
        .flatMap((result) => result.recentSessions ?? [])
        .sort((left, right) => right.lastAtMs - left.lastAtMs)
        .slice(0, SESSIONS_PER_MEASURE)
    : undefined;
  const labels = results.flatMap((result) => result.modelLabels ?? []);
  const credits = results.flatMap((result) => result.credits ?? []);

  return {
    range: first.range,
    from: earliest(results.map((result) => result.from)),
    to: results.map((result) => result.to).reduce((left, right) => (right > left ? right : left)),
    filters: first.filters,
    reading: {
      complete: results.every((result) => result.reading.complete),
      sources: sum(results, (result) => result.reading.sources),
      read: sum(results, (result) => result.reading.read),
    },
    failures: results.flatMap((result) => result.failures),
    options: {
      harnesses: union(results.map((result) => result.options.harnesses)),
      models: union(results.map((result) => result.options.models)),
      projects: union(results.map((result) => result.options.projects)),
    },
    ...(labels.length > 0
      ? {
          modelLabels: uniqueBy(
            labels,
            (label) => `${label.harness}\u0000${label.model}\u0000${label.label}`,
          ),
        }
      : {}),
    ...(credits.length > 0
      ? {
          credits: sumBy(
            credits,
            (row) => `${row.harness}\u0000${row.model ?? ""}\u0000${row.model === null}`,
            (target, row) => {
              target.credits += row.credits;
              target.reportedRequests += row.reportedRequests;
              target.requests += row.requests;
            },
          ),
        }
      : {}),
    totals,
    daily: sumRows(
      results.flatMap((result) => result.daily),
      (row) => `${row.date}\u0000${row.harness}`,
    ).sort((left, right) => left.date.localeCompare(right.date)),
    hourly: sumRows(
      results.flatMap((result) => result.hourly),
      (row) => `${row.weekday}:${row.hour}`,
    ),
    byHarness: sumRows(
      results.flatMap((result) => result.byHarness),
      (row) => row.harness,
    ),
    byModel: sumBy(
      results.flatMap((result) => result.byModel),
      (row) => (row.model === null ? "\u0000" : `=${row.model}`),
      (target, row) => {
        addTotals(target, row);
        target.harnessPricedRequests += row.harnessPricedRequests;
      },
    ),
    byProject: sumRows(
      results.flatMap((result) => result.byProject),
      (row) => (row.project === null ? "\u0000" : `=${row.project}`),
    ),
    sessions,
    ...(recent !== undefined ? { recentSessions: recent } : {}),
  };
}

function sum<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

function earliest(dates: readonly (string | null)[]): string | null {
  let result: string | null = null;
  for (const date of dates) {
    if (date === null) return null;
    if (result === null || date < result) result = date;
  }
  return result;
}

function union<T>(lists: readonly (readonly T[])[]): T[] {
  return [...new Set(lists.flat())];
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const item of items) if (!seen.has(key(item))) seen.set(key(item), item);
  return [...seen.values()];
}

/** Rows with the same key become one copy whose fields `add` accumulates; first-seen order. */
function sumBy<T extends object>(
  rows: readonly T[],
  key: (row: T) => string,
  add: (target: T, row: T) => void,
): T[] {
  const merged = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    const target = merged.get(id);
    if (target === undefined) merged.set(id, { ...row });
    else add(target, row);
  }
  return [...merged.values()];
}

function sumRows<T extends Totals>(rows: readonly T[], key: (row: T) => string): T[] {
  return sumBy(rows, key, (target, row) => {
    addTotals(target, row);
  });
}

/** The union of the top sessions by cost and by tokens, as one Host ranks its own. */
function mergeSessions(all: readonly UsageStatisticsSession[]): UsageStatisticsSession[] {
  const unique = uniqueBy(all, (session) => `${session.harness}\u0000${session.sessionId}`);
  const top = (value: (session: UsageStatisticsSession) => number) =>
    [...unique].sort((left, right) => value(right) - value(left)).slice(0, SESSIONS_PER_MEASURE);
  return uniqueBy(
    [...top((session) => session.costUsd), ...top(tokensWithoutCache)],
    (session) => `${session.harness}\u0000${session.sessionId}`,
  );
}

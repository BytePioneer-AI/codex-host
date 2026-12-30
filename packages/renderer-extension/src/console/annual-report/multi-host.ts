import {
  ANNUAL_REPORT_METHOD,
  annualReportResultSchema,
  classifyAnnualReport,
  mergeAnnualReports,
  type AnnualReportClassification,
  type AnnualReportResult,
  type HostAnnualReportEntry,
} from "@codexhost/shared-contracts";

import { buildAnnualPagePlan, type AnnualReportPageId } from "./model.js";

export const LOCAL_ANNUAL_HOST_ID = "local";
/** Synthetic scope key for merging local + all ready remote machines; never a real Host ID. */
export const ALL_ANNUAL_HOSTS_SCOPE = "\u0000all";

const POLL_INTERVAL_MS = 1_500;
const MAX_POLL_ATTEMPTS = 40;
const MAX_REMOTE_POLL_ATTEMPTS = 10;
const REMOTE_POLL_BACKOFF_MS = [1_500, 3_000, 5_000, 8_000] as const;
const MAX_REMOTE_CONCURRENCY = 2;
const DISCOVER_TIMEOUT_MS = 8_000;

export type AnnualReportRequestFn = (
  method: string,
  params: unknown,
  hostId: string,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface AnnualReportHostTarget {
  readonly hostId: string;
  readonly label: string;
}

export type AnnualHostSlotStatus = "idle" | "scanning" | "ready" | "error";

export interface AnnualHostSlotSnapshot {
  readonly hostId: string;
  readonly label: string;
  readonly status: AnnualHostSlotStatus;
  readonly hasData: boolean;
  readonly error: string | null;
  readonly unsupported: boolean;
}

export interface AnnualScopeView {
  readonly selectedScope: string;
  readonly hosts: readonly AnnualHostSlotSnapshot[];
  readonly remoteCount: number;
  readonly readyRemoteCount: number;
  readonly scanningRemoteCount: number;
  readonly failedRemoteLabels: readonly string[];
  readonly mode: "loading" | "error" | "ready";
  readonly report: AnnualReportResult | null;
  readonly classification: AnnualReportClassification | null;
  readonly pages: readonly AnnualReportPageId[];
  readonly availableYears: readonly number[];
  readonly activeHostLabel: string;
  readonly errorDetail: string | null;
  readonly errorUnsupported: boolean;
  /** True when the currently viewed remote machine is still running a background scan. */
  readonly isRemoteScanning: boolean;
  /** True when viewing the combined scope and at least one machine is still scanning. */
  readonly isAllScanning: boolean;
  readonly mergedReadyCount: number;
  readonly mergedTotalCount: number;
}

interface InternalHostSlot {
  readonly hostId: string;
  label: string;
  status: AnnualHostSlotStatus;
  result: AnnualReportResult | null;
  error: string | null;
  unsupported: boolean;
  pollAttempts: number;
  pollTimer: number | undefined;
  controller: AbortController | null;
  inFlight: boolean;
}

interface YearState {
  readonly year: number;
  readonly slots: Map<string, InternalHostSlot>;
  localFirstSettled: boolean;
  backgroundStarted: boolean;
}

export interface AnnualReportMultiHostOptions {
  readonly timeZone: string;
  readonly localLabel: string;
  readonly signal: AbortSignal;
  readonly request: AnnualReportRequestFn;
  readonly getTargets: () => readonly AnnualReportHostTarget[];
  readonly discoverTargets?: (signal: AbortSignal) => Promise<readonly AnnualReportHostTarget[]>;
  readonly onChange: () => void;
}

export interface AnnualReportMultiHostController {
  getYear(): number;
  getSelectedScope(): string;
  openYear(targetYear: number): void;
  selectScope(scope: string): void;
  retryActiveScope(): void;
  retryFailedRemotes(): void;
  getView(): AnnualScopeView;
  dispose(): void;
}

function isUnsupportedRemoteError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === -32601) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /unknown method|method not found|not available|unsupported|404/iu.test(msg);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "Request failed");
}

function normalizeTargets(
  rawTargets: readonly AnnualReportHostTarget[],
  localLabel: string,
): AnnualReportHostTarget[] {
  const result: AnnualReportHostTarget[] = [];
  const seen = new Set<string>();
  const localProvided = rawTargets.find((t) => t.hostId === LOCAL_ANNUAL_HOST_ID);
  result.push({
    hostId: LOCAL_ANNUAL_HOST_ID,
    label: localProvided?.label.trim() || localLabel,
  });
  seen.add(LOCAL_ANNUAL_HOST_ID);
  for (const target of rawTargets) {
    if (!target.hostId || seen.has(target.hostId)) continue;
    seen.add(target.hostId);
    result.push({
      hostId: target.hostId,
      label: target.label.trim() || target.hostId,
    });
  }
  return result;
}

/**
 * Coordinates local-first Annual Journal loading with automatic background scanning of remote
 * peers (SSH, Official Relay, Tailscale, LAN). Switching between machines never aborts an
 * in-flight background scan; clicking a ready peer switches instantly, while clicking a still-
 * scanning peer shows its live running state and transitions seamlessly once the scan completes.
 */
export function createAnnualReportMultiHostController(
  options: AnnualReportMultiHostOptions,
): AnnualReportMultiHostController {
  const { timeZone, localLabel, signal, request, getTargets, discoverTargets, onChange } = options;

  let disposed = false;
  let currentYear = new Date().getFullYear();
  let selectedScope = LOCAL_ANNUAL_HOST_ID;
  let knownTargets: AnnualReportHostTarget[] = normalizeTargets(getTargets(), localLabel);
  let discoveryController: AbortController | null = null;
  let discoveryStarted = false;
  const years = new Map<number, YearState>();
  const queuedRemotes: Array<{ year: number; hostId: string }> = [];

  function emitChange(): void {
    if (!disposed && !signal.aborted) onChange();
  }

  function ensureYearState(targetYear: number): YearState {
    let state = years.get(targetYear);
    if (!state) {
      state = {
        year: targetYear,
        slots: new Map(),
        localFirstSettled: false,
        backgroundStarted: false,
      };
      years.set(targetYear, state);
    }
    syncSlotsWithTargets(state);
    return state;
  }

  function syncSlotsWithTargets(state: YearState): void {
    for (const target of knownTargets) {
      const existing = state.slots.get(target.hostId);
      if (existing) {
        existing.label = target.label;
      } else {
        state.slots.set(target.hostId, {
          hostId: target.hostId,
          label: target.label,
          status: "idle",
          result: null,
          error: null,
          unsupported: false,
          pollAttempts: 0,
          pollTimer: undefined,
          controller: null,
          inFlight: false,
        });
      }
    }
  }

  function mergeTargets(nextTargets: readonly AnnualReportHostTarget[]): boolean {
    const combined = normalizeTargets([...knownTargets, ...nextTargets], localLabel);
    const changed =
      combined.length !== knownTargets.length ||
      combined.some(
        (item, index) =>
          item.hostId !== knownTargets[index]?.hostId || item.label !== knownTargets[index]?.label,
      );
    if (!changed) return false;
    knownTargets = combined;
    for (const state of years.values()) {
      syncSlotsWithTargets(state);
    }
    return true;
  }

  function clearSlotTimer(slot: InternalHostSlot): void {
    if (slot.pollTimer !== undefined) {
      window.clearTimeout(slot.pollTimer);
      slot.pollTimer = undefined;
    }
  }

  function activeRemoteScanCount(): number {
    let count = 0;
    for (const yearState of years.values()) {
      for (const slot of yearState.slots.values()) {
        if (slot.hostId !== LOCAL_ANNUAL_HOST_ID && slot.inFlight) count += 1;
      }
    }
    return count;
  }

  function enqueueRemoteScan(state: YearState, slot: InternalHostSlot, front = false): void {
    if (disposed || signal.aborted || slot.hostId === LOCAL_ANNUAL_HOST_ID) return;
    if (slot.inFlight) return;
    const existingIdx = queuedRemotes.findIndex(
      (item) => item.year === state.year && item.hostId === slot.hostId,
    );
    if (existingIdx !== -1) {
      if (front && existingIdx > 0) {
        const [entry] = queuedRemotes.splice(existingIdx, 1);
        queuedRemotes.unshift(entry!);
      }
      return;
    }
    const entry = { year: state.year, hostId: slot.hostId };
    if (front) queuedRemotes.unshift(entry);
    else queuedRemotes.push(entry);
  }

  function pumpRemoteQueue(): void {
    if (disposed || signal.aborted) return;
    let inFlight = activeRemoteScanCount();
    while (inFlight < MAX_REMOTE_CONCURRENCY && queuedRemotes.length > 0) {
      const next = queuedRemotes.shift()!;
      const targetState = years.get(next.year);
      const slot = targetState?.slots.get(next.hostId);
      if (!targetState || !slot || slot.hostId === LOCAL_ANNUAL_HOST_ID) continue;
      if (slot.inFlight || (slot.status !== "idle" && slot.status !== "error")) continue;
      inFlight += 1;
      void runHostScan(targetState, slot, false);
    }
  }

  function pumpBackgroundRemoteScans(state: YearState): void {
    if (disposed || signal.aborted) return;
    if (state.localFirstSettled) {
      state.backgroundStarted = true;
      for (const slot of state.slots.values()) {
        if (slot.hostId !== LOCAL_ANNUAL_HOST_ID && slot.status === "idle" && !slot.inFlight) {
          enqueueRemoteScan(state, slot);
        }
      }
    }
    pumpRemoteQueue();
  }

  async function runHostScan(
    state: YearState,
    slot: InternalHostSlot,
    isPoll: boolean,
  ): Promise<void> {
    if (disposed || signal.aborted) return;
    if (slot.inFlight && !isPoll) return;

    clearSlotTimer(slot);
    if (!isPoll) {
      slot.pollAttempts = 0;
      slot.error = null;
      slot.unsupported = false;
    }
    slot.status = "scanning";
    slot.inFlight = true;

    const controller = new AbortController();
    slot.controller = controller;
    const onParentAbort = (): void => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });

    if (!isPoll) emitChange();

    let finishedTerminal = false;
    try {
      const raw = await request(
        ANNUAL_REPORT_METHOD,
        { year: state.year, timeZone },
        slot.hostId,
        controller.signal,
      );
      if (disposed || controller.signal.aborted || signal.aborted) return;
      const parsed = annualReportResultSchema.parse(raw);
      slot.result = parsed;
      slot.error = null;
      slot.unsupported = false;

      if (slot.hostId === LOCAL_ANNUAL_HOST_ID && !state.localFirstSettled) {
        state.localFirstSettled = true;
      }

      const isRemote = slot.hostId !== LOCAL_ANNUAL_HOST_ID;
      const maxAttempts = isRemote ? MAX_REMOTE_POLL_ATTEMPTS : MAX_POLL_ATTEMPTS;
      if (parsed.reading.complete || slot.pollAttempts >= maxAttempts) {
        slot.status = "ready";
        slot.inFlight = false;
        finishedTerminal = true;
      } else {
        slot.status = "scanning";
        const delayMs = isRemote
          ? (REMOTE_POLL_BACKOFF_MS[
              Math.min(slot.pollAttempts, REMOTE_POLL_BACKOFF_MS.length - 1)
            ] ?? 8_000)
          : POLL_INTERVAL_MS;
        slot.pollAttempts += 1;
        slot.pollTimer = window.setTimeout(() => {
          slot.pollTimer = undefined;
          if (!disposed && !controller.signal.aborted && !signal.aborted) {
            void runHostScan(state, slot, true);
          }
        }, delayMs);
      }
      emitChange();
    } catch (error) {
      if (disposed || controller.signal.aborted || signal.aborted) return;
      slot.inFlight = false;
      finishedTerminal = true;
      slot.error = formatErrorMessage(error);
      slot.unsupported = slot.hostId !== LOCAL_ANNUAL_HOST_ID && isUnsupportedRemoteError(error);
      slot.status = "error";
      if (slot.hostId === LOCAL_ANNUAL_HOST_ID && !state.localFirstSettled) {
        state.localFirstSettled = true;
      }
      emitChange();
    } finally {
      signal.removeEventListener("abort", onParentAbort);
      if (slot.controller === controller) slot.controller = null;
      if (finishedTerminal) slot.inFlight = false;
      if (!disposed && !signal.aborted) {
        pumpBackgroundRemoteScans(state);
      }
    }
  }

  function startDiscoveryIfNeeded(): void {
    if (discoveryStarted || !discoverTargets || disposed || signal.aborted) return;
    discoveryStarted = true;
    const controller = new AbortController();
    discoveryController = controller;
    const onParentAbort = (): void => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = window.setTimeout(() => controller.abort(), DISCOVER_TIMEOUT_MS);

    void discoverTargets(controller.signal)
      .then((discovered) => {
        if (disposed || signal.aborted) return;
        const changed = mergeTargets(discovered);
        const activeState = years.get(currentYear);
        if (activeState) {
          syncSlotsWithTargets(activeState);
          if (activeState.localFirstSettled) {
            pumpBackgroundRemoteScans(activeState);
          }
        }
        if (changed) emitChange();
      })
      .catch(() => {
        // Discovery failure degrades cleanly to local-only without affecting local data.
      })
      .finally(() => {
        window.clearTimeout(timer);
        signal.removeEventListener("abort", onParentAbort);
        if (discoveryController === controller) discoveryController = null;
      });
  }

  function openYear(targetYear: number): void {
    if (disposed || signal.aborted) return;
    currentYear = targetYear;
    mergeTargets(getTargets());
    const state = ensureYearState(targetYear);

    startDiscoveryIfNeeded();

    const localSlot = state.slots.get(LOCAL_ANNUAL_HOST_ID)!;
    if (localSlot.status === "idle" || localSlot.status === "error") {
      void runHostScan(state, localSlot, false);
    } else if (state.localFirstSettled) {
      pumpBackgroundRemoteScans(state);
    }

    // If user currently selected a specific remote machine that is still idle/queued for the new
    // year, prioritize it in the shared remote queue alongside local without exceeding concurrency.
    if (selectedScope !== LOCAL_ANNUAL_HOST_ID && selectedScope !== ALL_ANNUAL_HOSTS_SCOPE) {
      const activeRemote = state.slots.get(selectedScope);
      if (activeRemote && activeRemote.status === "idle" && !activeRemote.inFlight) {
        enqueueRemoteScan(state, activeRemote, true);
        pumpRemoteQueue();
      }
    }

    emitChange();
  }

  function selectScope(scope: string): void {
    if (disposed || signal.aborted) return;
    selectedScope = scope;
    const state = ensureYearState(currentYear);

    if (scope === ALL_ANNUAL_HOSTS_SCOPE) {
      // User explicitly asked for all machines: enqueue any idle remotes under the shared budget.
      for (const slot of state.slots.values()) {
        if (slot.hostId === LOCAL_ANNUAL_HOST_ID) {
          if (slot.status === "idle" && !slot.inFlight) {
            void runHostScan(state, slot, false);
          }
        } else if (slot.status === "idle" && !slot.inFlight) {
          enqueueRemoteScan(state, slot);
        }
      }
      pumpRemoteQueue();
    } else if (scope === LOCAL_ANNUAL_HOST_ID) {
      const localSlot = state.slots.get(LOCAL_ANNUAL_HOST_ID);
      if (localSlot && localSlot.status === "idle" && !localSlot.inFlight) {
        void runHostScan(state, localSlot, false);
      }
    } else {
      const targetSlot = state.slots.get(scope);
      if (targetSlot && targetSlot.status === "idle" && !targetSlot.inFlight) {
        // Prioritize clicked remote machine at the front of the queue without exceeding budget.
        enqueueRemoteScan(state, targetSlot, true);
        pumpRemoteQueue();
      }
    }

    emitChange();
  }

  function retryActiveScope(): void {
    if (disposed || signal.aborted) return;
    const state = ensureYearState(currentYear);
    if (selectedScope === ALL_ANNUAL_HOSTS_SCOPE) {
      for (const slot of state.slots.values()) {
        if (slot.status !== "error" && slot.status !== "idle") continue;
        if (slot.hostId === LOCAL_ANNUAL_HOST_ID) {
          if (!slot.inFlight) void runHostScan(state, slot, false);
        } else {
          enqueueRemoteScan(state, slot);
        }
      }
      pumpRemoteQueue();
      return;
    }
    const targetSlot = state.slots.get(selectedScope);
    if (targetSlot && !targetSlot.inFlight) {
      if (targetSlot.hostId === LOCAL_ANNUAL_HOST_ID) {
        void runHostScan(state, targetSlot, false);
      } else {
        enqueueRemoteScan(state, targetSlot, true);
        pumpRemoteQueue();
      }
    }
  }

  function retryFailedRemotes(): void {
    if (disposed || signal.aborted) return;
    const state = ensureYearState(currentYear);
    for (const slot of state.slots.values()) {
      if (slot.hostId !== LOCAL_ANNUAL_HOST_ID && slot.status === "error" && !slot.inFlight) {
        enqueueRemoteScan(state, slot);
      }
    }
    pumpRemoteQueue();
  }

  function collectAvailableYears(
    state: YearState,
    activeReport: AnnualReportResult | null,
  ): number[] {
    const yearSet = new Set<number>([currentYear]);
    if (activeReport) {
      for (const y of activeReport.availableYears) yearSet.add(y);
    }
    for (const slot of state.slots.values()) {
      if (slot.result) {
        for (const y of slot.result.availableYears) yearSet.add(y);
      }
    }
    return [...yearSet].sort((a, b) => b - a);
  }

  function getView(): AnnualScopeView {
    const state = ensureYearState(currentYear);
    const orderedSlots: InternalHostSlot[] = [];
    for (const target of knownTargets) {
      const slot = state.slots.get(target.hostId);
      if (slot) orderedSlots.push(slot);
    }

    const remoteSlots = orderedSlots.filter((s) => s.hostId !== LOCAL_ANNUAL_HOST_ID);
    const readyRemoteCount = remoteSlots.filter((s) => s.status === "ready").length;
    const scanningRemoteCount = remoteSlots.filter(
      (s) => s.status === "scanning" || (state.localFirstSettled && s.status === "idle"),
    ).length;
    const failedRemoteLabels = remoteSlots.filter((s) => s.status === "error").map((s) => s.label);

    const hosts: AnnualHostSlotSnapshot[] = orderedSlots.map((slot) => ({
      hostId: slot.hostId,
      label: slot.label,
      status: slot.status,
      hasData: slot.result !== null,
      error: slot.error,
      unsupported: slot.unsupported,
    }));

    const buildReadyView = (
      mergedReport: AnnualReportResult,
      extra: {
        activeHostLabel: string;
        isRemoteScanning: boolean;
        isAllScanning: boolean;
        mergedReadyCount: number;
        mergedTotalCount: number;
        errorDetail?: string | null;
        errorUnsupported?: boolean;
      },
    ): AnnualScopeView => {
      const classification = classifyAnnualReport(mergedReport);
      const pages = buildAnnualPagePlan(mergedReport, classification);
      return {
        selectedScope,
        hosts,
        remoteCount: remoteSlots.length,
        readyRemoteCount,
        scanningRemoteCount,
        failedRemoteLabels,
        mode: "ready",
        report: mergedReport,
        classification,
        pages,
        availableYears: collectAvailableYears(state, mergedReport),
        activeHostLabel: extra.activeHostLabel,
        errorDetail: extra.errorDetail ?? null,
        errorUnsupported: extra.errorUnsupported ?? false,
        isRemoteScanning: extra.isRemoteScanning,
        isAllScanning: extra.isAllScanning,
        mergedReadyCount: extra.mergedReadyCount,
        mergedTotalCount: extra.mergedTotalCount,
      };
    };

    if (selectedScope === ALL_ANNUAL_HOSTS_SCOPE) {
      const entries: HostAnnualReportEntry[] = [];
      for (const slot of orderedSlots) {
        if (slot.result) {
          entries.push({ hostId: slot.hostId, label: slot.label, result: slot.result });
        }
      }
      const anyScanning = orderedSlots.some((s) => s.status === "scanning" || s.status === "idle");
      if (entries.length > 0) {
        const merged = mergeAnnualReports(entries);
        return buildReadyView(merged, {
          activeHostLabel: "",
          isRemoteScanning: false,
          isAllScanning: anyScanning,
          mergedReadyCount: entries.length,
          mergedTotalCount: orderedSlots.length,
        });
      }
      const firstError = orderedSlots.find((s) => s.error)?.error ?? null;
      return {
        selectedScope,
        hosts,
        remoteCount: remoteSlots.length,
        readyRemoteCount,
        scanningRemoteCount,
        failedRemoteLabels,
        mode: anyScanning ? "loading" : "error",
        report: null,
        classification: null,
        pages: [],
        availableYears: collectAvailableYears(state, null),
        activeHostLabel: "",
        errorDetail: anyScanning ? null : firstError,
        errorUnsupported: false,
        isRemoteScanning: false,
        isAllScanning: anyScanning,
        mergedReadyCount: 0,
        mergedTotalCount: orderedSlots.length,
      };
    }

    const activeSlot = state.slots.get(selectedScope) ?? state.slots.get(LOCAL_ANNUAL_HOST_ID)!;
    const isRemote = activeSlot.hostId !== LOCAL_ANNUAL_HOST_ID;

    if (activeSlot.result) {
      const wrapped = mergeAnnualReports([
        { hostId: activeSlot.hostId, label: activeSlot.label, result: activeSlot.result },
      ]);
      return buildReadyView(wrapped, {
        activeHostLabel: activeSlot.label,
        isRemoteScanning: isRemote && activeSlot.status === "scanning",
        isAllScanning: false,
        mergedReadyCount: 1,
        mergedTotalCount: 1,
        ...(activeSlot.status === "error"
          ? { errorDetail: activeSlot.error, errorUnsupported: activeSlot.unsupported }
          : {}),
      });
    }

    if (activeSlot.status === "error") {
      return {
        selectedScope,
        hosts,
        remoteCount: remoteSlots.length,
        readyRemoteCount,
        scanningRemoteCount,
        failedRemoteLabels,
        mode: "error",
        report: null,
        classification: null,
        pages: [],
        availableYears: collectAvailableYears(state, null),
        activeHostLabel: activeSlot.label,
        errorDetail: activeSlot.error,
        errorUnsupported: activeSlot.unsupported,
        isRemoteScanning: false,
        isAllScanning: false,
        mergedReadyCount: 0,
        mergedTotalCount: 1,
      };
    }

    return {
      selectedScope,
      hosts,
      remoteCount: remoteSlots.length,
      readyRemoteCount,
      scanningRemoteCount,
      failedRemoteLabels,
      mode: "loading",
      report: null,
      classification: null,
      pages: [],
      availableYears: collectAvailableYears(state, null),
      activeHostLabel: activeSlot.label,
      errorDetail: null,
      errorUnsupported: false,
      isRemoteScanning: isRemote,
      isAllScanning: false,
      mergedReadyCount: 0,
      mergedTotalCount: 1,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    discoveryController?.abort();
    discoveryController = null;
    for (const state of years.values()) {
      for (const slot of state.slots.values()) {
        clearSlotTimer(slot);
        slot.controller?.abort();
        slot.controller = null;
        slot.inFlight = false;
      }
    }
    years.clear();
    queuedRemotes.length = 0;
  }

  signal.addEventListener("abort", dispose, { once: true });

  return {
    getYear: () => currentYear,
    getSelectedScope: () => selectedScope,
    openYear,
    selectScope,
    retryActiveScope,
    retryFailedRemotes,
    getView,
    dispose,
  };
}

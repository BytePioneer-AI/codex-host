import {
  USAGE_STATISTICS_METHOD,
  USAGE_STATISTICS_RANGES,
  harnessPluginListResultSchema,
  usageStatisticsResultSchema,
  type UsageStatisticsParams,
  type UsageStatisticsRange,
  type UsageStatisticsResult,
  type UsageStatisticsSession,
} from "@codexhost/shared-contracts";

import { h } from "../dom.js";
import { createUsageModelLabelLookup } from "../usage/model-labels.js";
import {
  ALL_USAGE_HOSTS,
  LOCAL_USAGE_HOST_ID,
  createLatestKeyGuard,
  usageHostIds,
  usageHostOptions,
  type RendererUsageStatisticsHost,
  type RendererUsageStatisticsHostsProvider,
} from "../usage/usage-hosts.js";
import { mergeUsageStatistics } from "../usage/merge-hosts.js";
import {
  sameHostFailures,
  sameStringList,
  sameUsageData,
  sameUsageReading,
} from "../usage/snapshot-equal.js";
import { costWithCredits, indexUsageCredits, type UsageCreditsIndex } from "../usage/credits.js";
import {
  createHostLoadingStatus,
  createUsageColdLoadingView,
  createUsageSyncBar,
  type UsageColdLoadingView,
} from "../usage/loading.js";
import { summaryTiles } from "../usage/summary.js";
import type { ConsoleMessages } from "../messages.js";
import { createModelPricesDialog } from "../model-prices.js";
import { createUsageReceiptDialog } from "../receipt.js";
import { createRendererSettingsIcon } from "../../settings/icons.js";
import type {
  RendererSettingsPageDefinition,
  RendererSettingsPageMountContext,
} from "../../settings/core.js";
import {
  OTHERS_COLOR,
  SERIES_COLORS,
  hourlyChart,
  trendChart,
  type Bucket,
  type ChartPointer,
  type Series,
} from "../usage/charts.js";
import {
  ComboBox,
  attachSlidingIndicator,
  dataTable,
  focusKey,
  rebuildKeepingFocus,
  renderSegmentedInSlot,
  segmented,
  type Column,
  type TableState,
} from "../usage/controls.js";
import {
  MEASURES,
  addTotals,
  allUnpriced,
  asDate,
  baseName,
  cacheHitRate,
  cost,
  count as formatCount,
  datesBetween,
  emptyTotals,
  fill,
  inputWithoutCache,
  isoDate,
  measured,
  percent,
  projectNames,
  tokenCount as formatTokenCount,
  tokensWithoutCache,
  unmetered,
  type Measure,
  type Totals,
} from "../usage/format.js";

export type RendererUsageStatisticsRequest = (
  method: string,
  params: unknown,
  hostId: string,
  signal?: AbortSignal,
) => Promise<unknown>;

export type {
  RendererUsageStatisticsHost,
  RendererUsageStatisticsHostsProvider,
} from "../usage/usage-hosts.js";
type Granularity = "day" | "week" | "month";

type HostSlot =
  | { status: "pending" }
  | { status: "ready"; result: UsageStatisticsResult }
  | { status: "error"; message: string };

interface QuerySession {
  readonly requested: UsageStatisticsParams;
  readonly hostIds: readonly string[];
  readonly slots: Map<string, HostSlot>;
  hasPublished: boolean;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function sameNameMap(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

/** Console Host method that names the installed Harness plugins. */
const HARNESS_PLUGIN_LIST_METHOD = "codexhost/harness/plugins/list";
const POLL_MS = 2_000;
const FOLLOW_UP_DELAY_MS = 50;
/** Per-machine wait budget for usage reads; leaves model-price write timeouts untouched. */
const USAGE_READ_TIMEOUT_MS = 20_000;
/** Wait budget for one background host-list discovery check during polling. */
const HOST_DISCOVERY_TIMEOUT_MS = 10_000;
/** Filter key of the requests whose record names no Model or project; never a real value. */
const UNKNOWN = "\u0000unknown";
const OTHERS = "\u0000others";
/** Per-viewer view state: range, measure, filters and refresh survive leaving the page. */
const VIEW_STORAGE_KEY = "codexhost.console.usageStatistics.view.v2";

function usageViewStorageKey(): string {
  const g = (
    globalThis as {
      __CODEXHOST_RELAY_V2__?: { hostId?: unknown; getState?: () => { hostId?: unknown } };
    }
  ).__CODEXHOST_RELAY_V2__;
  if (typeof g !== "object" || g === null) return VIEW_STORAGE_KEY;
  let hostId = typeof g.hostId === "string" ? g.hostId.trim() : "";
  if (!hostId) {
    try {
      const fromState = g.getState?.()?.hostId;
      hostId = typeof fromState === "string" ? fromState.trim() : "";
    } catch {
      hostId = "";
    }
  }
  return hostId ? `${VIEW_STORAGE_KEY}:${encodeURIComponent(hostId)}` : VIEW_STORAGE_KEY;
}
const AUTO_REFRESH_CHOICES = [0, 30_000, 60_000, 300_000] as const;
const TABLE_LIMIT = 6;
const PROJECT_INITIAL_LIMIT = 10;
const PROJECT_BATCH_SIZE = 50;
const SESSION_LIMIT = 10;

interface View {
  hostId: string;
  range: UsageStatisticsRange;
  measure: Measure;
  granularity: Granularity | null;
  harness: string;
  model: string;
  project: string;
  autoRefreshMs: number;
}

function readView(): Partial<View> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(usageViewStorageKey()) ?? "null");
    if (!value || typeof value !== "object") return {};
    const view = value as Record<string, unknown>;
    const text = (name: string): string | undefined =>
      typeof view[name] === "string" ? (view[name] as string) : undefined;
    const range = text("range") as UsageStatisticsRange | undefined;
    const measure = text("measure") as Measure | undefined;
    const granularity = text("granularity");
    const hostId = text("hostId");
    const harness = text("harness");
    const model = text("model");
    const project = text("project");
    const auto = Number(view.autoRefreshMs);
    return {
      ...(range && USAGE_STATISTICS_RANGES.includes(range) ? { range } : {}),
      ...(measure && MEASURES.includes(measure) ? { measure } : {}),
      ...(granularity === "day" || granularity === "week" || granularity === "month"
        ? { granularity }
        : {}),
      ...(hostId !== undefined && hostId.length > 0 ? { hostId } : {}),
      ...(harness !== undefined ? { harness } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(project !== undefined ? { project } : {}),
      ...((AUTO_REFRESH_CHOICES as readonly number[]).includes(auto)
        ? { autoRefreshMs: auto }
        : {}),
    };
  } catch {
    return {};
  }
}

function writeView(view: View): void {
  try {
    window.localStorage.setItem(usageViewStorageKey(), JSON.stringify(view));
  } catch {
    // Storage may be unavailable; the view then starts from defaults next time.
  }
}

/** Filter key to request value: "" is every value, UNKNOWN is the requests naming none. */
function filterValue(key: string): string | null | undefined {
  return key === "" ? undefined : key === UNKNOWN ? null : key;
}

function keyOf(value: string | null): string {
  return value ?? UNKNOWN;
}

/** The totals kept under `key`, created empty on first use. */
function slot<K>(map: Map<K, Totals>, key: K): Totals {
  let totals = map.get(key);
  if (!totals) {
    totals = emptyTotals();
    map.set(key, totals);
  }
  return totals;
}

/** The Monday on or before `date`. */
function weekStart(date: string): string {
  const day = asDate(date);
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return isoDate(day);
}

/** Today's YYYY-MM-DD date in the viewer's time zone for marking the in-progress trend bar. */
function todayInTimeZone(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone,
    }).formatToParts(new Date());
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    const day = parts.find((part) => part.type === "day")?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Fall back to local clock date if the time zone is unavailable.
  }
  return isoDate(new Date());
}

/**
 * Machine-wide usage of one Host: every native session of the Harnesses that expose local usage,
 * at the public price by Model ID. The Host aggregates for the chosen range and filters; the page
 * renders the facets, lets any row, legend entry or day narrow the view, and keeps its controls,
 * focus and hover across refreshes. The overview includes cache in its total, with input, output
 * and cache beneath it; the trend and rankings retain the non-cache measure.
 *
 * Statistics belong to the machine that produced them, so the page reads exactly one Host and
 * offers a selector when the embedding entry can reach more than the local one. Harness, Model,
 * project and day filters are dropped on a switch: they name values of the previous machine.
 */
export function createUsageStatisticsPage(
  consoleMessages: ConsoleMessages,
  request: RendererUsageStatisticsRequest,
  pageLocale?: string,
  usageHosts?: RendererUsageStatisticsHostsProvider,
): RendererSettingsPageDefinition {
  const messages = consoleMessages.usageStatistics;
  return Object.freeze({
    id: "usage-statistics",
    label: messages.label,
    icon: "dashboard" as const,
    mount(context: RendererSettingsPageMountContext) {
      const mountController = new AbortController();
      const onContextAbort = (): void => mountController.abort();
      if (context.signal.aborted) {
        mountController.abort();
      } else {
        context.signal.addEventListener("abort", onContextAbort, { once: true });
      }
      const document = context.content.ownerDocument;
      const locale = pageLocale ?? (document.documentElement.lang || "en");
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const count = (value: number): string => formatCount(value, locale);
      const tokenCount = (totals: Totals, value: number): string =>
        formatTokenCount(totals, value, locale);
      const saved = readView();
      const view: View = {
        hostId: saved.hostId ?? LOCAL_USAGE_HOST_ID,
        range: saved.range ?? "30d",
        measure: saved.measure ?? "cost",
        granularity: saved.granularity ?? null,
        harness: saved.harness ?? "",
        model: saved.model ?? "",
        project: saved.project ?? "",
        autoRefreshMs: saved.autoRefreshMs ?? 0,
      };
      let date: string | null = null;
      let unpricedOnly = false;
      let breakdownTab: "model" | "harness" | "project" = "model";
      let sessionsTab: "sessions" | "recent" = "sessions";
      let result: UsageStatisticsResult | null = null;
      let error: string | null = null;
      /** Machines the combined view could not read; the figures cover the others. */
      let hostFailures: readonly { hostId: string; message: string }[] = [];
      /** Machines still answering in the current multi-host query generation. */
      let pendingHostIds: readonly string[] = [];
      let loadedAt = 0;
      let autoRefreshTimer: number | undefined;
      let activeSession: QuerySession | null = null;
      const tables: Record<"harness" | "model" | "project" | "sessions" | "recent", TableState> = {
        harness: { sort: "share", descending: true, expanded: false },
        model: { sort: "share", descending: true, expanded: false },
        project: {
          sort: "share",
          descending: true,
          expanded: false,
          visibleLimit: PROJECT_INITIAL_LIMIT,
        },
        sessions: { sort: "measure", descending: true, expanded: false },
        recent: { sort: "last", descending: true, expanded: false },
      };
      let projectLimitDirty = false;
      const resetProjectLimit = (): void => {
        if (tables.project.expanded || tables.project.visibleLimit !== PROJECT_INITIAL_LIMIT) {
          tables.project = {
            ...tables.project,
            expanded: false,
            visibleLimit: PROJECT_INITIAL_LIMIT,
          };
          projectLimitDirty = true;
        }
      };
      const pointer: ChartPointer = { index: -1, x: 0 };
      const names = new Map<string, string>();
      const hostPluginNames = new Map<string, readonly { id: string; name: string }[]>();
      const inflightPluginReads = new Map<
        string,
        Promise<readonly { id: string; name: string }[]>
      >();
      let copiedSession: string | null = null;

      const save = (): void => writeView(view);
      const harnessName = (id: string): string => names.get(id) ?? id;
      let modelLabelLookup: (model: string, harness?: string) => string = (model) => model;
      let creditsIndex: UsageCreditsIndex = { byHarness: new Map(), byModel: new Map() };
      const modelName = (key: string, harness = view.harness): string =>
        key === UNKNOWN ? messages.unknownModel : modelLabelLookup(key, harness);
      let projectLabel = new Map<string, string>();
      const projectName = (key: string): string =>
        key === UNKNOWN ? messages.unknownProject : (projectLabel.get(key) ?? baseName(key));
      const prepareResultIndexes = (data: UsageStatisticsResult): void => {
        projectLabel = projectNames(
          data.options.projects.filter((project): project is string => project !== null),
        );
        modelLabelLookup = createUsageModelLabelLookup(data.modelLabels);
        creditsIndex = indexUsageCredits(data.credits);
      };
      const measureLabel = (measure: Measure): string =>
        measure === "cost" ? messages.cost : messages.tokens;
      const dateFormat = (options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat(locale, { ...options, timeZone });
      const shortDate = dateFormat({ month: "short", day: "numeric" });
      const longDate = dateFormat({
        year: "numeric",
        month: "short",
        day: "numeric",
        weekday: "short",
      });
      const monthShort = dateFormat({ month: "short" });
      const monthLong = dateFormat({ year: "numeric", month: "long" });
      const dateTime = dateFormat({
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

      // Prices are per machine too: the dialog edits the selected Host's own price table, so the
      // combined view, which has no single price table, offers no price actions.
      const prices = createModelPricesDialog(
        document,
        consoleMessages,
        (method, params) => request(method, params, view.hostId),
        mountController.signal,
        load,
      );
      const receiptDialog = createUsageReceiptDialog(document, messages, mountController.signal);

      // --- Machine selector: each Host aggregates only its own machine ---------------------------
      /** Machines offered by the embedding entry; absent when it can reach only the local Host. */
      let offeredHosts: readonly RendererUsageStatisticsHost[] | undefined = usageHosts
        ? []
        : undefined;
      const hostCombo = new ComboBox(document, {
        label: messages.host,
        searchLabel: messages.search,
        emptyLabel: messages.noMatches,
        signal: mountController.signal,
        searchable: false,
        display: (option) => `${messages.host} · ${option.label}`,
        onChange: (key) => {
          if (key === view.hostId) return;
          view.hostId = key;
          // Harness, Model, project and day name values of the machine they were read from.
          view.harness = "";
          view.model = "";
          view.project = "";
          date = null;
          unpricedOnly = false;
          result = null;
          error = null;
          hostFailures = [];
          pendingHostIds = [];
          loadedAt = 0;
          resetProjectLimit();
          // The previous machine's Harness names must not label the new machine's numbers.
          names.clear();
          save();
          hostOptions();
          render();
          void refreshHarnessNames(false);
          load();
        },
      });
      const hostLabels = { local: messages.localHost, all: messages.allHosts };
      const hostName = (hostId: string): string =>
        usageHostOptions(offeredHosts, hostLabels, view.hostId).find(
          (option) => option.key === hostId,
        )?.label ?? hostId;
      const hostOptions = (): void => {
        const options = usageHostOptions(offeredHosts, hostLabels, view.hostId);
        // One machine is not a choice: the console, and a Desktop without remote Hosts, stay clean.
        hostCombo.element.hidden = options.length < 2;
        hostCombo.update(options, view.hostId, view.hostId !== LOCAL_USAGE_HOST_ID);
      };
      /** The combined view waits until its machine list has been read. */
      let awaitingHosts = usageHosts !== undefined && view.hostId === ALL_USAGE_HOSTS;
      let hostsFailed = false;
      let hostsGeneration = 0;
      const offerHosts = (options: { loadAfter?: boolean; forceNames?: boolean } = {}): void => {
        if (mountController.signal.aborted) return;
        const loadAfter = options.loadAfter ?? true;
        const forceNames = options.forceNames ?? false;
        if (!usageHosts) {
          if (forceNames) void refreshHarnessNames(true);
          if (loadAfter) load();
          return;
        }
        const generation = ++hostsGeneration;
        void usageHosts().then(
          (hosts) => {
            if (mountController.signal.aborted || generation !== hostsGeneration) return;
            const before = usageHostIds(offeredHosts, view.hostId).join("\n");
            offeredHosts = hosts;
            hostsFailed = false;
            awaitingHosts = false;
            hostOptions();
            const after = usageHostIds(offeredHosts, view.hostId).join("\n");
            if (after !== before) resetProjectLimit();
            if (forceNames || after !== before) {
              void refreshHarnessNames(forceNames);
            }
            if (loadAfter || after !== before) load();
          },
          () => {
            if (mountController.signal.aborted || generation !== hostsGeneration) return;
            hostsFailed = true;
            awaitingHosts = false;
            if (loadAfter || view.hostId === ALL_USAGE_HOSTS) load();
          },
        );
      };
      hostOptions();

      // --- Persistent header and filter bar ----------------------------------------------------
      const updated = h(document, "span", { className: "console-muted console-usage-updated" });
      const refresh = h(
        document,
        "button",
        {
          type: "button",
          className: "console-usage-icon-button",
          title: messages.refresh,
          "aria-label": messages.refresh,
        },
        createRendererSettingsIcon("refresh", 16),
      );
      refresh.addEventListener("click", () => {
        // A remote Host appears when its connection does; refresh also re-offers the machines.
        offerHosts({ loadAfter: true, forceNames: true });
      });
      const auto = new ComboBox(document, {
        label: messages.autoRefresh,
        searchLabel: messages.search,
        emptyLabel: messages.noMatches,
        signal: mountController.signal,
        searchable: false,
        display: (option) => `${messages.autoRefresh} · ${option.label}`,
        onChange: (key) => {
          view.autoRefreshMs = Number(key) || 0;
          save();
          schedule();
          autoOptions();
        },
      });
      // "" is off, so the button is highlighted only while refreshing on its own.
      const autoOptions = (): void =>
        auto.update(
          AUTO_REFRESH_CHOICES.map((choice) => ({
            key: choice === 0 ? "" : String(choice),
            label:
              choice === 0
                ? messages.autoOff
                : choice < 60_000
                  ? fill(messages.everySeconds, { count: choice / 1_000 })
                  : fill(messages.everyMinutes, { count: choice / 60_000 }),
          })),
          view.autoRefreshMs === 0 ? "" : String(view.autoRefreshMs),
        );
      autoOptions();
      const receiptButton = h(
        document,
        "button",
        {
          type: "button",
          className: "console-usage-receipt-trigger",
          "data-usage-receipt-trigger": "period",
          disabled: true,
        },
        createRendererSettingsIcon("receipt", 14),
        h(document, "span", {}, messages.receipt.trigger),
      );
      function canOpenPeriodReceipt(): boolean {
        return (
          result !== null &&
          result.totals.requests > 0 &&
          result.reading.complete &&
          activeSession !== null &&
          activeSession.hasPublished &&
          pendingHostIds.length === 0
        );
      }
      receiptButton.addEventListener("click", () => {
        if (!canOpenPeriodReceipt() || !result) return;
        receiptDialog.openPeriod({
          result,
          locale,
          timeZone,
          hostLabel: hostCombo.element.hidden ? null : hostName(view.hostId),
          harnessName,
          modelName,
          projectName,
          creditsIndex,
        });
      });
      function updateReceiptState(): void {
        receiptButton.disabled = !canOpenPeriodReceipt();
      }
      const header = h(
        document,
        "div",
        { className: "console-usage-header" },
        h(document, "h1", { className: "settings-section-label" }, messages.label),
        h(
          document,
          "div",
          { className: "console-usage-toolbar" },
          hostCombo.element,
          updated,
          refresh,
          auto.element,
          receiptButton,
        ),
      );

      const modelCombo = new ComboBox(document, {
        label: messages.filterModel,
        searchLabel: messages.search,
        emptyLabel: messages.noMatches,
        signal: mountController.signal,
        onChange: (key) => {
          view.model = key;
          changed();
        },
      });
      modelCombo.element.dataset.filterCombo = "model";
      const projectCombo = new ComboBox(document, {
        label: messages.filterProject,
        searchLabel: messages.search,
        emptyLabel: messages.noMatches,
        signal: mountController.signal,
        onChange: (key) => {
          view.project = key;
          changed();
        },
      });
      projectCombo.element.dataset.filterCombo = "project";
      const rangeSlot = h(document, "div", { className: "console-usage-slot" });
      const harnessSlot = h(document, "div", { className: "console-usage-harness-row" });
      const chipSlot = h(document, "div", { className: "console-usage-chips" });
      const filters = h(
        document,
        "div",
        { className: "console-usage-filter-stack" },
        h(
          document,
          "div",
          { className: "console-usage-filters" },
          rangeSlot,
          h(
            document,
            "div",
            { className: "console-usage-filter-combos" },
            modelCombo.element,
            projectCombo.element,
          ),
        ),
        harnessSlot,
        chipSlot,
      );
      const hostStatusSlot = h(document, "div", { className: "console-usage-slot" });
      const syncBarSlot = h(document, "div", { className: "console-usage-slot" });
      const failureNoticeSlot = h(document, "div", { className: "console-usage-slot" });
      const notices = h(
        document,
        "div",
        { className: "console-usage-notices" },
        hostStatusSlot,
        syncBarSlot,
        failureNoticeSlot,
      );
      const syncBar = createUsageSyncBar(document, messages);
      let coldLoading: UsageColdLoadingView | null = null;
      const body = h(document, "div", { className: "console-usage" });
      const summarySlot = h(document, "div", { className: "console-usage-slot" });
      const trendSlot = h(document, "div", { className: "console-usage-slot" });
      const heroCard = h(
        document,
        "section",
        { className: "console-usage-card", "data-usage-zone": "hero" },
        summarySlot,
        trendSlot,
      );
      const breakdownSlot = h(document, "div", { className: "console-usage-slot" });
      const hourlyPanelSlot = h(document, "div", { className: "console-usage-slot" });
      const sessionsSlot = h(document, "div", { className: "console-usage-slot" });
      let hasDashboardLayout = false;
      let trendController: AbortController | null = null;
      let hourlyController: AbortController | null = null;
      let breakdownController: AbortController | null = null;
      let sessionsController: AbortController | null = null;
      let harnessController: AbortController | null = null;

      function createChartSignal(previous: AbortController | null): AbortController {
        previous?.abort();
        const controller = new AbortController();
        if (mountController.signal.aborted) controller.abort();
        return controller;
      }

      function abortHarnessController(): void {
        harnessController?.abort();
        harnessController = null;
      }

      function abortChartControllers(): void {
        trendController?.abort();
        trendController = null;
        hourlyController?.abort();
        hourlyController = null;
        breakdownController?.abort();
        breakdownController = null;
        sessionsController?.abort();
        sessionsController = null;
      }
      mountController.signal.addEventListener(
        "abort",
        () => {
          abortChartControllers();
          abortHarnessController();
        },
        { once: true },
      );

      /** A filter changed: reflect selection immediately, keep previous data dimmed, then fetch. */
      function changed(): void {
        save();
        resetProjectLimit();
        renderRangeControl();
        if (result) renderFilters(result);
        load();
      }

      function toggleFilter(field: "harness" | "model" | "project", key: string): void {
        view[field] = view[field] === key ? "" : key;
        changed();
      }

      function selectDate(next: string | null): void {
        date = next;
        resetProjectLimit();
        if (result) renderFilters(result);
        load();
      }

      function setCopiedSession(id: string): void {
        copiedSession = id;
        for (const button of sessionsSlot.querySelectorAll<HTMLButtonElement>(
          "[data-copy-session]",
        )) {
          button.textContent =
            button.dataset.copySession === id ? messages.copied : (button.dataset.copyLabel ?? "");
        }
      }

      function updatedText(): void {
        if (!loadedAt) {
          updated.textContent = "";
          return;
        }
        const seconds = Math.max(0, Math.round((Date.now() - loadedAt) / 1_000));
        updated.textContent = fill(messages.updated, {
          time:
            seconds < 5
              ? messages.justNow
              : seconds < 60
                ? fill(messages.secondsAgo, { count: seconds })
                : fill(messages.minutesAgo, { count: Math.floor(seconds / 60) }),
        });
      }
      const clock = window.setInterval(updatedText, 5_000);

      // --- Rendering -----------------------------------------------------------------------------
      function renderRangeControl(): void {
        renderSegmentedInSlot(
          rangeSlot,
          document,
          messages.label,
          USAGE_STATISTICS_RANGES.map((value) => ({ value, label: messages.ranges[value] })),
          view.range,
          (value) => {
            view.range = value;
            changed();
          },
          "range",
          mountController.signal,
        );
      }

      function ensureDashboardLayout(): void {
        if (hasDashboardLayout) return;
        hasDashboardLayout = true;
        body.replaceChildren(heroCard, breakdownSlot, hourlyPanelSlot, sessionsSlot);
      }

      function renderSummaryPanel(data: UsageStatisticsResult): void {
        const singleDay = data.filters.date !== null || data.range === "today";
        let dayCount = 1;
        if (!singleDay) {
          const first = data.from ?? data.daily[0]?.date ?? data.to;
          dayCount = datesBetween(first, data.to).length;
        }
        rebuildKeepingFocus(summarySlot, [
          summaryTiles(document, data.totals, messages, locale, { dayCount }),
        ]);
      }

      function renderTrendPanel(data: UsageStatisticsResult): void {
        if (data.range === "today") {
          trendController?.abort();
          trendController = null;
          rebuildKeepingFocus(trendSlot, []);
          return;
        }
        trendController = createChartSignal(trendController);
        rebuildKeepingFocus(trendSlot, [trendPanel(data, trendController.signal)]);
      }

      function renderBreakdownPanel(data: UsageStatisticsResult): void {
        breakdownController = createChartSignal(breakdownController);
        rebuildKeepingFocus(breakdownSlot, [breakdownPanel(data, breakdownController.signal)]);
      }

      function renderHourlyPanel(data: UsageStatisticsResult): void {
        hourlyController = createChartSignal(hourlyController);
        rebuildKeepingFocus(hourlyPanelSlot, [hourlyPanel(data, hourlyController.signal)]);
      }

      function renderSessionsPanel(data: UsageStatisticsResult): void {
        sessionsController = createChartSignal(sessionsController);
        rebuildKeepingFocus(sessionsSlot, [mergedSessionsPanel(data, sessionsController.signal)]);
      }

      function renderMeasureDependentPanels(data: UsageStatisticsResult): void {
        if (!hasDashboardLayout) return;
        renderTrendPanel(data);
        renderBreakdownPanel(data);
        renderHourlyPanel(data);
        renderSessionsPanel(data);
      }

      function showColdLoading(
        reading: UsageStatisticsResult["reading"] | null,
        delayReveal: boolean,
      ): void {
        coldLoading ??= createUsageColdLoadingView(document, messages, locale);
        coldLoading.update({ reading, range: view.range, delayReveal });
        if (body.childNodes.length !== 1 || body.firstChild !== coldLoading.element) {
          body.replaceChildren(coldLoading.element);
        }
      }

      function renderBody(data: UsageStatisticsResult): void {
        projectLimitDirty = false;
        if (data.totals.requests === 0) {
          abortChartControllers();
          hasDashboardLayout = false;
          // While the first read or remote hosts are still in flight, show live indexing progress.
          if (!data.reading.complete || pendingHostIds.length > 0) {
            showColdLoading(data.reading.complete ? null : data.reading, false);
            return;
          }
          rebuildKeepingFocus(body, [
            h(document, "p", { className: "console-muted" }, messages.empty),
          ]);
          return;
        }
        ensureDashboardLayout();
        renderSummaryPanel(data);
        renderTrendPanel(data);
        renderBreakdownPanel(data);
        renderHourlyPanel(data);
        renderSessionsPanel(data);
      }

      function render(): void {
        renderRangeControl();
        updatedText();
        updateReceiptState();
        if (!result) {
          abortChartControllers();
          abortHarnessController();
          hasDashboardLayout = false;
          body.classList.remove("is-pending");
          rebuildKeepingFocus(harnessSlot, []);
          harnessSlot.hidden = true;
          rebuildKeepingFocus(chipSlot, []);
          chipSlot.hidden = true;
          modelCombo.element.hidden = true;
          projectCombo.element.hidden = true;
          hostStatusSlot.replaceChildren();
          syncBarSlot.replaceChildren();
          failureNoticeSlot.replaceChildren();
          if (error) {
            body.replaceChildren(
              h(document, "p", { className: "console-muted", role: "alert" }, error),
            );
            return;
          }
          showColdLoading(null, true);
          return;
        }
        const data = result;
        prepareResultIndexes(data);
        renderFilters(data);
        renderNotices(data);
        renderBody(data);
      }

      function renderFilters(data: UsageStatisticsResult): void {
        const harnesses = [...data.options.harnesses];
        if (view.harness && !harnesses.includes(view.harness)) harnesses.push(view.harness);
        if (harnesses.length > 0) {
          harnessSlot.hidden = false;
          renderSegmentedInSlot(
            harnessSlot,
            document,
            messages.filterHarness,
            [
              { value: "", label: messages.allHarnesses },
              ...harnesses.map((id) => ({ value: id, label: harnessName(id) })),
            ],
            view.harness,
            (value) => {
              view.harness = value;
              changed();
            },
            "harness",
            () => {
              harnessController = createChartSignal(harnessController);
              return harnessController.signal;
            },
          );
        } else {
          abortHarnessController();
          rebuildKeepingFocus(harnessSlot, []);
          harnessSlot.hidden = true;
        }
        const modelKeys = data.options.models.map(keyOf);
        if (view.model && !modelKeys.includes(view.model)) modelKeys.unshift(view.model);
        modelCombo.element.hidden = false;
        modelCombo.update(
          [
            { key: "", label: messages.allModels },
            ...modelKeys.map((key) => ({ key, label: modelName(key) })),
          ],
          view.model,
        );
        const projectKeys = data.options.projects.map(keyOf);
        if (view.project && !projectKeys.includes(view.project)) projectKeys.unshift(view.project);
        projectCombo.element.hidden = false;
        projectCombo.update(
          [
            { key: "", label: messages.allProjects },
            ...projectKeys.map((key) => ({
              key,
              label: projectName(key),
              ...(key === UNKNOWN ? {} : { detail: key }),
            })),
          ],
          view.project,
        );
        const chips: Node[] = [];
        const addChip = (key: string, label: string, title: string, onRemove: () => void): void => {
          const chip = focusKey(
            h(
              document,
              "button",
              {
                type: "button",
                className: "console-usage-filter-chip",
                "data-active-chip": key,
                title,
              },
              h(document, "span", { className: "console-usage-filter-chip__label" }, label),
              h(
                document,
                "span",
                { className: "console-usage-filter-chip__x", "aria-hidden": "true" },
                "✕",
              ),
            ),
            `chip:${key}`,
          );
          chip.addEventListener("click", onRemove);
          chips.push(chip);
        };
        if (view.harness) {
          addChip("harness", harnessName(view.harness), messages.clearFilter, () => {
            view.harness = "";
            changed();
          });
        }
        if (view.model) {
          addChip("model", modelName(view.model), messages.clearFilter, () => {
            view.model = "";
            changed();
          });
        }
        if (view.project) {
          addChip("project", projectName(view.project), messages.clearFilter, () => {
            view.project = "";
            changed();
          });
        }
        if (date) {
          addChip("date", longDate.format(asDate(date)), messages.clearDay, () => selectDate(null));
        }
        if (chips.length > 0) {
          const clear = focusKey(
            h(
              document,
              "button",
              { type: "button", className: "console-usage-clear-filters" },
              messages.clearFilters,
            ),
            "chip:clear",
          );
          clear.addEventListener("click", () => {
            view.harness = "";
            view.model = "";
            view.project = "";
            date = null;
            changed();
          });
          chips.push(clear);
        }
        rebuildKeepingFocus(chipSlot, chips);
        chipSlot.hidden = chips.length === 0;
      }

      function renderNotices(data: UsageStatisticsResult): void {
        hostStatusSlot.replaceChildren(
          ...(pendingHostIds.length > 0
            ? [
                createHostLoadingStatus(
                  document,
                  fill(messages.hostLoading, {
                    hosts: pendingHostIds.map(hostName).join(", "),
                  }),
                ),
              ]
            : []),
        );
        // Cold-start indexing progress lives in the main indexing card; warm incremental sync
        // stays as a compact progress strip above the live dashboard without hiding charts.
        if (!data.reading.complete && data.totals.requests > 0) {
          syncBar.update(data.reading);
          if (syncBarSlot.childNodes.length !== 1 || syncBarSlot.firstChild !== syncBar.element) {
            syncBarSlot.replaceChildren(syncBar.element);
          }
        } else if (syncBarSlot.childNodes.length > 0) {
          syncBarSlot.replaceChildren();
        }
        failureNoticeSlot.replaceChildren(
          ...hostFailures.map((failure) =>
            h(
              document,
              "div",
              { className: "console-notice", role: "alert" },
              createRendererSettingsIcon("alert", 16),
              h(
                document,
                "span",
                {},
                fill(messages.hostFailed, {
                  host: hostName(failure.hostId),
                  message: failure.message,
                }),
              ),
            ),
          ),
          ...data.failures.map((failure) =>
            h(
              document,
              "div",
              { className: "console-notice", role: "alert" },
              createRendererSettingsIcon("alert", 16),
              h(
                document,
                "span",
                {},
                fill(messages.failed, {
                  harness: harnessName(failure.harness),
                  message: failure.message,
                }),
              ),
            ),
          ),
        );
      }

      function trendPanel(data: UsageStatisticsResult, signal: AbortSignal): HTMLElement {
        const first = data.from ?? data.daily[0]?.date ?? data.to;
        const dates = datesBetween(first, data.to);
        const granularity: Granularity =
          view.granularity ??
          (dates.length <= 120 ? "day" : dates.length <= 730 ? "week" : "month");
        // Series: the largest Harnesses by the measure over the range, the rest as "Others".
        const byHarness = new Map<string, Totals>();
        for (const row of data.daily) addTotals(slot(byHarness, row.harness), row);
        const ranked = [...byHarness]
          .sort(
            ([, left], [, right]) =>
              measured(right, view.measure) - measured(left, view.measure) ||
              tokensWithoutCache(right) - tokensWithoutCache(left),
          )
          .map(([id]) => id);
        const stacked = ranked.length > 1;
        const named =
          ranked.length > SERIES_COLORS.length ? ranked.slice(0, SERIES_COLORS.length - 1) : ranked;
        const seriesOf = (harness: string): string =>
          !stacked ? "all" : named.includes(harness) ? harness : OTHERS;
        const othersTotals = emptyTotals();
        for (const id of ranked) {
          if (!named.includes(id)) {
            const itemTotals = byHarness.get(id);
            if (itemTotals) addTotals(othersTotals, itemTotals);
          }
        }
        const seriesValue = (totals: Totals): string =>
          view.measure === "cost" ? cost(totals) : tokenCount(totals, measured(totals, "tokens"));
        const series: Series[] = stacked
          ? [
              ...named.map((id, index) => ({
                key: id,
                label: harnessName(id),
                color: SERIES_COLORS[index] ?? OTHERS_COLOR,
                valueText: seriesValue(byHarness.get(id) ?? emptyTotals()),
                active: view.harness === id,
              })),
              ...(ranked.length > named.length
                ? [
                    {
                      key: OTHERS,
                      label: messages.others,
                      color: OTHERS_COLOR,
                      valueText: seriesValue(othersTotals),
                    },
                  ]
                : []),
            ]
          : [
              {
                key: "all",
                label: ranked[0] ? harnessName(ranked[0]) : "",
                color: SERIES_COLORS[0] ?? OTHERS_COLOR,
                ...(ranked[0]
                  ? { valueText: seriesValue(byHarness.get(ranked[0]) ?? emptyTotals()) }
                  : {}),
              },
            ];

        const bucketKey = (day: string): string =>
          granularity === "day"
            ? day
            : granularity === "week"
              ? weekStart(day)
              : `${day.slice(0, 7)}-01`;
        const todayKey = bucketKey(todayInTimeZone(timeZone));
        const buckets = new Map<string, Bucket>();
        for (const day of dates) {
          const key = bucketKey(day);
          if (buckets.has(key)) continue;
          const start = asDate(key);
          let short = shortDate.format(start);
          let long = longDate.format(start);
          if (granularity === "week") {
            const end = asDate(key);
            end.setDate(end.getDate() + 6);
            long = `${shortDate.format(start)} – ${shortDate.format(end)}`;
          } else if (granularity === "month") {
            short = monthShort.format(start);
            long = monthLong.format(start);
          }
          buckets.set(key, { key, short, long, totals: emptyTotals(), series: new Map() });
        }
        for (const row of data.daily) {
          const bucket = buckets.get(bucketKey(row.date));
          if (!bucket) continue;
          addTotals(bucket.totals, row);
          addTotals(slot(bucket.series, seriesOf(row.harness)), row);
        }
        const controls = h(
          document,
          "div",
          { className: "console-usage-panel-controls" },
          segmented(
            document,
            messages.trend,
            MEASURES.map((value) => ({ value, label: measureLabel(value) })),
            view.measure,
            (value) => {
              view.measure = value;
              save();
              if (result) renderMeasureDependentPanels(result);
            },
            "measure",
            signal,
          ),
          dates.length > 14
            ? segmented(
                document,
                messages.trend,
                (["day", "week", "month"] as const).map((value) => ({
                  value,
                  label: messages.granularity[value],
                })),
                granularity,
                (value) => {
                  view.granularity = value;
                  pointer.index = -1;
                  save();
                  if (result) renderTrendPanel(result);
                },
                "granularity",
                signal,
              )
            : null,
        );
        return h(
          document,
          "div",
          { className: "console-usage-hero__trend", "data-usage-zone": "trend" },
          h(
            document,
            "div",
            { className: "console-usage-card__header is-inset" },
            h(document, "h2", { className: "console-usage-card__title" }, messages.trend),
            controls,
          ),
          h(
            document,
            "div",
            { className: "console-usage-card__body" },
            trendChart(document, {
              key: "trend",
              locale,
              buckets: [...buckets.values()],
              series,
              measure: view.measure,
              todayKey,
              labels: {
                cost: messages.cost,
                tokens: messages.tokens,
                hint: messages.chartHint,
                todayPartial: messages.todayPartial,
              },
              selected: granularity === "day" ? date : null,
              ...(granularity === "day" && dates.length > 1 ? { onSelect: selectDate } : {}),
              ...(stacked
                ? {
                    onSeries: (key: string) => {
                      if (key !== OTHERS) toggleFilter("harness", key);
                    },
                  }
                : {}),
              pointer,
              signal,
            }),
          ),
        );
      }

      function share(totals: Totals, whole: number): Node | string {
        if (unmetered(totals)) return "—";
        if (view.measure === "cost" && allUnpriced(totals)) {
          return h(
            document,
            "span",
            { className: "console-badge is-warn" },
            messages.unpricedBadge,
          );
        }
        if (!(whole > 0)) return "—";
        const value = measured(totals, view.measure) / whole;
        const bar = h(document, "span", { className: "console-usage-share__fill" });
        bar.style.width = `${Math.max(value * 100, value > 0 ? 1.5 : 0)}%`;
        return h(
          document,
          "span",
          { className: "console-usage-share" },
          h(
            document,
            "span",
            { className: "console-usage-share__track", "aria-hidden": "true" },
            bar,
          ),
          h(document, "span", { className: "console-usage-share__value" }, percent(value)),
        );
      }

      /** Columns shared by the Harness, model and project tables. */
      function creditCost(
        row: Totals,
        credits: UsageStatisticsResult["credits"],
        harness = result?.filters.harness ?? null,
      ): HTMLElement {
        const value = costWithCredits(row, credits, {
          locale,
          harnessName,
          unpriced: messages.unpricedBadge,
          harness,
        });
        return h(
          document,
          "span",
          {
            className: "console-usage-cost",
            title:
              value.reportedRequests > 0
                ? `${messages.nativeCreditsNote}\n${messages.creditsCoverage}: ${value.reportedRequests} / ${row.requests}`
                : undefined,
          },
          value.primary === null
            ? null
            : h(document, "span", { className: "console-usage-cost__primary" }, value.primary),
          ...value.credits.map(({ label, amount }) =>
            h(
              document,
              "span",
              {
                className: `console-usage-cost__credit${value.primary !== null ? " is-secondary" : ""}`,
              },
              label === null
                ? null
                : h(
                    document,
                    "span",
                    { className: "console-usage-cost__source", title: label },
                    label,
                  ),
              h(document, "span", { className: "console-usage-cost__amount" }, amount),
            ),
          ),
        );
      }

      function figureColumns<Row extends Totals>(
        whole: number,
        costCell: (row: Row) => string | HTMLElement = cost,
      ): Column<Row>[] {
        return [
          {
            key: "share",
            label: messages.share,
            title: fill(messages.sortBy, { name: measureLabel(view.measure) }),
            className: "console-usage-table__share",
            sort: (row) => measured(row, view.measure),
            cell: (row) => share(row, whole),
          },
          {
            key: "requests",
            label: messages.requests,
            sort: (row) => row.requests,
            cell: (row) => count(row.requests),
          },
          {
            key: "input",
            label: messages.input,
            title: messages.tokensNote,
            sort: inputWithoutCache,
            cell: (row) => tokenCount(row, inputWithoutCache(row)),
          },
          {
            key: "cacheRead",
            label: messages.cacheRead,
            sort: (row) => row.cachedInputTokens,
            cell: (row) => tokenCount(row, row.cachedInputTokens),
          },
          {
            key: "output",
            label: messages.output,
            sort: (row) => row.outputTokens,
            cell: (row) => tokenCount(row, row.outputTokens),
          },
          {
            key: "hit",
            label: messages.cacheHit,
            sort: (row) =>
              row.cacheHitInputTokens > 0
                ? row.cacheHitCachedInputTokens / row.cacheHitInputTokens
                : -1,
            cell: (row) => cacheHitRate(row),
          },
          {
            key: "cost",
            label: messages.cost,
            sort: (row) => (allUnpriced(row) ? -1 : row.costUsd),
            cell: costCell,
          },
        ];
      }

      function rowFilter(
        field: "harness" | "model" | "project",
        key: string,
        label: string,
        detail?: string,
      ): HTMLElement {
        const selected = view[field] === key;
        const button = focusKey(
          h(
            document,
            "button",
            {
              type: "button",
              className: "console-usage-row-filter",
              "aria-pressed": selected ? "true" : "false",
              title: selected
                ? messages.clearFilter
                : `${fill(messages.filterBy, { name: label })}${detail ? `\n${detail}` : ""}`,
            },
            label,
          ),
          `${field}:row:${key}`,
        );
        button.addEventListener("click", () => toggleFilter(field, key));
        return button;
      }

      function tableOf<Row extends Totals>(
        key: "harness" | "model" | "project",
        rows: Row[],
        name: Column<Row>,
        selected: (row: Row) => boolean,
        costCell?: (row: Row) => string | HTMLElement,
        options: {
          limit?: number;
          batchSize?: number;
          footerTotals?: Totals;
          footerCredits?: UsageStatisticsResult["credits"];
          onUpdate?: () => void;
        } = {},
      ): HTMLElement {
        const whole = rows.reduce((total, row) => total + measured(row, view.measure), 0);
        const footerTotals = options.footerTotals;
        const footerRow =
          footerTotals && rows.length > 0
            ? {
                name: messages.total,
                share:
                  unmetered(footerTotals) ||
                  (view.measure === "cost" && allUnpriced(footerTotals)) ||
                  !(whole > 0)
                    ? "—"
                    : "100%",
                requests: count(footerTotals.requests),
                input: tokenCount(footerTotals, inputWithoutCache(footerTotals)),
                cacheRead: tokenCount(footerTotals, footerTotals.cachedInputTokens),
                output: tokenCount(footerTotals, footerTotals.outputTokens),
                hit: cacheHitRate(footerTotals),
                cost: creditCost(footerTotals, options.footerCredits),
              }
            : undefined;
        return dataTable(document, {
          key,
          columns: [name, ...figureColumns<Row>(whole, costCell)],
          rows,
          state: tables[key],
          limit: options.limit ?? TABLE_LIMIT,
          ...(options.batchSize !== undefined
            ? {
                batchSize: options.batchSize,
                moreBatchLabel: (nextCount: number, remaining: number) =>
                  fill(messages.showMoreBatch, { count: nextCount, remaining }),
              }
            : {}),
          ...(footerRow ? { footerRow } : {}),
          sortLabel: (label) => fill(messages.sortBy, { name: label }),
          moreLabel: (hidden) => fill(messages.showMore, { count: hidden }),
          lessLabel: messages.showLess,
          onState: (state) => {
            tables[key] = state;
            options.onUpdate?.();
          },
          rowClass: (row) => (selected(row) ? "is-selected" : undefined),
        });
      }

      function breakdownPanel(data: UsageStatisticsResult, signal: AbortSignal): HTMLElement {
        const anyUnpriced = data.byModel.some((row) => row.unpricedRequests > 0);
        if (!anyUnpriced) unpricedOnly = false;

        const tabs: Array<{
          key: "model" | "harness" | "project";
          label: string;
          count: number;
          filtered: boolean;
        }> = [
          {
            key: "model",
            label: messages.byModel,
            count: data.byModel.length,
            filtered: view.model !== "",
          },
          {
            key: "harness",
            label: messages.byHarness,
            count: data.byHarness.length,
            filtered: view.harness !== "",
          },
          {
            key: "project",
            label: messages.byProject,
            count: data.byProject.length,
            filtered: view.project !== "",
          },
        ];

        const tabStrip = h(
          document,
          "div",
          {
            className: "console-usage-tabs",
            role: "tablist",
            "aria-label": messages.breakdownTabs,
          },
          ...tabs.map((tab) => {
            const active = breakdownTab === tab.key;
            const button = h(
              document,
              "button",
              {
                type: "button",
                role: "tab",
                className: tab.filtered ? "console-usage-tab is-filtered" : "console-usage-tab",
                "aria-selected": active ? "true" : "false",
                "data-breakdown-tab": tab.key,
              },
              h(document, "span", {}, tab.label),
              h(document, "span", { className: "console-usage-tab__count" }, count(tab.count)),
              tab.filtered
                ? h(document, "span", {
                    className: "console-usage-tab__dot",
                    "aria-hidden": "true",
                  })
                : null,
            );
            button.addEventListener("click", () => {
              if (breakdownTab === tab.key) return;
              breakdownTab = tab.key;
              if (result) renderBreakdownPanel(result);
            });
            return focusKey(button, `breakdown:tab:${tab.key}`);
          }),
        );
        attachSlidingIndicator(document, tabStrip, {
          key: "breakdown-tabs",
          activeSelector: '.console-usage-tab[aria-selected="true"]',
          thumbClass: "console-usage-tabs__indicator",
          mode: "underline",
          signal,
        });

        let extra: Node | null = null;
        let table: HTMLElement;

        if (breakdownTab === "model") {
          const rows = unpricedOnly
            ? data.byModel.filter((row) => row.unpricedRequests > 0)
            : data.byModel;
          const subsetTotals = unpricedOnly
            ? rows.reduce((acc, row) => addTotals(acc, row), emptyTotals())
            : data.totals;
          const toggle = anyUnpriced
            ? focusKey(
                h(
                  document,
                  "button",
                  {
                    type: "button",
                    className: "console-usage-chip",
                    "aria-pressed": unpricedOnly ? "true" : "false",
                  },
                  messages.unpricedOnly,
                ),
                "model:unpriced",
              )
            : null;
          toggle?.addEventListener("click", () => {
            unpricedOnly = !unpricedOnly;
            if (result) renderBreakdownPanel(result);
          });
          extra = toggle;
          table = tableOf(
            "model",
            rows,
            {
              key: "name",
              label: messages.model,
              sort: (row) => modelName(keyOf(row.model)),
              cell: (row) => {
                const key = keyOf(row.model);
                const cell = h(
                  document,
                  "span",
                  { className: "console-usage-name", title: row.model ?? messages.unknownModel },
                  rowFilter("model", key, modelName(key)),
                );
                if (row.model === null && row.unpricedRequests === 0) return cell;
                // Priced by what the Harness recorded (Grok): there is no price here to set or
                // edit, and a set price would replace every recorded cost.
                if (row.harnessPricedRequests > 0) return cell;
                // No token counts at all (Qoder): a price would have nothing to multiply.
                if (unmetered(row)) return cell;
                const actions = h(document, "span", { className: "console-usage-unpriced" });
                if (row.unpricedRequests > 0) {
                  actions.append(
                    h(
                      document,
                      "span",
                      { className: "console-badge is-warn" },
                      fill(messages.unpriced, { count: count(row.unpricedRequests) }),
                    ),
                  );
                }
                if (row.model !== null && view.hostId !== ALL_USAGE_HOSTS) {
                  const model = row.model;
                  const edit = focusKey(
                    h(
                      document,
                      "button",
                      {
                        type: "button",
                        className:
                          row.unpricedRequests > 0
                            ? "console-link is-unpriced-cta"
                            : "console-link",
                      },
                      row.unpricedRequests > 0 ? messages.setPrice : messages.editPrice,
                    ),
                    `model:price:${model}`,
                  );
                  edit.addEventListener("click", () => prices.edit(model));
                  actions.append(edit);
                }
                cell.append(actions);
                return cell;
              },
            },
            (row) => view.model === keyOf(row.model),
            (row) => creditCost(row, creditsIndex.byModel.get(row.model)),
            {
              footerTotals: subsetTotals,
              footerCredits: unpricedOnly ? undefined : data.credits,
              onUpdate: () => result && renderBreakdownPanel(result),
            },
          );
        } else if (breakdownTab === "harness") {
          table = tableOf(
            "harness",
            data.byHarness,
            {
              key: "name",
              label: messages.harness,
              sort: (row) => harnessName(row.harness),
              cell: (row) => rowFilter("harness", row.harness, harnessName(row.harness)),
            },
            (row) => view.harness === row.harness,
            (row) => creditCost(row, creditsIndex.byHarness.get(row.harness), row.harness),
            {
              footerTotals: data.totals,
              footerCredits: data.credits,
              onUpdate: () => result && renderBreakdownPanel(result),
            },
          );
        } else {
          table = tableOf(
            "project",
            data.byProject,
            {
              key: "name",
              label: messages.project,
              sort: (row) => projectName(keyOf(row.project)),
              cell: (row) => {
                const key = keyOf(row.project);
                return rowFilter("project", key, projectName(key), row.project ?? undefined);
              },
            },
            (row) => view.project === keyOf(row.project),
            undefined,
            {
              limit: PROJECT_INITIAL_LIMIT,
              batchSize: PROJECT_BATCH_SIZE,
              footerTotals: data.totals,
              footerCredits: data.credits,
              onUpdate: () => result && renderBreakdownPanel(result),
            },
          );
        }

        return h(
          document,
          "section",
          { className: "console-usage-card", "data-usage-zone": "breakdown" },
          h(
            document,
            "div",
            { className: "console-usage-card__header" },
            tabStrip,
            extra ? h(document, "div", { className: "console-usage-card__actions" }, extra) : null,
          ),
          table,
        );
      }

      function hourlyPanel(data: UsageStatisticsResult, signal: AbortSignal): HTMLElement {
        const singleDay = data.filters.date !== null || data.range === "today";
        return h(
          document,
          "section",
          { className: "console-usage-card", "data-usage-zone": "hourly" },
          h(
            document,
            "div",
            { className: "console-usage-card__header" },
            h(
              document,
              "h2",
              { className: "console-usage-card__title" },
              singleDay ? messages.hourlyDay : messages.hourly,
            ),
          ),
          h(
            document,
            "div",
            { className: "console-usage-card__body" },
            hourlyChart(document, {
              cells: data.hourly.map((cell) => ({
                weekday: cell.weekday,
                hour: cell.hour,
                totals: cell,
              })),
              measure: view.measure,
              singleDay,
              locale,
              weekStartsOnMonday: !locale.startsWith("en"),
              labels: {
                cost: messages.cost,
                tokens: messages.tokens,
                hint: messages.heatmapHint,
                weekdayShare: messages.weekdayShare,
              },
              signal,
            }),
          ),
        );
      }

      function mergedSessionsPanel(data: UsageStatisticsResult, signal: AbortSignal): HTMLElement {
        const hasRecent = data.recentSessions !== undefined;
        const activeTab: "sessions" | "recent" =
          hasRecent && sessionsTab === "recent" ? "recent" : "sessions";
        const rows = activeTab === "recent" ? (data.recentSessions ?? []) : data.sessions;
        const tableKey = activeTab;
        const columns: Column<UsageStatisticsSession>[] = [
          {
            key: "session",
            label: messages.session,
            sort: (row) => row.title ?? row.sessionId,
            cell: (row) => {
              const project = keyOf(row.project);
              const id = `${row.harness}:${row.sessionId}`;
              const label = row.title || messages.untitledSession;
              const copy = focusKey(
                h(
                  document,
                  "button",
                  {
                    type: "button",
                    className: "console-usage-link console-usage-copy is-title",
                    title: `${label} · ${messages.copyId}: ${row.sessionId}`,
                    "data-copy-session": id,
                    "data-copy-label": label,
                  },
                  copiedSession === id ? messages.copied : label,
                ),
                `${tableKey}:copy:${id}`,
              );
              copy.addEventListener("click", () => {
                void navigator.clipboard
                  ?.writeText(row.sessionId)
                  .then(() => {
                    setCopiedSession(id);
                  })
                  .catch(() => undefined);
              });
              return h(
                document,
                "span",
                { className: "console-usage-session" },
                copy,
                rowFilter("project", project, projectName(project), row.project ?? undefined),
              );
            },
          },
          {
            key: "harness",
            label: messages.harness,
            sort: (row) => harnessName(row.harness),
            cell: (row) => harnessName(row.harness),
          },
          {
            key: "model",
            label: messages.model,
            cell: (row) =>
              row.models.length === 0
                ? messages.unknownModel
                : row.models.length === 1
                  ? modelName(row.models[0] ?? "", row.harness)
                  : `${modelName(row.models[0] ?? "", row.harness)} +${row.models.length - 1}`,
          },
          {
            key: "last",
            label: messages.lastActive,
            sort: (row) => row.lastAtMs,
            cell: (row) => dateTime.format(new Date(row.lastAtMs)),
          },
          {
            key: "measure",
            label: measureLabel(view.measure),
            sort: (row) =>
              view.measure === "cost" && allUnpriced(row) ? -1 : measured(row, view.measure),
            cell: (row) =>
              view.measure === "cost" ? cost(row) : tokenCount(row, measured(row, view.measure)),
          },
          ...(view.measure === "tokens"
            ? []
            : [
                {
                  key: "tokens",
                  label: messages.tokens,
                  title: messages.tokensNote,
                  sort: tokensWithoutCache,
                  cell: (row: UsageStatisticsSession) => tokenCount(row, tokensWithoutCache(row)),
                },
              ]),
          ...(view.measure === "cost"
            ? []
            : [
                {
                  key: "cost",
                  label: messages.cost,
                  sort: (row: UsageStatisticsSession) => (allUnpriced(row) ? -1 : row.costUsd),
                  cell: (row: UsageStatisticsSession) => cost(row),
                },
              ]),
          {
            key: "receipt",
            label: "",
            className: "console-usage-table__action",
            cell: (row) => {
              const id = `${row.harness}:${row.sessionId}`;
              const trigger = focusKey(
                h(
                  document,
                  "button",
                  {
                    type: "button",
                    className: "console-usage-session-receipt",
                    title: messages.receipt.trigger,
                    "aria-label": `${messages.receipt.trigger}: ${row.title || messages.untitledSession}`,
                    "data-session-receipt": id,
                  },
                  createRendererSettingsIcon("receipt", 13),
                  h(document, "span", {}, messages.receipt.sessionTrigger),
                ),
                `${tableKey}:receipt:${id}`,
              );
              trigger.addEventListener("click", () => {
                receiptDialog.openSession({
                  session: row,
                  locale,
                  timeZone,
                  harnessName,
                  modelName,
                  projectName,
                });
              });
              return trigger;
            },
          },
        ];

        const headerLead: Node = hasRecent
          ? h(
              document,
              "div",
              {
                className: "console-usage-tabs",
                role: "tablist",
                "aria-label": messages.sessionsTabs,
              },
              ...(
                [
                  { key: "sessions", label: messages.topSessions, count: data.sessions.length },
                  {
                    key: "recent",
                    label: messages.recentSessions,
                    count: data.recentSessions?.length ?? 0,
                  },
                ] as const
              ).map((tab) => {
                const button = h(
                  document,
                  "button",
                  {
                    type: "button",
                    role: "tab",
                    className: "console-usage-tab",
                    "aria-selected": activeTab === tab.key ? "true" : "false",
                    "data-sessions-tab": tab.key,
                  },
                  h(document, "span", {}, tab.label),
                  h(document, "span", { className: "console-usage-tab__count" }, count(tab.count)),
                );
                button.addEventListener("click", () => {
                  if (sessionsTab === tab.key) return;
                  sessionsTab = tab.key;
                  if (result) renderSessionsPanel(result);
                });
                return focusKey(button, `sessions:tab:${tab.key}`);
              }),
            )
          : h(document, "h2", { className: "console-usage-card__title" }, messages.topSessions);

        if (hasRecent && headerLead instanceof HTMLElement) {
          attachSlidingIndicator(document, headerLead, {
            key: "sessions-tabs",
            activeSelector: '.console-usage-tab[aria-selected="true"]',
            thumbClass: "console-usage-tabs__indicator",
            mode: "underline",
            signal,
          });
        }

        return h(
          document,
          "section",
          { className: "console-usage-card", "data-usage-zone": "sessions" },
          h(document, "div", { className: "console-usage-card__header" }, headerLead),
          rows.length === 0
            ? h(
                document,
                "div",
                { className: "console-usage-table-empty" },
                h(document, "p", { className: "console-muted" }, messages.empty),
              )
            : dataTable(document, {
                key: tableKey,
                columns,
                rows,
                state: tables[tableKey],
                limit: SESSION_LIMIT,
                sortLabel: (label) => fill(messages.sortBy, { name: label }),
                moreLabel: (hidden) => fill(messages.showMore, { count: hidden }),
                lessLabel: messages.showLess,
                onState: (state) => {
                  tables[tableKey] = state;
                  if (result) renderSessionsPanel(result);
                },
              }),
        );
      }

      // --- Loading -------------------------------------------------------------------------------
      function params(): UsageStatisticsParams {
        const model = filterValue(view.model);
        const project = filterValue(view.project);
        return {
          range: view.range,
          timeZone,
          ...(view.harness ? { harness: view.harness } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(project !== undefined ? { project } : {}),
          ...(date ? { date } : {}),
        };
      }

      function schedule(): void {
        window.clearTimeout(autoRefreshTimer);
        if (mountController.signal.aborted) return;
        if (view.autoRefreshMs > 0) {
          autoRefreshTimer = window.setTimeout(
            () => offerHosts({ loadAfter: true }),
            view.autoRefreshMs,
          );
        }
      }

      /**
       * Harness display names come from the selected Hosts' own plugin directories; in the
       * combined view the first machine that names a Harness names it. Completed per-host reads
       * are reused across mount/host-list updates unless a manual refresh requests fresh names.
       */
      function readHostPlugins(
        hostId: string,
        force: boolean,
      ): Promise<readonly { id: string; name: string }[]> {
        if (!force) {
          const cached = hostPluginNames.get(hostId);
          if (cached) return Promise.resolve(cached);
          const inflight = inflightPluginReads.get(hostId);
          if (inflight) return inflight;
        }
        const pending = request(HARNESS_PLUGIN_LIST_METHOD, {}, hostId, mountController.signal)
          .then((value) => {
            const plugins = harnessPluginListResultSchema.parse(value).plugins;
            if (inflightPluginReads.get(hostId) === pending) {
              hostPluginNames.set(hostId, plugins);
            }
            return plugins;
          })
          // Names fall back to cached names, or Harness IDs if none exist.
          .catch(() => hostPluginNames.get(hostId) ?? [])
          .finally(() => {
            if (inflightPluginReads.get(hostId) === pending) inflightPluginReads.delete(hostId);
          });
        inflightPluginReads.set(hostId, pending);
        return pending;
      }

      const harnessNamesRead = createLatestKeyGuard<string>();
      async function refreshHarnessNames(force = false): Promise<void> {
        const hostIds = usageHostIds(offeredHosts, view.hostId);
        const isCurrent = harnessNamesRead.begin(hostIds.join("\n"));
        const lists = await Promise.all(hostIds.map((hostId) => readHostPlugins(hostId, force)));
        // A slower response for an earlier machine must not name this one's Harnesses.
        if (!isCurrent() || mountController.signal.aborted) return;
        const nextNames = new Map<string, string>();
        for (const plugin of lists.flat()) {
          if (!nextNames.has(plugin.id)) nextNames.set(plugin.id, plugin.name);
        }
        if (sameNameMap(names, nextNames)) return;
        names.clear();
        for (const [id, name] of nextNames) names.set(id, name);
        if (!mountController.signal.aborted && result) render();
      }

      function allHostsFailedMessage(
        failures: readonly { hostId: string; message: string }[],
      ): string {
        return failures.length === 1
          ? (failures[0]?.message ?? messages.restartHost)
          : failures
              .map((failure) =>
                fill(messages.hostFailed, {
                  host: hostName(failure.hostId),
                  message: failure.message,
                }),
              )
              .join("\n");
      }

      function publishSession(session: QuerySession): void {
        if (mountController.signal.aborted || activeSession !== session) return;
        const orderedResults: UsageStatisticsResult[] = [];
        const failures: { hostId: string; message: string }[] = [];
        const pending: string[] = [];
        for (const hostId of session.hostIds) {
          const entry = session.slots.get(hostId);
          if (!entry || entry.status === "pending") {
            pending.push(hostId);
          } else if (entry.status === "ready") {
            orderedResults.push(entry.result);
          } else {
            failures.push({ hostId, message: entry.message });
          }
        }
        const merged = mergeUsageStatistics(orderedResults);
        if (merged === null) {
          if (pending.length > 0) {
            // Wait for remaining hosts before transitioning to a full-page error state.
            pendingHostIds = pending;
            hostFailures = failures;
            updateReceiptState();
            return;
          }
          error = allHostsFailedMessage(failures);
          result = null;
          hostFailures = [];
          pendingHostIds = [];
          loadedAt = 0;
          body.classList.remove("is-pending");
          render();
          return;
        }

        const prevResult = result;
        const prevFailures = hostFailures;
        const prevPending = pendingHostIds;
        const wasPublishedInSession = session.hasPublished;
        session.hasPublished = true;
        result = merged;
        hostFailures = failures;
        pendingHostIds = pending;
        error = null;
        loadedAt = Date.now();
        const previousDate = date;
        if (pending.length === 0) {
          // A day the Host ignored (outside the new range) is no longer selected.
          date = merged.filters.date;
        }
        body.classList.remove("is-pending");
        updatedText();
        updateReceiptState();

        const dataUnchanged =
          prevResult !== null &&
          sameUsageData(prevResult, merged) &&
          hasDashboardLayout === merged.totals.requests > 0;
        if (dataUnchanged) {
          if (!wasPublishedInSession || date !== previousDate) renderFilters(merged);
          if (projectLimitDirty) {
            projectLimitDirty = false;
            if (hasDashboardLayout && breakdownTab === "project") renderBreakdownPanel(merged);
          }
          const noticesChanged =
            !sameUsageReading(prevResult.reading, merged.reading) ||
            !sameHostFailures(prevFailures, failures) ||
            !sameStringList(prevPending, pending);
          if (noticesChanged) renderNotices(merged);
          if (merged.totals.requests === 0) {
            if (
              prevResult.reading.complete !== merged.reading.complete ||
              (prevResult.reading.complete && prevPending.length === 0) !==
                (merged.reading.complete && pending.length === 0)
            ) {
              renderBody(merged);
            } else if (
              !merged.reading.complete &&
              !sameUsageReading(prevResult.reading, merged.reading)
            ) {
              showColdLoading(merged.reading, false);
            }
          }
          return;
        }

        prepareResultIndexes(merged);
        renderRangeControl();
        renderFilters(merged);
        renderNotices(merged);
        renderBody(merged);
      }

      function readHostOnce(
        hostId: string,
        requested: UsageStatisticsParams,
        sessionSignal: AbortSignal,
      ): Promise<unknown> {
        const attemptController = new AbortController();
        let timedOut = false;
        const onSessionAbort = (): void => attemptController.abort();
        if (sessionSignal.aborted) {
          attemptController.abort();
        } else {
          sessionSignal.addEventListener("abort", onSessionAbort, { once: true });
        }
        return new Promise<unknown>((resolve, reject) => {
          const cleanup = (): void => {
            window.clearTimeout(timer);
            sessionSignal.removeEventListener("abort", onSessionAbort);
            sessionSignal.removeEventListener("abort", onAbort);
          };
          const timer = window.setTimeout(() => {
            timedOut = true;
            attemptController.abort();
            cleanup();
            reject(
              new Error(fill(messages.readTimeout, { seconds: USAGE_READ_TIMEOUT_MS / 1_000 })),
            );
          }, USAGE_READ_TIMEOUT_MS);
          const onAbort = (): void => {
            if (timedOut) return;
            cleanup();
            const aborted = new Error("Request aborted");
            aborted.name = "AbortError";
            reject(aborted);
          };
          if (sessionSignal.aborted) {
            onAbort();
            return;
          }
          sessionSignal.addEventListener("abort", onAbort, { once: true });
          Promise.resolve()
            .then(() =>
              request(USAGE_STATISTICS_METHOD, requested, hostId, attemptController.signal),
            )
            .then(
              (value) => {
                if (timedOut || sessionSignal.aborted) return;
                cleanup();
                resolve(value);
              },
              (err: unknown) => {
                if (timedOut || sessionSignal.aborted) return;
                cleanup();
                reject(err);
              },
            );
        });
      }

      /**
       * Reads the selected machine, or every offered machine concurrently for the combined view.
       * Each machine updates its own slot and publishes progressively in fixed host order so slow
       * or unreachable peers never block local figures; only incomplete hosts continue polling
       * while host-set membership is checked in the background.
       */
      async function runSession(session: QuerySession, requestSignal: AbortSignal): Promise<void> {
        if (view.hostId === ALL_USAGE_HOSTS && hostsFailed) {
          throw new Error(messages.hostsFailed);
        }
        const sessionController = new AbortController();
        const abortSession = (): void => sessionController.abort();
        if (requestSignal.aborted || mountController.signal.aborted) {
          sessionController.abort();
        } else {
          requestSignal.addEventListener("abort", abortSession, { once: true });
          mountController.signal.addEventListener("abort", abortSession, { once: true });
        }
        const signal = sessionController.signal;
        const pollWatchController = new AbortController();
        const stopPollWatch = (): void => pollWatchController.abort();
        signal.addEventListener("abort", stopPollWatch, { once: true });

        const readHostsOnce = (
          watchSignal: AbortSignal,
        ): Promise<readonly RendererUsageStatisticsHost[] | null> => {
          if (!usageHosts || watchSignal.aborted) return Promise.resolve(null);
          const attemptController = new AbortController();
          const onWatchAbort = (): void => attemptController.abort();
          watchSignal.addEventListener("abort", onWatchAbort, { once: true });
          return new Promise<readonly RendererUsageStatisticsHost[] | null>((resolve) => {
            let settled = false;
            const finish = (value: readonly RendererUsageStatisticsHost[] | null): void => {
              if (settled) return;
              settled = true;
              window.clearTimeout(timer);
              watchSignal.removeEventListener("abort", onWatchAbort);
              watchSignal.removeEventListener("abort", onAbort);
              resolve(value);
            };
            const timer = window.setTimeout(() => {
              attemptController.abort();
              finish(null);
            }, HOST_DISCOVERY_TIMEOUT_MS);
            const onAbort = (): void => finish(null);
            if (watchSignal.aborted) {
              finish(null);
              return;
            }
            watchSignal.addEventListener("abort", onAbort, { once: true });
            Promise.resolve()
              .then(() => usageHosts(attemptController.signal))
              .then(
                (hosts) => finish(hosts),
                () => finish(null),
              );
          });
        };

        const watchHostsDuringPolling = async (): Promise<void> => {
          if (!usageHosts || view.hostId !== ALL_USAGE_HOSTS) return;
          while (
            !pollWatchController.signal.aborted &&
            !signal.aborted &&
            !mountController.signal.aborted &&
            activeSession === session
          ) {
            const waited = await sleepAbortable(POLL_MS, pollWatchController.signal);
            if (
              !waited ||
              signal.aborted ||
              mountController.signal.aborted ||
              activeSession !== session
            ) {
              return;
            }
            const hosts = await readHostsOnce(pollWatchController.signal);
            if (
              pollWatchController.signal.aborted ||
              signal.aborted ||
              mountController.signal.aborted ||
              activeSession !== session
            ) {
              return;
            }
            if (!hosts) continue;
            const nextHostIds = usageHostIds(hosts, view.hostId);
            offeredHosts = hosts;
            hostsFailed = false;
            hostOptions();
            if (!sameStringList(nextHostIds, session.hostIds)) {
              hostsGeneration += 1;
              resetProjectLimit();
              void refreshHarnessNames(false);
              load();
              return;
            }
          }
        };

        const runHost = async (hostId: string): Promise<void> => {
          // Keep the browser's connection pool available when polling several remote peers.
          let canWait = hostId === LOCAL_USAGE_HOST_ID || session.hostIds.length === 1;
          let waitForRefresh = false;
          while (!signal.aborted && !mountController.signal.aborted && activeSession === session) {
            let raw: unknown;
            const started = performance.now();
            try {
              raw = await readHostOnce(
                hostId,
                waitForRefresh ? { ...session.requested, waitForRefresh: true } : session.requested,
                signal,
              );
            } catch (err) {
              // Exit silently only when this query generation was superseded or the page unmounted.
              if (signal.aborted || mountController.signal.aborted || activeSession !== session) {
                return;
              }
              // Older Hosts strictly validate the query. Only drop the optional wait flag.
              if (
                waitForRefresh &&
                ((typeof err === "object" &&
                  err !== null &&
                  "code" in err &&
                  err.code === -32602) ||
                  (err instanceof Error &&
                    err.message.includes("Invalid usage statistics request")))
              ) {
                canWait = false;
                waitForRefresh = false;
                if (!(await sleepAbortable(POLL_MS, signal))) return;
                continue;
              }
              session.slots.set(hostId, {
                status: "error",
                message: err instanceof Error ? err.message : String(err),
              });
              publishSession(session);
              return;
            }
            if (signal.aborted || mountController.signal.aborted || activeSession !== session) {
              return;
            }
            const parsed = usageStatisticsResultSchema.safeParse(raw);
            // An older Host still answers in the previous shape.
            if (!parsed.success) {
              session.slots.set(hostId, { status: "error", message: messages.restartHost });
              publishSession(session);
              return;
            }
            session.slots.set(hostId, { status: "ready", result: parsed.data });
            publishSession(session);
            if (parsed.data.reading.complete) return;
            // The Host spends the poll interval awaiting completion. Keep polling bounded even
            // if a proxy ignores the wait flag and returns partial snapshots immediately.
            const delay = waitForRefresh
              ? Math.max(FOLLOW_UP_DELAY_MS, POLL_MS - (performance.now() - started))
              : canWait
                ? FOLLOW_UP_DELAY_MS
                : POLL_MS;
            waitForRefresh = canWait;
            const shouldContinue = await sleepAbortable(delay, signal);
            if (!shouldContinue) return;
          }
        };

        const hostWatcher = watchHostsDuringPolling();
        try {
          await Promise.all(session.hostIds.map((hostId) => runHost(hostId)));
        } finally {
          stopPollWatch();
          signal.removeEventListener("abort", stopPollWatch);
          requestSignal.removeEventListener("abort", abortSession);
          mountController.signal.removeEventListener("abort", abortSession);
          await hostWatcher;
        }
      }

      function load(): void {
        if (mountController.signal.aborted) return;
        if (awaitingHosts && view.hostId === ALL_USAGE_HOSTS) return;
        window.clearTimeout(autoRefreshTimer);
        const requested = params();
        const hostIds = usageHostIds(offeredHosts, view.hostId);
        const session: QuerySession = {
          requested,
          hostIds,
          slots: new Map(hostIds.map((hostId) => [hostId, { status: "pending" as const }])),
          hasPublished: false,
        };
        activeSession = session;
        updateReceiptState();
        if (result !== null) body.classList.add("is-pending");
        void context.runLatest((signal) => runSession(session, signal), {
          success() {
            if (mountController.signal.aborted || activeSession !== session) return;
            body.classList.remove("is-pending");
            updateReceiptState();
            schedule();
          },
          failure(failure) {
            if (mountController.signal.aborted || activeSession !== session) return;
            error = failure instanceof Error ? failure.message : String(failure);
            result = null;
            hostFailures = [];
            pendingHostIds = [];
            body.classList.remove("is-pending");
            render();
            schedule();
          },
        });
      }

      context.content.replaceChildren(
        header,
        prices.element,
        receiptDialog.element,
        filters,
        notices,
        body,
      );
      render();
      void refreshHarnessNames(false);
      if (usageHosts && view.hostId !== ALL_USAGE_HOSTS) {
        load();
        offerHosts({ loadAfter: false });
      } else {
        offerHosts({ loadAfter: true });
      }
      return () => {
        context.signal.removeEventListener("abort", onContextAbort);
        activeSession = null;
        mountController.abort();
        window.clearTimeout(autoRefreshTimer);
        window.clearInterval(clock);
        abortChartControllers();
      };
    },
  });
}

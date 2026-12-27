import {
  threadUsageInspectionParamsSchema,
  threadUsageInspectionSchema,
  type ThreadSubagentUsageEntry,
  type ThreadUsageInspection,
  type ThreadUsageInspectionParams,
  type ThreadUsageSnapshot,
  type ThreadUsageSubagentRollup,
} from "@codexhost/shared-contracts";
import createElement from "lucide/dist/esm/createElement.mjs";
import Activity from "lucide/dist/esm/icons/activity.mjs";
import ChevronDown from "lucide/dist/esm/icons/chevron-down.mjs";
import ChevronRight from "lucide/dist/esm/icons/chevron-right.mjs";

import type { RendererSettingsLocale } from "./settings/localization.js";

import {
  applyRendererTriggerChipSqueezeRoot,
  applyRendererTriggerChipSqueezeTrigger,
  ensureRendererTriggerChipStyle,
  rendererUsageTriggerMaxWidth,
  TRIGGER_CHIP_CLASS,
} from "./renderer-trigger-chip-style.js";

export { rendererUsageTriggerMaxWidth } from "./renderer-trigger-chip-style.js";

export interface RendererUsageControl {
  root: HTMLDivElement;
  trigger: HTMLButtonElement;
  popover: HTMLDivElement;
  anchor: HTMLElement | null;
  label: HTMLSpanElement;
  locale: RendererSettingsLocale;
  onOpen: (() => void) | null;
  dispose(): void;
  place(anchor: HTMLElement | null): boolean;
}

const SUBAGENT_PREF_KEY = "codexhost.usagePopover.includeSubagents";

interface RendererUsageControlState {
  usage: ThreadUsageSnapshot | null;
  subagentRollup: ThreadUsageSubagentRollup | null;
  includeSubagents: boolean;
  breakdownExpanded: boolean;
}

const controlStates = new WeakMap<RendererUsageControl, RendererUsageControlState>();

function readIncludeSubagentsPreference(): boolean {
  try {
    return window.localStorage.getItem(SUBAGENT_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

function writeIncludeSubagentsPreference(enabled: boolean): void {
  try {
    window.localStorage.setItem(SUBAGENT_PREF_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

interface RendererUsageMessages {
  readonly usage: string;
  readonly context: string;
  readonly recordedCredits: string;
  readonly latestCacheHit: string;
  readonly sessionCacheHit: string;
  readonly outputSpeed: string;
  readonly averageOutputSpeed: string;
  readonly apiOutputSpeed: string;
  readonly apiOutputSpeedDescription: string;
  readonly timeToFirstOutput: string;
  readonly cacheRead: string;
  readonly cacheReadWrite: string;
  readonly cacheHitSummary: string;
  readonly sessionGroup: string;
  readonly turnGroup: string;
  readonly tokensGroup: string;
  readonly totalTokens: string;
  readonly inputOutput: string;
  readonly sessionCostEstimate: string;
  readonly unpricedModels: string;
  readonly threadUsage: string;
  readonly threadUsageDetails: string;
  readonly tokensSummary: string;
  readonly tokensPerSecond: string;
  readonly includeSubagents: string;
  readonly breakdownLabel: string;
  readonly thisSession: string;
  readonly untitledSubagent: string;
  readonly incompleteSubagents: string;
  readonly incompleteNotice: string;
  readonly incompleteBadge: string;
}

const ENGLISH_USAGE_MESSAGES: RendererUsageMessages = Object.freeze({
  usage: "Usage",
  context: "Context",
  recordedCredits: "Recorded usage",
  latestCacheHit: "Latest cache hit (CH)",
  sessionCacheHit: "Average cache hit",
  outputSpeed: "Output speed (TPS)",
  averageOutputSpeed: "Average output speed (TPS)",
  apiOutputSpeed: "API average speed",
  apiOutputSpeedDescription:
    "Output tokens / native API time, including first-token wait; not generation TPS.",
  timeToFirstOutput: "Time to first token (TTFT)",
  cacheRead: "Cache read",
  cacheReadWrite: "Cache read / write",
  cacheHitSummary: "CH",
  sessionGroup: "Session",
  turnGroup: "Latest turn",
  tokensGroup: "Tokens",
  totalTokens: "Total",
  inputOutput: "Input / output",
  sessionCostEstimate: "Cost estimate",
  unpricedModels: "Not priced: ",
  threadUsage: "Thread Usage",
  threadUsageDetails: "Thread Usage details",
  tokensSummary: "tokens",
  tokensPerSecond: "tok/s",
  includeSubagents: "Include subagents",
  breakdownLabel: "Breakdown (self + {count} subagents)",
  thisSession: "This session",
  untitledSubagent: "Subagent",
  incompleteSubagents: "Incomplete: {count} subagent(s) missing or partial",
  incompleteNotice: "Incomplete totals (some usage or pricing is missing)",
  incompleteBadge: "Incomplete",
});

const SPANISH_USAGE_MESSAGES: RendererUsageMessages = Object.freeze({
  usage: "Uso",
  context: "Contexto",
  recordedCredits: "Uso registrado",
  latestCacheHit: "Último acierto de caché (CH)",
  sessionCacheHit: "Acierto de caché promedio",
  outputSpeed: "Velocidad de salida (TPS)",
  averageOutputSpeed: "Velocidad de salida promedio (TPS)",
  apiOutputSpeed: "Velocidad promedio de la API",
  apiOutputSpeedDescription:
    "Tokens de salida / tiempo nativo de la API, incluida la espera del primer token; no es la TPS de generación.",
  timeToFirstOutput: "Tiempo hasta el primer token (TTFT)",
  cacheRead: "Lectura de caché",
  cacheReadWrite: "Lectura / escritura de caché",
  cacheHitSummary: "CH",
  sessionGroup: "Sesión",
  turnGroup: "Último Turn",
  tokensGroup: "Tokens",
  totalTokens: "Total",
  inputOutput: "Entrada / salida",
  sessionCostEstimate: "Costo estimado",
  unpricedModels: "Sin precio: ",
  threadUsage: "Uso del Thread",
  threadUsageDetails: "Detalles de uso del Thread",
  tokensSummary: "tokens",
  tokensPerSecond: "tok/s",
  includeSubagents: "Incluir subagentes",
  breakdownLabel: "Desglose (sesión + {count} subagentes)",
  thisSession: "Esta sesión",
  untitledSubagent: "Subagente",
  incompleteSubagents: "Incompleto: {count} subagente(s) sin datos o con datos parciales",
  incompleteNotice: "Totales incompletos (falta parte del uso o del precio)",
  incompleteBadge: "Incompleto",
});

const CHINESE_USAGE_MESSAGES: RendererUsageMessages = Object.freeze({
  usage: "用量",
  context: "上下文",
  recordedCredits: "已记录消耗",
  latestCacheHit: "最近缓存命中（CH）",
  sessionCacheHit: "平均缓存命中",
  outputSpeed: "输出速度（TPS）",
  averageOutputSpeed: "平均输出速度（TPS）",
  apiOutputSpeed: "API 平均速度",
  apiOutputSpeedDescription: "输出 Token ÷ 原生 API 耗时，含首字等待；不是生成 TPS。",
  timeToFirstOutput: "首 token（TTFT）",
  cacheRead: "缓存读取",
  cacheReadWrite: "缓存读取 / 写入",
  cacheHitSummary: "CH",
  sessionGroup: "会话",
  turnGroup: "本轮",
  tokensGroup: "Token",
  totalTokens: "总数",
  inputOutput: "输入 / 输出",
  sessionCostEstimate: "费用估算",
  unpricedModels: "未计价：",
  threadUsage: "对话用量",
  threadUsageDetails: "对话用量详情",
  tokensSummary: "Token",
  tokensPerSecond: "tok/s",
  includeSubagents: "包含子代理",
  breakdownLabel: "明细（当前会话 + {count} 个子代理）",
  thisSession: "当前会话",
  untitledSubagent: "子代理",
  incompleteSubagents: "统计不完整：{count} 个子代理用量或价格缺失",
  incompleteNotice: "统计不完整（部分用量或价格缺失）",
  incompleteBadge: "不完整",
});

export function rendererUsageMessages(locale: RendererSettingsLocale): RendererUsageMessages {
  return locale === "zh-CN"
    ? CHINESE_USAGE_MESSAGES
    : locale === "es"
      ? SPANISH_USAGE_MESSAGES
      : ENGLISH_USAGE_MESSAGES;
}

function decimal(value: number, fractionDigits: number): string {
  return value.toFixed(fractionDigits).replace(/\.?0+$/u, "");
}

export function formatRendererCacheHitRate(value: number): string {
  return `${decimal(value, 1)}%`;
}

/** Cents from one dollar up; below that a third digit keeps small costs from reading $0.00. */
export function formatRendererCost(value: number): string {
  return `$${value.toFixed(Math.abs(value) >= 1 ? 2 : 3)}`;
}

/** A cost that leaves unpriced Models out is a lower bound. */
function formatUsageCost(usage: ThreadUsageSnapshot & { totalCostUsd: number }): string {
  const cost = formatRendererCost(usage.totalCostUsd);
  return usage.unpricedModels?.length ? `≥${cost}` : cost;
}

export function formatRendererCredits(value: number): string {
  return `${value > 0 && value < 0.001 ? "<0.001" : decimal(value, 3)} credits`;
}

export function formatRendererTokenRate(
  value: number,
  locale: RendererSettingsLocale = "en",
): string {
  const rate = value >= 100 ? String(Math.round(value)) : decimal(value, 1);
  return `${rate} ${rendererUsageMessages(locale).tokensPerSecond}`;
}

export function formatRendererLatency(
  milliseconds: number,
  locale: RendererSettingsLocale = "en",
): string {
  const chinese = locale === "zh-CN";
  return milliseconds < 1_000
    ? `${Math.round(milliseconds)}${chinese ? " 毫秒" : "ms"}`
    : `${decimal(milliseconds / 1_000, 1)}${chinese ? " 秒" : "s"}`;
}

export function formatRendererTokenCount(value: number): string {
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  if (absolute < 1_000) return `${sign}${Math.round(absolute)}`;
  if (absolute < 1_000_000) return `${sign}${decimal(absolute / 1_000, 1)}K`;
  if (absolute < 1_000_000_000) return `${sign}${decimal(absolute / 1_000_000, 1)}M`;
  return `${sign}${decimal(absolute / 1_000_000_000, 1)}B`;
}

export function formatRendererContextSummary(usedTokens: number, windowTokens: number): string {
  return `${decimal((usedTokens / windowTokens) * 100, 1)}% / ${formatRendererTokenCount(windowTokens)}`;
}

export function formatRendererCreditsPercent(value: number): string {
  return `${decimal(value, 1)}%`;
}

export interface RendererUsageRingOptions {
  size: number;
  strokeWidth: number;
  color: string;
  trackColor?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** A small radial progress ring (0-100), used by the credits/plan-usage pills and popovers. */
export function createRendererUsageRing(
  percent: number,
  options: RendererUsageRingOptions,
): SVGSVGElement {
  const { size, strokeWidth, color } = options;
  const trackColor = options.trackColor ?? "color-mix(in srgb, currentColor 18%, transparent)";
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.min(100, Math.max(0, percent));
  const offset = circumference * (1 - clamped / 100);
  const center = size / 2;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("aria-hidden", "true");
  svg.style.display = "block";
  svg.style.flex = "0 0 auto";
  svg.style.transform = "rotate(-90deg)";

  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("cx", String(center));
  track.setAttribute("cy", String(center));
  track.setAttribute("r", String(radius));
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", trackColor);
  track.setAttribute("stroke-width", String(strokeWidth));

  const fill = document.createElementNS(SVG_NS, "circle");
  fill.setAttribute("cx", String(center));
  fill.setAttribute("cy", String(center));
  fill.setAttribute("r", String(radius));
  fill.setAttribute("fill", "none");
  fill.setAttribute("stroke", color);
  fill.setAttribute("stroke-width", String(strokeWidth));
  fill.setAttribute("stroke-linecap", "round");
  fill.setAttribute("stroke-dasharray", String(circumference));
  fill.setAttribute("stroke-dashoffset", String(offset));

  svg.append(track, fill);
  return svg;
}

export function formatRendererPlanReset(
  unixSeconds: number,
  locale?: RendererSettingsLocale,
): string {
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale === "en" ? undefined : locale, {
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatRendererPlanWindow(
  usedPercent: number,
  resetsAtUnix?: number,
  locale?: RendererSettingsLocale,
): string {
  const percent = formatRendererCreditsPercent(usedPercent);
  if (resetsAtUnix === undefined) return percent;
  const reset = formatRendererPlanReset(resetsAtUnix, locale);
  return reset.length > 0 ? `${percent} · ${reset}` : percent;
}

/** Whether a snapshot contains anything useful for the left Usage popover. */
export function rendererUsageHasDisplayData(
  usage: ThreadUsageSnapshot | null,
  subagentRollup: ThreadUsageSubagentRollup | null = null,
): boolean {
  if (
    subagentRollup &&
    (subagentRollup.totalCostUsd !== undefined ||
      subagentRollup.totalTokens !== undefined ||
      subagentRollup.inputTokens !== undefined ||
      subagentRollup.outputTokens !== undefined)
  ) {
    return true;
  }
  return (
    usage?.cacheHitRatePercent !== undefined ||
    usage?.sessionCacheHitRatePercent !== undefined ||
    usage?.sessionOutputTokensPerSecond !== undefined ||
    usage?.outputTokensPerSecond !== undefined ||
    usage?.apiOutputTokensPerSecond !== undefined ||
    usage?.timeToFirstOutputMs !== undefined ||
    usage?.totalCostUsd !== undefined ||
    usage?.totalCredits !== undefined ||
    usage?.contextUsagePercent !== undefined ||
    (usage?.contextUsedTokens !== undefined && usage.contextWindowTokens !== undefined) ||
    usage?.totalTokens !== undefined ||
    usage?.inputTokens !== undefined ||
    usage?.cachedInputTokens !== undefined ||
    usage?.cacheWriteInputTokens !== undefined ||
    usage?.outputTokens !== undefined
  );
}

/**
 * Shared chrome for the Usage/Credits popovers: a raised card rather than a
 * flat system-color panel. `Canvas`/`CanvasText` still anchor the palette (so
 * this reads correctly regardless of the host page's own light/dark theme).
 *
 * Light and dark need different elevation recipes, not just inverted colors:
 * a light surface reads as clean when it stays near-white and lets a soft,
 * tight shadow carry the elevation; the same "tint the fill toward the
 * foreground colour" trick that lifts a dark surface off a near-black page
 * instead muddies a light one into flat grey, and the deep 45px/0.35-alpha
 * shadow tuned for a dark host smears into a dirty halo on a light one.
 * `light-dark()` switches on the same resolved `color-scheme` that already
 * drives `Canvas`/`CanvasText` here, so it tracks the host page's actual
 * theme rather than the OS preference.
 */
export function applyRendererPopoverChrome(popover: HTMLElement): void {
  popover.style.border =
    "1px solid light-dark(rgba(15, 23, 42, 0.10), color-mix(in srgb, CanvasText 16%, transparent))";
  popover.style.borderRadius = "14px";
  popover.style.backgroundColor = "light-dark(Canvas, color-mix(in srgb, Canvas 88%, white 12%))";
  popover.style.color = "CanvasText";
  popover.style.boxShadow =
    "light-dark(0 10px 24px rgba(15, 23, 42, 0.12), 0 20px 45px rgba(0, 0, 0, 0.42)), 0 2px 8px light-dark(rgba(15, 23, 42, 0.06), rgba(0, 0, 0, 0.28))";
}

function addDetailRow(parent: HTMLElement, label: string, value: string): void {
  const row = document.createElement("div");
  row.style.display = "grid";
  row.style.gridTemplateColumns = "minmax(0, 1fr) auto";
  row.style.gap = "20px";
  row.style.padding = "4px 0";
  const labelElement = document.createElement("span");
  labelElement.textContent = label;
  labelElement.style.color = "color-mix(in srgb, currentColor 68%, transparent)";
  const valueElement = document.createElement("span");
  valueElement.textContent = value;
  valueElement.style.fontVariantNumeric = "tabular-nums";
  valueElement.style.textAlign = "right";
  row.append(labelElement, valueElement);
  parent.append(row);
}

function addGroupHeading(parent: HTMLElement, label: string): void {
  const heading = document.createElement("div");
  heading.textContent = label;
  heading.dataset.codexhostUsageGroup = "";
  heading.style.fontSize = "11px";
  heading.style.fontWeight = "600";
  heading.style.letterSpacing = "0.02em";
  heading.style.color = "color-mix(in srgb, currentColor 52%, transparent)";
  heading.style.margin = "10px 0 2px";
  parent.append(heading);
}

function addContextRow(
  parent: HTMLElement,
  label: string,
  percent: number | null,
  value: string,
): void {
  addDetailRow(parent, label, value);
  if (percent === null) return;
  const track = document.createElement("div");
  track.setAttribute("aria-hidden", "true");
  track.style.height = "4px";
  track.style.borderRadius = "2px";
  track.style.margin = "2px 0 4px";
  track.style.backgroundColor = "color-mix(in srgb, currentColor 14%, transparent)";
  track.style.overflow = "hidden";
  const fill = document.createElement("div");
  fill.style.height = "100%";
  fill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
  fill.style.borderRadius = "2px";
  fill.style.backgroundColor =
    percent >= 90
      ? "light-dark(#c2410c, #fb923c)"
      : "color-mix(in srgb, currentColor 62%, transparent)";
  track.append(fill);
  parent.append(track);
}

type DetailRow = readonly [label: string, value: string, note?: string | undefined];

function addNote(parent: HTMLElement, text: string): void {
  const note = document.createElement("div");
  note.textContent = text;
  note.style.fontSize = "11px";
  note.style.color = "color-mix(in srgb, currentColor 52%, transparent)";
  note.style.textAlign = "right";
  note.style.overflowWrap = "anywhere";
  note.style.marginTop = "-2px";
  parent.append(note);
}

function addGroup(parent: HTMLElement, label: string, rows: readonly DetailRow[]): void {
  if (rows.length === 0) return;
  addGroupHeading(parent, label);
  for (const [rowLabel, value, note] of rows) {
    addDetailRow(parent, rowLabel, value);
    if (note) addNote(parent, note);
  }
}

function formatRollupCost(costUsd: number, lowerBound: boolean): string {
  const formatted = formatRendererCost(costUsd);
  return lowerBound ? `≥${formatted}` : formatted;
}

function shortSubagentLabel(entry: ThreadSubagentUsageEntry, fallback: string): string {
  if (entry.title) return entry.title;
  const tail = entry.threadId.slice(-6);
  return tail ? `${fallback} · ${tail}` : fallback;
}

function formatContributionSummary(
  item: {
    readonly totalCostUsd?: number | undefined;
    readonly totalTokens?: number | undefined;
    readonly unpricedModels?: readonly string[] | undefined;
    readonly incomplete?: boolean | undefined;
  },
  messages: RendererUsageMessages,
): string {
  const parts: string[] = [];
  if (item.totalCostUsd !== undefined) {
    parts.push(
      formatRollupCost(item.totalCostUsd, Boolean(item.incomplete || item.unpricedModels?.length)),
    );
  }
  if (item.totalTokens !== undefined) {
    parts.push(formatRendererTokenCount(item.totalTokens));
  }
  if (item.totalCostUsd === undefined && item.incomplete) {
    parts.push(messages.incompleteBadge);
  }
  if (parts.length === 0) return "-";
  return parts.join(" · ");
}

function renderDetails(
  control: RendererUsageControl,
  usage: ThreadUsageSnapshot | null,
  subagentRollup: ThreadUsageSubagentRollup | null,
  state: RendererUsageControlState,
  messages: RendererUsageMessages,
  locale: RendererSettingsLocale,
): void {
  const popover = control.popover;
  const active = document.activeElement;
  let restoreFocusSelector: string | null = null;
  if (active instanceof HTMLElement && popover.contains(active)) {
    if (active.hasAttribute("data-codexhost-usage-subagents-toggle")) {
      restoreFocusSelector = "[data-codexhost-usage-subagents-toggle]";
    } else if (active.hasAttribute("data-codexhost-usage-breakdown-toggle")) {
      restoreFocusSelector = "[data-codexhost-usage-breakdown-toggle]";
    }
  }
  const previousBreakdownScrollTop =
    popover.querySelector<HTMLElement>("[data-codexhost-usage-breakdown]")?.scrollTop ?? null;
  popover.replaceChildren();
  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  header.style.gap = "8px";
  header.style.marginBottom = "6px";

  const heading = document.createElement("div");
  heading.textContent = messages.usage;
  heading.style.fontWeight = "600";
  header.append(heading);

  const includeActive = state.includeSubagents && subagentRollup !== null;

  if (subagentRollup !== null) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.dataset.codexhostUsageSubagentsToggle = "";
    toggle.setAttribute("aria-pressed", state.includeSubagents ? "true" : "false");
    toggle.textContent = `${messages.includeSubagents} (${subagentRollup.subagentCount})`;
    toggle.style.fontSize = "11px";
    toggle.style.lineHeight = "16px";
    toggle.style.padding = "2px 7px";
    toggle.style.borderRadius = "999px";
    toggle.style.cursor = "pointer";
    toggle.style.fontVariantNumeric = "tabular-nums";
    toggle.style.border = state.includeSubagents
      ? "1px solid color-mix(in srgb, currentColor 28%, transparent)"
      : "1px solid color-mix(in srgb, currentColor 16%, transparent)";
    toggle.style.backgroundColor = state.includeSubagents
      ? "color-mix(in srgb, currentColor 12%, transparent)"
      : "transparent";
    toggle.style.color = state.includeSubagents
      ? "currentColor"
      : "color-mix(in srgb, currentColor 68%, transparent)";
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      state.includeSubagents = !state.includeSubagents;
      writeIncludeSubagentsPreference(state.includeSubagents);
      renderRendererUsageControl(control, state.usage, control.locale, state.subagentRollup);
    });
    header.append(toggle);
  }
  popover.append(header);

  if (usage?.contextUsagePercent !== undefined) {
    addContextRow(
      popover,
      messages.context,
      usage.contextUsagePercent,
      `${decimal(usage.contextUsagePercent, 1)}%`,
    );
  } else if (usage?.contextUsedTokens !== undefined && usage.contextWindowTokens !== undefined) {
    const contextPercent =
      usage.contextWindowTokens > 0
        ? (usage.contextUsedTokens / usage.contextWindowTokens) * 100
        : null;
    addContextRow(
      popover,
      messages.context,
      contextPercent,
      contextPercent === null
        ? `/${formatRendererTokenCount(usage.contextWindowTokens)}`
        : `${decimal(contextPercent, 1)}% / ${formatRendererTokenCount(usage.contextWindowTokens)}`,
    );
  }

  const session: DetailRow[] = [];
  if (!includeActive && usage?.totalCostUsd !== undefined) {
    const unpriced = usage.unpricedModels?.length
      ? `${messages.unpricedModels}${usage.unpricedModels.join(", ")}`
      : undefined;
    session.push([
      messages.sessionCostEstimate,
      formatUsageCost({ ...usage, totalCostUsd: usage.totalCostUsd }),
      unpriced,
    ]);
  }
  if (usage?.totalCredits !== undefined) {
    session.push([messages.recordedCredits, formatRendererCredits(usage.totalCredits)]);
  }
  if (usage?.sessionCacheHitRatePercent !== undefined) {
    session.push([
      messages.sessionCacheHit,
      formatRendererCacheHitRate(usage.sessionCacheHitRatePercent),
    ]);
  }
  if (usage?.sessionOutputTokensPerSecond !== undefined) {
    session.push([
      messages.averageOutputSpeed,
      formatRendererTokenRate(usage.sessionOutputTokensPerSecond, locale),
    ]);
  }
  if (usage?.cacheHitRatePercent !== undefined) {
    session.push([messages.latestCacheHit, formatRendererCacheHitRate(usage.cacheHitRatePercent)]);
  }
  addGroup(popover, messages.sessionGroup, session);

  const turn: DetailRow[] = [];
  if (usage?.outputTokensPerSecond !== undefined) {
    turn.push([messages.outputSpeed, formatRendererTokenRate(usage.outputTokensPerSecond, locale)]);
  }
  if (usage?.apiOutputTokensPerSecond !== undefined) {
    turn.push([
      messages.apiOutputSpeed,
      formatRendererTokenRate(usage.apiOutputTokensPerSecond, locale),
      messages.apiOutputSpeedDescription,
    ]);
  }
  if (usage?.timeToFirstOutputMs !== undefined) {
    turn.push([
      messages.timeToFirstOutput,
      formatRendererLatency(usage.timeToFirstOutputMs, locale),
    ]);
  }
  addGroup(popover, messages.turnGroup, turn);

  const tokens: DetailRow[] = [];
  const count = (value: number | undefined) =>
    value === undefined ? "-" : formatRendererTokenCount(value);
  const tokenSource = includeActive ? subagentRollup : usage;
  if (includeActive && subagentRollup.totalCostUsd !== undefined) {
    const notes: string[] = [];
    if (subagentRollup.unpricedModels?.length) {
      notes.push(`${messages.unpricedModels}${subagentRollup.unpricedModels.join(", ")}`);
    }
    if (subagentRollup.incomplete) {
      notes.push(
        subagentRollup.incompleteSubagentCount && subagentRollup.incompleteSubagentCount > 0
          ? messages.incompleteSubagents.replace(
              "{count}",
              String(subagentRollup.incompleteSubagentCount),
            )
          : messages.incompleteNotice,
      );
    }
    tokens.push([
      messages.sessionCostEstimate,
      formatRollupCost(
        subagentRollup.totalCostUsd,
        Boolean(subagentRollup.incomplete || subagentRollup.unpricedModels?.length),
      ),
      notes.length > 0 ? notes.join(" · ") : undefined,
    ]);
  }
  if (tokenSource?.inputTokens !== undefined || tokenSource?.outputTokens !== undefined) {
    tokens.push([
      messages.inputOutput,
      `${count(tokenSource.inputTokens)} / ${count(tokenSource.outputTokens)}`,
    ]);
  }
  // Cache writes appear only when a Harness reports some; many never do.
  if (tokenSource?.cacheWriteInputTokens !== undefined && tokenSource.cacheWriteInputTokens > 0) {
    tokens.push([
      messages.cacheReadWrite,
      `${count(tokenSource.cachedInputTokens)} / ${count(tokenSource.cacheWriteInputTokens)}`,
    ]);
  } else if (tokenSource?.cachedInputTokens !== undefined) {
    tokens.push([messages.cacheRead, count(tokenSource.cachedInputTokens)]);
  }
  if (tokenSource?.totalTokens !== undefined) {
    tokens.push([messages.totalTokens, formatRendererTokenCount(tokenSource.totalTokens)]);
  }
  addGroup(popover, messages.tokensGroup, tokens);

  if (includeActive && subagentRollup) {
    if (subagentRollup.totalCostUsd === undefined && subagentRollup.incomplete) {
      addNote(
        popover,
        subagentRollup.incompleteSubagentCount && subagentRollup.incompleteSubagentCount > 0
          ? messages.incompleteSubagents.replace(
              "{count}",
              String(subagentRollup.incompleteSubagentCount),
            )
          : messages.incompleteNotice,
      );
    }
    const disclosure = document.createElement("button");
    disclosure.type = "button";
    disclosure.dataset.codexhostUsageBreakdownToggle = "";
    disclosure.setAttribute("aria-expanded", state.breakdownExpanded ? "true" : "false");
    disclosure.style.display = "flex";
    disclosure.style.alignItems = "center";
    disclosure.style.gap = "4px";
    disclosure.style.width = "100%";
    disclosure.style.marginTop = "8px";
    disclosure.style.padding = "4px 0";
    disclosure.style.border = "0";
    disclosure.style.borderTop = "1px solid color-mix(in srgb, currentColor 12%, transparent)";
    disclosure.style.background = "transparent";
    disclosure.style.color = "color-mix(in srgb, currentColor 72%, transparent)";
    disclosure.style.font = "inherit";
    disclosure.style.fontSize = "11.5px";
    disclosure.style.fontWeight = "500";
    disclosure.style.cursor = "pointer";
    disclosure.style.textAlign = "left";
    disclosure.append(
      createElement(state.breakdownExpanded ? ChevronDown : ChevronRight, {
        width: 13,
        height: 13,
        "aria-hidden": "true",
      }),
      document.createTextNode(
        messages.breakdownLabel.replace("{count}", String(subagentRollup.subagentCount)),
      ),
    );
    disclosure.addEventListener("click", (event) => {
      event.stopPropagation();
      state.breakdownExpanded = !state.breakdownExpanded;
      renderRendererUsageControl(control, state.usage, control.locale, state.subagentRollup);
    });
    popover.append(disclosure);

    if (state.breakdownExpanded) {
      const list = document.createElement("div");
      list.dataset.codexhostUsageBreakdown = "";
      list.style.display = "grid";
      list.style.gap = "3px";
      list.style.marginTop = "4px";
      list.style.maxHeight = "180px";
      list.style.overflowY = "auto";

      const addBreakdownRow = (label: string, value: string, depth: number, title?: string) => {
        const row = document.createElement("div");
        row.style.display = "grid";
        row.style.gridTemplateColumns = "minmax(0, 1fr) auto";
        row.style.gap = "10px";
        row.style.fontSize = "11.5px";
        row.style.padding = "2px 0";
        if (depth > 0) row.style.paddingLeft = `${Math.min(5, depth) * 10}px`;
        const left = document.createElement("span");
        left.textContent = label;
        if (title) left.title = title;
        left.style.minWidth = "0";
        left.style.overflow = "hidden";
        left.style.textOverflow = "ellipsis";
        left.style.whiteSpace = "nowrap";
        left.style.color =
          depth === 0 ? "currentColor" : "color-mix(in srgb, currentColor 72%, transparent)";
        const right = document.createElement("span");
        right.textContent = value;
        right.style.fontVariantNumeric = "tabular-nums";
        right.style.whiteSpace = "nowrap";
        right.style.color = "color-mix(in srgb, currentColor 82%, transparent)";
        row.append(left, right);
        list.append(row);
      };

      addBreakdownRow(
        messages.thisSession,
        formatContributionSummary(subagentRollup.self, messages),
        0,
      );
      for (const sub of subagentRollup.subagents) {
        const name = shortSubagentLabel(sub, messages.untitledSubagent);
        addBreakdownRow(
          name,
          formatContributionSummary(sub, messages),
          sub.depth,
          `${name} (${sub.threadId})`,
        );
      }
      popover.append(list);
      if (previousBreakdownScrollTop !== null) {
        list.scrollTop = previousBreakdownScrollTop;
      }
    }
  }

  if (restoreFocusSelector) {
    popover.querySelector<HTMLElement>(restoreFocusSelector)?.focus({ preventScroll: true });
  }
}

function popoverIsOpen(popover: HTMLDivElement): boolean {
  try {
    if (popover.matches(":popover-open")) return true;
    if (typeof popover.showPopover === "function") return false;
  } catch {
    // Older browsers and jsdom do not implement the :popover-open selector.
  }
  return !popover.hidden;
}

/** Background usage refreshes include descendants only when the user opted in or opened details. */
export function rendererUsageControlWantsSubagents(
  control: RendererUsageControl | null | undefined,
): boolean {
  if (!control) return false;
  return Boolean(controlStates.get(control)?.includeSubagents || popoverIsOpen(control.popover));
}

function positionPopover(control: Pick<RendererUsageControl, "trigger" | "popover">): void {
  const triggerRect = control.trigger.getBoundingClientRect();
  const width = Math.min(320, Math.max(260, window.innerWidth - 24));
  const left = Math.max(12, Math.min(triggerRect.left, window.innerWidth - width - 12));
  control.popover.style.width = `${width}px`;
  control.popover.style.left = `${left}px`;
  control.popover.style.right = "auto";
  control.popover.style.top = "auto";
  control.popover.style.bottom = `${Math.max(12, window.innerHeight - triggerRect.top + 8)}px`;
}

function closePopover(control: Pick<RendererUsageControl, "trigger" | "popover">): void {
  if (popoverIsOpen(control.popover) && typeof control.popover.hidePopover === "function") {
    control.popover.hidePopover();
  }
  control.popover.hidden = true;
  control.trigger.setAttribute("aria-expanded", "false");
}

function openPopover(control: Pick<RendererUsageControl, "trigger" | "popover" | "onOpen">): void {
  const wasOpen = control.trigger.getAttribute("aria-expanded") === "true";
  positionPopover(control);
  control.popover.hidden = false;
  if (typeof control.popover.showPopover === "function" && !popoverIsOpen(control.popover)) {
    control.popover.showPopover();
  }
  control.trigger.setAttribute("aria-expanded", "true");
  if (!wasOpen) control.onOpen?.();
}

function togglePopover(
  control: Pick<RendererUsageControl, "trigger" | "popover" | "onOpen">,
): void {
  if (control.trigger.getAttribute("aria-expanded") === "true") closePopover(control);
  else openPopover(control);
}

export function mountRendererUsageControl(
  composerId: string,
  locale: RendererSettingsLocale = "en",
): RendererUsageControl {
  ensureRendererTriggerChipStyle(document);
  const messages = rendererUsageMessages(locale);

  const root = document.createElement("div");
  root.dataset.codexhostUsageControl = composerId;
  root.className = "relative min-w-0";
  root.style.display = "none";
  root.style.alignItems = "center";
  root.style.alignSelf = "center";
  root.style.height = "28px";
  root.style.verticalAlign = "middle";
  applyRendererTriggerChipSqueezeRoot(root, rendererUsageTriggerMaxWidth(), "40px");

  const trigger = document.createElement("button");
  trigger.className = TRIGGER_CHIP_CLASS;
  trigger.type = "button";
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-label", messages.threadUsage);
  trigger.title = messages.threadUsage;
  // Usage is secondary metadata, not a primary composer action. Keep the
  // compact, muted treatment used by the previous Composer integration while
  // avoiding Codex's private trigger class names.
  trigger.style.color = "var(--color-text-tertiary, #8f8f8f)";
  trigger.style.gap = "4px";
  applyRendererTriggerChipSqueezeTrigger(trigger);
  // Match the 28px height shared by the Model/Permission-mode/Agent triggers
  // it sits next to — a shorter box here previously threw off the row's
  // vertical alignment (visible as Usage sitting a few px lower than its
  // neighbors), whether the host lays this row out as flex or inline content.
  trigger.style.height = "28px";
  trigger.style.padding = "0 8px";
  trigger.style.verticalAlign = "middle";
  trigger.style.fontSize = "12px";
  trigger.style.lineHeight = "16px";
  trigger.style.fontVariantNumeric = "tabular-nums";
  trigger.style.letterSpacing = "0";

  const icon = document.createElement("span");
  icon.dataset.codexhostUsageIcon = "";
  icon.style.display = "none";
  icon.style.alignItems = "center";
  icon.append(createElement(Activity, { width: 16, height: 16, "aria-hidden": "true" }));

  const label = document.createElement("span");
  label.dataset.codexhostUsageLabel = "";
  label.style.display = "inline-block";
  label.style.maxWidth = "100%";
  label.style.overflow = "hidden";
  label.style.textOverflow = "ellipsis";
  label.style.whiteSpace = "nowrap";
  trigger.append(icon, label);

  const popover = document.createElement("div");
  popover.id = `${composerId}-usage-popover`;
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", messages.threadUsageDetails);
  popover.setAttribute("popover", "auto");
  popover.hidden = typeof popover.showPopover !== "function";
  popover.style.position = "fixed";
  popover.style.boxSizing = "border-box";
  popover.style.margin = "0";
  popover.style.inset = "auto";
  popover.style.width = "260px";
  popover.style.maxWidth = "min(320px, calc(100vw - 24px))";
  popover.style.padding = "10px 12px";
  applyRendererPopoverChrome(popover);
  popover.style.font = "13px/1.35 system-ui, sans-serif";
  popover.style.letterSpacing = "0";
  popover.style.zIndex = "2147483647";
  trigger.setAttribute("aria-controls", popover.id);

  let placementReference: Element | null = null;
  const control: RendererUsageControl = {
    root,
    trigger,
    popover,
    anchor: null,
    label,
    locale,
    onOpen: null,
    dispose() {
      closePopover(control);
      if (closeTimer !== null) window.clearTimeout(closeTimer);
      root.remove();
      popover.remove();
      placementReference = null;
    },
    place(anchor) {
      if (!anchor?.parentElement) return false;
      const container = anchor.parentElement;
      if (
        control.anchor === anchor &&
        placementReference === anchor &&
        root.parentElement === container &&
        root.nextElementSibling === anchor
      ) {
        return true;
      }
      control.anchor = anchor;
      placementReference = anchor;
      container.insertBefore(root, anchor);
      return true;
    },
  };

  let closeTimer: number | null = null;
  const cancelClose = (): void => {
    if (closeTimer === null) return;
    window.clearTimeout(closeTimer);
    closeTimer = null;
  };
  const scheduleClose = (): void => {
    cancelClose();
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      if (!trigger.matches(":hover") && !popover.matches(":hover")) closePopover(control);
    }, 140);
  };

  trigger.addEventListener("click", () => togglePopover(control));
  trigger.addEventListener("pointerenter", () => {
    cancelClose();
    openPopover(control);
  });
  trigger.addEventListener("pointerleave", scheduleClose);
  trigger.addEventListener("focus", () => {
    cancelClose();
    openPopover(control);
  });
  trigger.addEventListener("blur", scheduleClose);
  popover.addEventListener("pointerenter", cancelClose);
  popover.addEventListener("pointerleave", scheduleClose);
  popover.addEventListener("toggle", () => {
    const open = popoverIsOpen(popover);
    trigger.setAttribute("aria-expanded", String(open));
  });
  root.append(trigger);
  document.body.append(popover);

  return control;
}

export function renderRendererUsageControl(
  control: RendererUsageControl,
  usage: ThreadUsageSnapshot | null,
  locale: RendererSettingsLocale = control.locale,
  subagentRollup: ThreadUsageSubagentRollup | null = null,
): boolean {
  control.locale = locale;
  let state = controlStates.get(control);
  if (!state) {
    state = {
      usage,
      subagentRollup,
      includeSubagents: readIncludeSubagentsPreference(),
      breakdownExpanded: false,
    };
    controlStates.set(control, state);
  } else {
    state.usage = usage;
    state.subagentRollup = subagentRollup;
  }
  const messages = rendererUsageMessages(locale);
  control.popover.setAttribute("aria-label", messages.threadUsageDetails);
  const includeActive = state.includeSubagents && subagentRollup !== null;
  const cacheHitRatePercent = usage?.cacheHitRatePercent;
  const outputTokensPerSecond = usage?.outputTokensPerSecond;
  const effectiveCostText =
    includeActive && subagentRollup.totalCostUsd !== undefined
      ? formatRollupCost(
          subagentRollup.totalCostUsd,
          Boolean(subagentRollup.incomplete || subagentRollup.unpricedModels?.length),
        )
      : usage && usage.totalCostUsd !== undefined
        ? formatUsageCost({ ...usage, totalCostUsd: usage.totalCostUsd })
        : null;
  const tokenSource = includeActive ? subagentRollup : usage;
  const hasContext =
    usage?.contextUsedTokens !== undefined && usage.contextWindowTokens !== undefined;
  const hasTokenUsage =
    tokenSource?.totalTokens !== undefined ||
    tokenSource?.inputTokens !== undefined ||
    tokenSource?.cachedInputTokens !== undefined ||
    tokenSource?.cacheWriteInputTokens !== undefined ||
    tokenSource?.outputTokens !== undefined;
  const visible = rendererUsageHasDisplayData(usage, subagentRollup);
  control.root.style.display = visible ? "inline-flex" : "none";
  if (!visible) {
    closePopover(control);
    return false;
  }

  const summary = [
    usage?.totalCredits !== undefined ? formatRendererCredits(usage.totalCredits) : null,
    cacheHitRatePercent !== undefined
      ? `${messages.cacheHitSummary} ${formatRendererCacheHitRate(cacheHitRatePercent)}`
      : null,
    outputTokensPerSecond !== undefined
      ? formatRendererTokenRate(outputTokensPerSecond, locale)
      : usage?.apiOutputTokensPerSecond !== undefined
        ? `API ${formatRendererTokenRate(usage.apiOutputTokensPerSecond, locale)}`
        : null,
    effectiveCostText,
  ].filter((value): value is string => value !== null);
  const contextPercent = usage?.contextUsagePercent;
  if (contextPercent !== undefined && summary.length === 0) summary.push(messages.usage);
  if (
    summary.length === 0 &&
    hasContext &&
    usage?.contextWindowTokens !== undefined &&
    usage.contextWindowTokens > 0
  ) {
    summary.push(
      formatRendererContextSummary(usage.contextUsedTokens ?? 0, usage.contextWindowTokens),
    );
  }
  if (summary.length === 0 && tokenSource?.totalTokens !== undefined) {
    summary.push(`${formatRendererTokenCount(tokenSource.totalTokens)} ${messages.tokensSummary}`);
  }
  if (summary.length === 0 && hasTokenUsage) {
    summary.push(
      `${formatRendererTokenCount((tokenSource?.inputTokens ?? 0) + (tokenSource?.outputTokens ?? 0))} ${messages.tokensSummary}`,
    );
  }
  const compactSummary = summary.join(" · ") || messages.usage;
  const accessibleSummary = `${messages.threadUsage}: ${compactSummary}${
    contextPercent !== undefined ? `; ${messages.context} ${decimal(contextPercent, 1)}%` : ""
  }`;
  applyRendererTriggerChipSqueezeRoot(control.root, rendererUsageTriggerMaxWidth(), "40px");
  applyRendererTriggerChipSqueezeTrigger(control.trigger);
  control.trigger.setAttribute("aria-label", accessibleSummary);
  control.trigger.title = accessibleSummary;
  control.label.textContent = compactSummary;
  renderDetails(control, usage, subagentRollup, state, messages, locale);
  return true;
}

const subagentInspectUnsupportedManagers = new WeakSet<object>();

/**
 * Calls `codexhost/thread/usage/inspect` and transparently falls back to legacy params when an
 * older Host rejects the optional `includeSubagents` field with `-32602`.
 */
export async function sendRendererThreadUsageInspect(
  manager: { sendRequest(method: string, params: unknown): Promise<unknown> },
  method: string,
  input: ThreadUsageInspectionParams,
): Promise<ThreadUsageInspection> {
  const omitSubagents = (value: ThreadUsageInspectionParams): ThreadUsageInspectionParams => {
    const { includeSubagents: _omit, ...rest } = value;
    void _omit;
    return rest;
  };
  const params = threadUsageInspectionParamsSchema.parse(
    subagentInspectUnsupportedManagers.has(manager) ? omitSubagents(input) : input,
  );
  try {
    return threadUsageInspectionSchema.parse(await manager.sendRequest(method, params));
  } catch (error) {
    const invalidParams =
      (typeof error === "object" && error !== null && "code" in error && error.code === -32602) ||
      (error instanceof Error && error.message.includes("Invalid Thread Usage inspection params"));
    if (params.includeSubagents && invalidParams) {
      const fallback = threadUsageInspectionSchema.parse(
        await manager.sendRequest(method, omitSubagents(params)),
      );
      subagentInspectUnsupportedManagers.add(manager);
      return fallback;
    }
    throw error;
  }
}

import {
  isAbsoluteStoragePath,
  type ManagedWorktreeEntry,
  type ManagedWorktreeStatus,
  type StorageCacheCleanParams,
  type StorageCacheCleanResult,
  type StorageOpenFolderParams,
  type StorageOpenFolderResult,
  type StorageSummaryParams,
  type StorageSummaryResult,
  type WorktreeStorageCleanParams,
  type WorktreeStorageCleanResult,
  type WorktreeStorageListParams,
  type WorktreeStorageListResult,
  type WorktreeStorageSettings,
  type WorktreeStorageSettingsSetParams,
} from "@codexhost/shared-contracts";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { createHelpTooltip, createPreferenceGroup, preferenceId } from "./preference-ui.js";

export interface StorageWorktreesClient {
  getWorktreeStorageSettings?(): Promise<WorktreeStorageSettings>;
  setWorktreeStorageSettings?(
    input: WorktreeStorageSettingsSetParams,
  ): Promise<WorktreeStorageSettings>;
  listManagedWorktrees?(input?: WorktreeStorageListParams): Promise<WorktreeStorageListResult>;
  cleanManagedWorktrees?(input: WorktreeStorageCleanParams): Promise<WorktreeStorageCleanResult>;
  getStorageSummary?(input?: StorageSummaryParams): Promise<StorageSummaryResult>;
  cleanStorageCache?(input?: StorageCacheCleanParams): Promise<StorageCacheCleanResult>;
  openStorageFolder?(input: StorageOpenFolderParams): Promise<StorageOpenFolderResult>;
}

const BTN_SECONDARY =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs leading-4 font-medium text-settings-text transition-colors hover:bg-settings-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";
const BTN_GHOST =
  "inline-flex h-7 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md border-0 bg-transparent px-2 text-xs leading-4 font-medium text-settings-muted transition-colors hover:bg-settings-surface-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent bg-settings-primary px-2.5 text-xs leading-4 font-medium text-settings-primary-text transition-colors hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";
const BTN_DANGER =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent bg-settings-danger px-2.5 text-xs leading-4 font-medium text-white transition-colors hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";
const BTN_ICON =
  "inline-flex size-8 pointer-coarse:size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-settings-border bg-settings-panel text-settings-muted transition-colors hover:bg-settings-surface-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";
// Visual reference: PickUI `affectui-dialog` (MIT) — crisp hairline dialog with bottom-sheet mobile adaptation.
const DIALOG_CLASS =
  "m-auto w-[min(640px,calc(100vw-24px))] max-h-[82vh] max-sm:mb-0 max-sm:mt-auto max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-2xl overflow-hidden rounded-2xl border border-settings-border bg-settings-panel p-0 text-settings-text shadow-[0_20px_50px_rgb(0_0_0/0.35)] backdrop:bg-black/50";
const DIALOG_SMALL_CLASS =
  "m-auto w-[min(460px,calc(100vw-24px))] max-sm:mb-0 max-sm:mt-auto max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-2xl overflow-hidden rounded-2xl border border-settings-border bg-settings-panel p-0 text-settings-text shadow-[0_20px_50px_rgb(0_0_0/0.35)] backdrop:bg-black/50";

const STATUS_BADGE_CLASSES: Record<ManagedWorktreeStatus, string> = {
  active:
    "inline-flex items-center rounded-full bg-settings-focus/15 px-2 py-0.5 text-[11px] font-medium text-settings-focus",
  dirty:
    "inline-flex items-center rounded-full bg-settings-warning/15 px-2 py-0.5 text-[11px] font-medium text-settings-warning",
  "clean-merged":
    "inline-flex items-center rounded-full bg-settings-success/15 px-2 py-0.5 text-[11px] font-medium text-settings-success",
  clean:
    "inline-flex items-center rounded-full bg-settings-surface px-2 py-0.5 text-[11px] font-medium text-settings-muted ring-1 ring-settings-border ring-inset",
};

/**
 * Determine whether the current client is running locally (Codex Desktop, Tauri, or loopback Web)
 * so "Open folder" only triggers native OS folder opening on the local machine and gracefully
 * degrades to "Copy path" on remote/LAN/relay Web access.
 */
export function canOpenLocalFolder(owner: Window): boolean {
  const hostHints = owner as Window & {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
    electronBridge?: unknown;
  };
  if (hostHints.__TAURI__ || hostHints.__TAURI_INTERNALS__ || hostHints.electronBridge) {
    return true;
  }
  const protocol = owner.location?.protocol?.toLowerCase() ?? "";
  if (
    protocol === "file:" ||
    protocol === "app:" ||
    protocol === "tauri:" ||
    protocol === "codex:"
  ) {
    return true;
  }
  const rawHost = (owner.location?.hostname ?? "").toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    rawHost === "localhost" ||
    rawHost === "127.0.0.1" ||
    rawHost === "::1" ||
    rawHost === "0.0.0.0" ||
    rawHost.endsWith(".localhost")
  );
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const decimals = index === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[index]}`;
}

function makeButton(
  document: Document,
  label: string,
  className: string,
  icon?: RendererSettingsIconName,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  if (icon) {
    button.dataset.buttonIcon = icon;
    button.append(createRendererSettingsIcon(icon, 14));
  }
  const span = document.createElement("span");
  span.dataset.buttonLabel = "true";
  span.textContent = label;
  button.append(span);
  return button;
}

function setButtonLabel(button: HTMLButtonElement, label: string): void {
  const span = button.querySelector<HTMLElement>('[data-button-label="true"]');
  if (span) span.textContent = label;
  else button.textContent = label;
}

type ThinkingTone = "accent" | "warning" | "danger" | "neutral";

const THINKING_TONE_VARS: Record<ThinkingTone, string> = {
  accent: "var(--settings-focus)",
  warning: "var(--settings-warning)",
  danger: "var(--settings-danger)",
  neutral: "var(--settings-muted)",
};

/**
 * Compact 3x3 diagonal-wave dot indicator with shimmering status label and live elapsed timer,
 * adapted from BoardUI AgentThinking (MIT — https://github.com/BoardUI/boardui).
 */
function createBoardDotsGrid(document: Document): HTMLElement {
  const grid = document.createElement("span");
  grid.className = "codexhost-thinking__dots";
  grid.setAttribute("aria-hidden", "true");
  grid.dataset.settingsBoardDots = "true";
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      const dot = document.createElement("span");
      dot.className = "codexhost-thinking__dot";
      dot.style.setProperty("--dot-diag", String(row + col));
      grid.append(dot);
    }
  }
  return grid;
}

interface ThinkingIndicatorHandle {
  readonly root: HTMLElement;
  start(label: string, tone?: ThinkingTone): void;
  stop(): void;
  dispose(): void;
}

function createThinkingIndicator(document: Document, owner: Window): ThinkingIndicatorHandle {
  const root = document.createElement("div");
  root.className = "codexhost-thinking";
  root.setAttribute("role", "status");
  root.dataset.storageThinking = "true";
  root.hidden = true;

  const dots = createBoardDotsGrid(document);
  const labelEl = document.createElement("span");
  labelEl.className = "codexhost-thinking__label";
  const timerEl = document.createElement("span");
  timerEl.className = "codexhost-thinking__timer";
  root.append(dots, labelEl, timerEl);

  let timerId: number | undefined;
  let startedAt = 0;

  const stopTimer = (): void => {
    if (timerId !== undefined) {
      owner.clearInterval(timerId);
      timerId = undefined;
    }
  };

  return {
    root,
    start(label, tone = "accent") {
      root.style.setProperty("--codexhost-thinking-tone", THINKING_TONE_VARS[tone]);
      labelEl.textContent = label;
      root.hidden = false;
      if (timerId === undefined) {
        startedAt = Date.now();
        timerEl.textContent = "0.0s";
        timerId = owner.setInterval(() => {
          const elapsed = (Date.now() - startedAt) / 1000;
          timerEl.textContent = `${elapsed.toFixed(1)}s`;
        }, 100);
      }
    },
    stop() {
      stopTimer();
      root.hidden = true;
      labelEl.textContent = "";
      timerEl.textContent = "";
    },
    dispose() {
      stopTimer();
    },
  };
}

function setButtonLoading(button: HTMLButtonElement, loading: boolean, label: string): void {
  setButtonLabel(button, label);
  if (loading) {
    button.setAttribute("aria-busy", "true");
  } else {
    button.removeAttribute("aria-busy");
  }
}

/**
 * Slim horizontal storage meter visually inspired by PickUI `coss-ui-meter` (MIT):
 * crisp label + tabular-nums percentage above a 6px pill track with smooth fill transition.
 */
interface StorageMeterHandle {
  readonly root: HTMLElement;
  update(opts: {
    readonly visible: boolean;
    readonly label: string;
    readonly value: number;
    readonly max: number;
    readonly tone: "accent" | "warning" | "neutral";
  }): void;
}

function createStorageMeter(document: Document): StorageMeterHandle {
  const root = document.createElement("div");
  root.className = "mt-1.5 flex w-full max-w-[360px] flex-col gap-1";
  root.hidden = true;

  const meta = document.createElement("div");
  meta.className =
    "flex items-center justify-between gap-2 text-[11px] leading-4 text-settings-muted";
  const labelEl = document.createElement("span");
  labelEl.className = "min-w-0 truncate tabular-nums";
  const pctEl = document.createElement("span");
  pctEl.className = "shrink-0 font-medium text-settings-text tabular-nums";
  meta.append(labelEl, pctEl);

  const track = document.createElement("div");
  track.setAttribute("role", "meter");
  track.setAttribute("aria-valuemin", "0");
  track.className = "block h-1 w-full overflow-hidden rounded-full bg-settings-surface-hover";
  const indicator = document.createElement("div");
  indicator.className = "h-full rounded-full transition-[width] duration-300 ease-out";
  indicator.style.width = "0%";
  track.append(indicator);
  root.append(meta, track);

  const toneClass: Record<"accent" | "warning" | "neutral", string> = {
    accent: "bg-settings-focus",
    warning: "bg-settings-warning/80",
    neutral: "bg-settings-subtle",
  };

  return {
    root,
    update({ visible, label, value, max, tone }) {
      root.hidden = !visible;
      if (!visible) return;
      const safeMax = Math.max(1, max);
      const clamped = Math.max(0, Math.min(value, safeMax));
      const pct = Math.round((clamped / safeMax) * 100);
      labelEl.textContent = label;
      pctEl.textContent = `${pct}%`;
      track.setAttribute("aria-valuemax", String(safeMax));
      track.setAttribute("aria-valuenow", String(clamped));
      track.setAttribute("aria-label", label);
      indicator.className = `h-full rounded-full transition-[width] duration-300 ease-out ${toneClass[tone]}`;
      indicator.style.width = `${clamped > 0 ? Math.max(4, pct) : 0}%`;
    },
  };
}

function openDialogModal(dialog: HTMLDialogElement): void {
  dialog.tabIndex = -1;
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
  dialog.focus({ preventScroll: true });
}

function closeDialogModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === "function") {
    dialog.close();
  } else {
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new Event("close"));
  }
}

async function copyTextToClipboard(owner: Window, text: string): Promise<boolean> {
  try {
    if (owner.navigator?.clipboard?.writeText) {
      await owner.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  try {
    const doc = owner.document;
    const area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    doc.body.append(area);
    area.select();
    const ok = doc.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function mountStorageWorktreesControls(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getClient: () => StorageWorktreesClient | null,
): () => void {
  const { content, signal } = context;
  const document = content.ownerDocument;
  const owner = document.defaultView;
  if (!owner) return () => undefined;

  const clientCheck = getClient();
  if (clientCheck && typeof clientCheck.getWorktreeStorageSettings !== "function") {
    // Minimal test stubs that only implement LoadedSessionsClient do not render storage controls.
    return () => undefined;
  }

  const copy = messages.storageWorktrees;
  const localMode = canOpenLocalFolder(owner);
  const openOrCopyLabel = localMode ? copy.openFolder : copy.copyPath;
  const openOrCopyIcon: RendererSettingsIconName = localMode ? "folder-open" : "copy";

  const { group, header, card } = createPreferenceGroup(document, copy.sectionTitle);
  card.className = "rounded-[12px] border border-settings-border bg-settings-panel";
  group.dataset.storageWorktreesSection = "true";

  // Transient inline status feedback + BoardUI live thinking status + on-demand space measure trigger.
  const headerRight = document.createElement("div");
  headerRight.className = "ml-auto flex min-w-0 items-center gap-2";
  const headerThinking = createThinkingIndicator(document, owner);
  const feedback = document.createElement("div");
  feedback.setAttribute("role", "status");
  feedback.className =
    "min-w-0 truncate text-xs leading-[18px] text-settings-muted data-[tone=error]:text-settings-danger data-[tone=success]:text-settings-success";
  feedback.hidden = true;
  const measureSizesButton = makeButton(document, copy.measureSizesButton, BTN_GHOST, "refresh");
  measureSizesButton.dataset.storageAction = "measure-sizes";
  measureSizesButton.disabled = true;
  headerRight.append(headerThinking.root, feedback, measureSizesButton);
  header.append(headerRight);

  let disposed = false;
  let feedbackTimer: number | undefined;
  const showFeedback = (text: string, tone: "neutral" | "success" | "error" = "neutral"): void => {
    if (disposed) return;
    feedback.dataset.tone = tone;
    feedback.textContent = text;
    feedback.title = text;
    feedback.hidden = text.length === 0;
    owner.clearTimeout(feedbackTimer);
    if (text.length > 0 && tone !== "error") {
      feedbackTimer = owner.setTimeout(() => {
        if (!disposed) feedback.hidden = true;
      }, 6_000);
    }
  };

  // --- Row 1: Worktree directory ---
  const rowDir = document.createElement("div");
  rowDir.className =
    "flex min-h-[60px] flex-col gap-3 border-t border-settings-divider px-4 py-3 first:border-t-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6";
  const dirCopy = document.createElement("div");
  dirCopy.className = "flex min-w-0 flex-1 flex-col gap-1";
  const dirHeader = document.createElement("div");
  dirHeader.className = "flex flex-wrap items-center gap-1.5";
  const dirTitle = document.createElement("span");
  dirTitle.className = "text-[13px] leading-5 font-medium text-settings-text";
  dirTitle.textContent = copy.directoryTitle;
  const dirBadge = document.createElement("span");
  dirBadge.className =
    "inline-flex items-center rounded-full bg-settings-surface px-2 py-0.5 text-[11px] font-medium text-settings-muted ring-1 ring-settings-border ring-inset data-[kind=env]:bg-settings-warning/15 data-[kind=env]:text-settings-warning data-[kind=env]:ring-transparent";
  dirBadge.hidden = true;
  dirHeader.append(
    dirTitle,
    createHelpTooltip(document, copy.directoryHelpLabel, copy.directoryHelpLines),
    dirBadge,
  );
  const dirPathEl = document.createElement("div");
  dirPathEl.className = "min-w-0 truncate font-mono text-xs leading-[18px] text-settings-muted";
  dirPathEl.textContent = "—";
  dirCopy.append(dirHeader, dirPathEl);

  const dirActions = document.createElement("div");
  dirActions.className = "flex shrink-0 flex-wrap items-center gap-1.5";
  const openDirButton = makeButton(document, openOrCopyLabel, BTN_SECONDARY, openOrCopyIcon);
  openDirButton.dataset.storageAction = "open-worktrees-dir";
  openDirButton.disabled = true;
  const changeDirButton = makeButton(document, copy.changeDir, BTN_SECONDARY);
  changeDirButton.dataset.storageAction = "change-worktrees-dir";
  changeDirButton.disabled = true;
  const restoreDirButton = makeButton(document, copy.restoreDefault, BTN_SECONDARY, "undo");
  restoreDirButton.dataset.storageAction = "restore-worktrees-dir";
  restoreDirButton.hidden = true;
  dirActions.append(openDirButton, changeDirButton, restoreDirButton);
  rowDir.append(dirCopy, dirActions);

  // --- Row 2: Managed worktrees ---
  const rowWorktrees = document.createElement("div");
  rowWorktrees.className =
    "flex min-h-[60px] flex-col gap-3 border-t border-settings-divider px-4 py-3 first:border-t-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6";
  const wtCopy = document.createElement("div");
  wtCopy.className = "flex min-w-0 flex-1 flex-col gap-1";
  const wtHeader = document.createElement("div");
  wtHeader.className = "flex flex-wrap items-center gap-1.5";
  const wtTitle = document.createElement("span");
  wtTitle.className = "text-[13px] leading-5 font-medium text-settings-text";
  wtTitle.textContent = copy.worktreesTitle;
  const wtLegacyBadge = document.createElement("span");
  wtLegacyBadge.className =
    "inline-flex items-center rounded-full bg-settings-warning/15 px-2 py-0.5 text-[11px] font-medium text-settings-warning tabular-nums";
  wtLegacyBadge.hidden = true;
  wtHeader.append(wtTitle, wtLegacyBadge);
  const wtSummaryEl = document.createElement("div");
  wtSummaryEl.className = "text-xs leading-[18px] text-settings-muted tabular-nums";
  wtSummaryEl.textContent = copy.worktreesLoading;
  const wtMeter = createStorageMeter(document);
  wtCopy.append(wtHeader, wtSummaryEl, wtMeter.root);

  const wtActions = document.createElement("div");
  wtActions.className = "flex shrink-0 flex-wrap items-center gap-1.5";
  const manageButton = makeButton(document, copy.manageButton, BTN_SECONDARY);
  manageButton.dataset.storageAction = "manage-worktrees";
  manageButton.disabled = true;
  const cleanAllButton = makeButton(document, copy.cleanAllButton, BTN_PRIMARY, "trash");
  cleanAllButton.dataset.storageAction = "clean-worktrees";
  cleanAllButton.disabled = true;
  wtActions.append(manageButton, cleanAllButton);
  rowWorktrees.append(wtCopy, wtActions);

  // --- Row 3: CodexHost data & cache ---
  const rowData = document.createElement("div");
  rowData.className =
    "flex min-h-[60px] flex-col gap-3 border-t border-settings-divider px-4 py-3 first:border-t-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6";
  const dataCopy = document.createElement("div");
  dataCopy.className = "flex min-w-0 flex-1 flex-col gap-1";
  const dataTitle = document.createElement("span");
  dataTitle.className = "text-[13px] leading-5 font-medium text-settings-text";
  dataTitle.textContent = copy.dataTitle;
  const dataSummaryEl = document.createElement("div");
  dataSummaryEl.className = "text-xs leading-[18px] text-settings-muted tabular-nums";
  dataSummaryEl.textContent = copy.dataLoading;
  const dataMeter = createStorageMeter(document);
  dataCopy.append(dataTitle, dataSummaryEl, dataMeter.root);

  const dataActions = document.createElement("div");
  dataActions.className = "flex shrink-0 flex-wrap items-center gap-1.5";
  const openDataButton = makeButton(document, openOrCopyLabel, BTN_SECONDARY, openOrCopyIcon);
  openDataButton.dataset.storageAction = "open-data-dir";
  openDataButton.disabled = true;
  const cleanCacheButton = makeButton(document, copy.cleanCacheButton, BTN_SECONDARY, "trash");
  cleanCacheButton.dataset.storageAction = "clean-cache";
  cleanCacheButton.disabled = true;
  dataActions.append(openDataButton, cleanCacheButton);
  rowData.append(dataCopy, dataActions);

  card.append(rowDir, rowWorktrees, rowData);
  content.append(group);

  // --- State ---
  let settings: WorktreeStorageSettings | null = null;
  let worktrees: WorktreeStorageListResult | null = null;
  let summary: StorageSummaryResult | null = null;
  let sizingInProgress = false;
  let cleaningSafe = false;
  let cleaningCache = false;
  let restoringDefault = false;
  const deletingPaths = new Map<string, { readonly label: string; readonly tone: ThinkingTone }>();
  const recentlyDeletedPaths = new Set<string>();
  let deleteBatchRemoved = 0;
  let deleteBatchError: string | null = null;
  let listGeneration = 0;
  let sizeGeneration = 0;
  let activeManageDialog: { render: () => void; close: () => void } | null = null;

  const rebuildWorktreesSnapshot = (
    snapshot: WorktreeStorageListResult,
    excludedPaths: ReadonlySet<string>,
  ): WorktreeStorageListResult => {
    if (excludedPaths.size === 0) return snapshot;
    const remaining = snapshot.entries.filter((item) => !excludedPaths.has(item.path));
    if (remaining.length === snapshot.entries.length) return snapshot;
    let cleanableCount = 0;
    let recentCleanCount = 0;
    let dirtyCount = 0;
    let activeCount = 0;
    let legacyCount = 0;
    let totalBytes = 0;
    let cleanableBytes = 0;
    for (const entry of remaining) {
      if (entry.isLegacyLocation) legacyCount += 1;
      if (entry.status === "active") {
        activeCount += 1;
      } else if (entry.status === "dirty") {
        dirtyCount += 1;
      } else if (entry.isRecent) {
        recentCleanCount += 1;
      } else {
        cleanableCount += 1;
        if (entry.sizeBytes !== null) cleanableBytes += entry.sizeBytes;
      }
      if (entry.sizeBytes !== null) totalBytes += entry.sizeBytes;
    }
    return {
      ...snapshot,
      entries: remaining,
      totalCount: remaining.length,
      cleanableCount,
      recentCleanCount,
      dirtyCount,
      activeCount,
      legacyCount,
      totalBytes: snapshot.sizesIncluded ? totalBytes : null,
      cleanableBytes: snapshot.sizesIncluded ? cleanableBytes : null,
    };
  };

  const resolveActiveThinking = (
    scope: "header" | "modal",
  ): { readonly label: string; readonly tone: ThinkingTone } | null => {
    if (deletingPaths.size === 1) {
      const only = deletingPaths.values().next().value!;
      return {
        label: `${copy.deletingButton} ${only.label}`.trim(),
        tone: only.tone,
      };
    }
    if (deletingPaths.size > 1) {
      let hasDanger = false;
      for (const item of deletingPaths.values()) {
        if (item.tone === "danger") {
          hasDanger = true;
          break;
        }
      }
      return {
        label: copy.deletingMultiple(deletingPaths.size),
        tone: hasDanger ? "danger" : "warning",
      };
    }
    if (cleaningSafe) {
      return { label: copy.cleaningButton, tone: "warning" };
    }
    if (scope === "header" && cleaningCache) {
      return { label: copy.cleaningCacheButton, tone: "warning" };
    }
    if (sizingInProgress) {
      return { label: copy.measuringSizesButton, tone: "accent" };
    }
    if (scope === "header" && restoringDefault) {
      return { label: copy.restoringDefault, tone: "accent" };
    }
    return null;
  };

  const openOrCopyPath = async (targetPath: string): Promise<void> => {
    if (!localMode) {
      const copied = await copyTextToClipboard(owner, targetPath);
      showFeedback(copied ? copy.copiedPath : copy.copyPathFailed, copied ? "success" : "error");
      return;
    }
    const client = getClient();
    if (!client?.openStorageFolder) {
      const copied = await copyTextToClipboard(owner, targetPath);
      showFeedback(copied ? copy.copiedPath : copy.copyPathFailed, copied ? "success" : "error");
      return;
    }
    try {
      const res = await client.openStorageFolder({ path: targetPath });
      if (!res.opened && res.reason === "not-found") {
        showFeedback(copy.folderNotFound, "neutral");
      }
    } catch (error) {
      showFeedback(
        `${copy.openFolderFailed} ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };

  const renderRows = (): void => {
    const hasDeleting = deletingPaths.size > 0;

    // Row 1
    if (settings) {
      dirPathEl.textContent = settings.effectiveDir;
      dirPathEl.title = settings.effectiveDir;
      openDirButton.disabled = false;
      if (settings.envOverrideDir) {
        dirBadge.textContent = copy.directoryEnvOverrideBadge;
        dirBadge.dataset.kind = "env";
        dirBadge.title = copy.directoryEnvOverrideHint;
        dirBadge.hidden = false;
        changeDirButton.disabled = true;
        changeDirButton.title = copy.directoryEnvOverrideHint;
        restoreDirButton.hidden = true;
      } else if (settings.configuredDir) {
        dirBadge.textContent = copy.directoryCustomBadge;
        dirBadge.dataset.kind = "custom";
        dirBadge.title = "";
        dirBadge.hidden = false;
        changeDirButton.disabled = restoringDefault;
        changeDirButton.title = "";
        restoreDirButton.hidden = false;
        restoreDirButton.disabled = restoringDefault;
      } else {
        dirBadge.textContent = copy.directoryDefaultBadge;
        dirBadge.dataset.kind = "default";
        dirBadge.title = "";
        dirBadge.hidden = false;
        changeDirButton.disabled = restoringDefault;
        changeDirButton.title = "";
        restoreDirButton.hidden = true;
      }
    }

    // Sync header live thinking status (BoardUI #5 3x3 wave + shimmer + timer, colored by operation tone)
    const headerStatus = resolveActiveThinking("header");
    if (headerStatus) {
      feedback.hidden = true;
      headerThinking.start(headerStatus.label, headerStatus.tone);
    } else {
      headerThinking.stop();
    }

    // Header "Measure space" button (hidden while live thinking indicator is active to avoid duplicate status)
    const hasMeasuredSizes = Boolean(worktrees?.sizesIncluded || summary?.sizesIncluded);
    measureSizesButton.disabled =
      sizingInProgress || cleaningSafe || hasDeleting || (!worktrees && !summary);
    measureSizesButton.hidden = sizingInProgress;
    setButtonLabel(
      measureSizesButton,
      hasMeasuredSizes ? copy.remeasureSizesButton : copy.measureSizesButton,
    );

    // Sync row busy attributes cleanly (single #5 live thinking status lives in the section header)
    setButtonLoading(restoreDirButton, restoringDefault, copy.restoreDefault);
    setButtonLoading(cleanAllButton, cleaningSafe, copy.cleanAllButton);
    setButtonLoading(cleanCacheButton, cleaningCache, copy.cleanCacheButton);

    // Row 2
    if (worktrees) {
      manageButton.disabled = false;
      cleanAllButton.disabled = cleaningSafe || hasDeleting || worktrees.cleanableCount === 0;
      if (worktrees.legacyCount > 0) {
        wtLegacyBadge.textContent = copy.worktreesLegacyBadge(worktrees.legacyCount);
        wtLegacyBadge.hidden = false;
      } else {
        wtLegacyBadge.hidden = true;
      }
      if (worktrees.totalCount === 0) {
        wtSummaryEl.textContent = copy.worktreesEmpty;
        wtMeter.update({ visible: false, label: "", value: 0, max: 1, tone: "neutral" });
      } else {
        const totalLabel =
          worktrees.sizesIncluded && worktrees.totalBytes !== null
            ? formatStorageBytes(worktrees.totalBytes)
            : null;
        const cleanableLabel =
          worktrees.sizesIncluded && worktrees.cleanableBytes !== null
            ? formatStorageBytes(worktrees.cleanableBytes)
            : null;
        const parts = [copy.worktreesSummary(worktrees.totalCount, totalLabel)];
        if (worktrees.cleanableCount > 0) {
          parts.push(copy.worktreesCleanableSummary(worktrees.cleanableCount, cleanableLabel));
        }
        if (sizingInProgress && !worktrees.sizesIncluded) {
          parts.push(copy.worktreesSizing);
        }
        wtSummaryEl.textContent = parts.join(" · ");

        const showWtMeter =
          worktrees.sizesIncluded &&
          worktrees.totalBytes !== null &&
          worktrees.totalBytes > 0 &&
          worktrees.cleanableBytes !== null;
        wtMeter.update({
          visible: showWtMeter,
          label: showWtMeter
            ? copy.meterWorktreesCleanable(
                formatStorageBytes(worktrees.cleanableBytes!),
                formatStorageBytes(worktrees.totalBytes!),
              )
            : "",
          value: worktrees.cleanableBytes ?? 0,
          max: worktrees.totalBytes ?? 1,
          tone: (worktrees.cleanableBytes ?? 0) > 0 ? "accent" : "neutral",
        });
      }
    }

    // Row 3
    if (summary) {
      dataSummaryEl.title = summary.dataDir;
      openDataButton.disabled = false;
      cleanCacheButton.disabled = cleaningCache || summary.cleanableCacheCount === 0;
      if (summary.sizesIncluded && summary.dataDirBytes !== null) {
        const dataSize = formatStorageBytes(summary.dataDirBytes);
        const cacheSize =
          summary.cleanableCacheCount > 0 && summary.cleanableCacheBytes !== null
            ? formatStorageBytes(summary.cleanableCacheBytes)
            : null;
        dataSummaryEl.textContent = cacheSize
          ? copy.dataSummary(dataSize, cacheSize)
          : `${copy.dataSummary(dataSize, null)} · ${copy.dataNoCache}`;

        const showDataMeter =
          summary.dataDirBytes > 0 &&
          summary.cleanableCacheBytes !== null &&
          summary.cleanableCacheCount > 0;
        dataMeter.update({
          visible: showDataMeter,
          label: showDataMeter
            ? copy.meterCacheCleanable(
                formatStorageBytes(summary.cleanableCacheBytes!),
                formatStorageBytes(summary.dataDirBytes),
              )
            : "",
          value: summary.cleanableCacheBytes ?? 0,
          max: summary.dataDirBytes,
          tone: "warning",
        });
      } else {
        dataSummaryEl.textContent = sizingInProgress
          ? `${copy.dataFastSummary(summary.cleanableCacheCount)} · ${copy.worktreesSizing}`
          : copy.dataFastSummary(summary.cleanableCacheCount);
        dataMeter.update({ visible: false, label: "", value: 0, max: 1, tone: "neutral" });
      }
    }

    activeManageDialog?.render();
  };

  const refreshWorktrees = async (fetchSizes = false, forceRefresh = false): Promise<void> => {
    const client = getClient();
    if (!client?.listManagedWorktrees) return;
    const generation = ++listGeneration;
    if (!fetchSizes) {
      const fast = await client.listManagedWorktrees({ includeSizes: false });
      if (disposed || signal.aborted || generation !== listGeneration) return;
      worktrees = rebuildWorktreesSnapshot(fast, recentlyDeletedPaths);
      renderRows();
      return;
    }
    const sizingId = ++sizeGeneration;
    sizingInProgress = true;
    renderRows();
    try {
      const sized = await client.listManagedWorktrees({ includeSizes: true, forceRefresh });
      if (disposed || signal.aborted || generation !== listGeneration) return;
      worktrees = rebuildWorktreesSnapshot(sized, recentlyDeletedPaths);
    } finally {
      if (sizingId === sizeGeneration) {
        sizingInProgress = false;
        renderRows();
      }
    }
  };

  const refreshSummary = async (includeSizes = false, forceRefresh = false): Promise<void> => {
    const client = getClient();
    if (!client?.getStorageSummary) return;
    const next = await client.getStorageSummary({ includeSizes, forceRefresh });
    if (disposed || signal.aborted) return;
    summary = next;
    renderRows();
  };

  const measureAllSizes = async (forceRefresh = false): Promise<void> => {
    const client = getClient();
    if (!client || sizingInProgress || cleaningSafe || deletingPaths.size > 0) return;
    const generation = ++listGeneration;
    const sizingId = ++sizeGeneration;
    sizingInProgress = true;
    renderRows();
    try {
      const [nextWorktrees, nextSummary] = await Promise.all([
        client.listManagedWorktrees
          ? client.listManagedWorktrees({ includeSizes: true, forceRefresh })
          : Promise.resolve(worktrees),
        client.getStorageSummary
          ? client.getStorageSummary({ includeSizes: true, forceRefresh })
          : Promise.resolve(summary),
      ]);
      if (disposed || signal.aborted) return;
      if (nextWorktrees && generation === listGeneration) {
        worktrees = rebuildWorktreesSnapshot(nextWorktrees, recentlyDeletedPaths);
      }
      if (nextSummary) summary = nextSummary;
    } catch (error) {
      if (disposed || signal.aborted) return;
      showFeedback(
        `${copy.operationFailed}: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      if (sizingId === sizeGeneration) {
        sizingInProgress = false;
        renderRows();
      }
    }
  };

  const refreshAll = async (): Promise<void> => {
    const client = getClient();
    if (!client?.getWorktreeStorageSettings) {
      wtSummaryEl.textContent = copy.worktreesUnavailable;
      dataSummaryEl.textContent = copy.worktreesUnavailable;
      return;
    }
    try {
      const [nextSettings] = await Promise.all([
        client.getWorktreeStorageSettings(),
        refreshWorktrees(false),
        refreshSummary(false),
      ]);
      if (disposed || signal.aborted) return;
      settings = nextSettings;
      renderRows();
    } catch (error) {
      if (disposed || signal.aborted) return;
      const unavailable = error instanceof RendererMethodUnavailableError;
      wtSummaryEl.textContent = unavailable
        ? copy.worktreesUnavailable
        : `${copy.operationFailed}: ${error instanceof Error ? error.message : String(error)}`;
      dataSummaryEl.textContent = unavailable ? copy.worktreesUnavailable : "—";
    }
  };

  // --- Confirmation helper dialog ---
  const showConfirmDialog = (opts: {
    readonly title: string;
    readonly detail: string;
    readonly note?: string;
    readonly confirmLabel: string;
    readonly cancelLabel: string;
    readonly danger?: boolean;
  }): Promise<boolean> => {
    if (disposed || signal.aborted) return Promise.resolve(false);
    const dialog = document.createElement("dialog");
    dialog.className = DIALOG_SMALL_CLASS;
    const body = document.createElement("div");
    body.className = "flex flex-col gap-3 p-5";
    const heading = document.createElement("h2");
    heading.id = preferenceId("storage-confirm-title");
    heading.className = "m-0 text-sm leading-5 font-semibold text-settings-text";
    heading.textContent = opts.title;
    dialog.setAttribute("aria-labelledby", heading.id);

    const detail = document.createElement("p");
    detail.id = preferenceId("storage-confirm-detail");
    detail.className = "m-0 text-xs leading-5 text-settings-muted tabular-nums";
    detail.textContent = opts.detail;
    dialog.setAttribute("aria-describedby", detail.id);
    body.append(heading, detail);

    if (opts.note) {
      const note = document.createElement("p");
      note.className =
        "m-0 rounded-lg border border-settings-border bg-settings-surface px-3 py-2 text-xs leading-5 text-settings-text";
      note.textContent = opts.note;
      body.append(note);
    }

    const actions = document.createElement("div");
    actions.className = "mt-1 flex items-center justify-end gap-2";
    const cancelBtn = makeButton(document, opts.cancelLabel, BTN_SECONDARY);
    const confirmBtn = makeButton(
      document,
      opts.confirmLabel,
      opts.danger ? BTN_DANGER : BTN_PRIMARY,
    );
    confirmBtn.dataset.confirmProceed = "true";
    actions.append(cancelBtn, confirmBtn);
    body.append(actions);
    dialog.append(body);

    return new Promise((resolve) => {
      let confirmed = false;
      const onAbort = (): void => closeDialogModal(dialog);
      cancelBtn.addEventListener("click", () => closeDialogModal(dialog));
      confirmBtn.addEventListener("click", () => {
        confirmed = true;
        closeDialogModal(dialog);
      });
      dialog.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeDialogModal(dialog);
        }
      });
      dialog.addEventListener(
        "close",
        () => {
          signal.removeEventListener("abort", onAbort);
          dialog.remove();
          resolve(confirmed && !signal.aborted);
        },
        { once: true },
      );
      signal.addEventListener("abort", onAbort, { once: true });
      group.append(dialog);
      openDialogModal(dialog);
    });
  };

  // --- Change directory dialog ---
  const openChangeDirDialog = (): void => {
    if (!settings || settings.envOverrideDir || disposed) return;
    const dialog = document.createElement("dialog");
    dialog.className = DIALOG_SMALL_CLASS;
    const body = document.createElement("div");
    body.className = "flex flex-col gap-3 p-5";
    const heading = document.createElement("h2");
    heading.id = preferenceId("storage-change-dir-title");
    heading.className = "m-0 text-sm leading-5 font-semibold text-settings-text";
    heading.textContent = copy.changeDialogTitle;
    dialog.setAttribute("aria-labelledby", heading.id);

    const desc = document.createElement("p");
    desc.className = "m-0 text-xs leading-5 text-settings-muted";
    desc.textContent = copy.changeDialogDescription;

    const input = document.createElement("input");
    input.type = "text";
    input.value = settings.configuredDir ?? settings.defaultDir;
    input.placeholder = copy.changeDialogPlaceholder;
    input.className =
      "w-full min-w-0 rounded-lg border border-settings-border bg-settings-surface px-3 py-2 font-mono text-[13px] max-sm:text-base pointer-coarse:text-base text-settings-text outline-none focus:border-settings-focus";

    const err = document.createElement("div");
    err.className = "text-xs leading-[18px] text-settings-danger";
    err.hidden = true;

    const actions = document.createElement("div");
    actions.className = "mt-1 flex items-center justify-end gap-2";
    const cancelBtn = makeButton(document, copy.changeDialogCancel, BTN_SECONDARY);
    const saveBtn = makeButton(document, copy.changeDialogSave, BTN_PRIMARY);
    actions.append(cancelBtn, saveBtn);
    body.append(heading, desc, input, err, actions);
    dialog.append(body);

    let isComposing = false;
    input.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    input.addEventListener("compositionend", () => {
      isComposing = false;
    });

    const submit = async (): Promise<void> => {
      const raw = input.value.trim();
      if (!isAbsoluteStoragePath(raw)) {
        err.textContent = copy.changeDialogInvalidPath;
        err.hidden = false;
        return;
      }
      const client = getClient();
      if (!client?.setWorktreeStorageSettings) return;
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      setButtonLoading(saveBtn, true, copy.changeDialogSaving);
      err.hidden = true;
      try {
        settings = await client.setWorktreeStorageSettings({ worktreesDir: raw });
        closeDialogModal(dialog);
        showFeedback(copy.changeDialogSaved, "success");
        renderRows();
        void refreshWorktrees(false);
      } catch (error) {
        err.textContent = error instanceof Error ? error.message : String(error);
        err.hidden = false;
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
        setButtonLoading(saveBtn, false, copy.changeDialogSave);
      }
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !isComposing && !event.isComposing) {
        event.preventDefault();
        void submit();
      }
    });
    cancelBtn.addEventListener("click", () => closeDialogModal(dialog));
    saveBtn.addEventListener("click", () => void submit());
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeDialogModal(dialog);
      }
    });
    const onAbort = (): void => closeDialogModal(dialog);
    dialog.addEventListener(
      "close",
      () => {
        signal.removeEventListener("abort", onAbort);
        dialog.remove();
      },
      { once: true },
    );
    signal.addEventListener("abort", onAbort, { once: true });
    group.append(dialog);
    openDialogModal(dialog);
    input.focus();
    input.select();
  };

  // --- Safe bulk cleanup ---
  const triggerSafeClean = async (): Promise<void> => {
    const client = getClient();
    if (
      !client?.cleanManagedWorktrees ||
      !worktrees ||
      worktrees.cleanableCount === 0 ||
      cleaningSafe ||
      deletingPaths.size > 0
    ) {
      return;
    }
    const skippedCount = worktrees.totalCount - worktrees.cleanableCount;
    const freedLabel =
      worktrees.sizesIncluded && worktrees.cleanableBytes !== null
        ? formatStorageBytes(worktrees.cleanableBytes)
        : null;
    const confirmed = await showConfirmDialog({
      title: copy.cleanConfirmTitle,
      detail: copy.cleanConfirmDetail(worktrees.cleanableCount, freedLabel, skippedCount),
      note: copy.cleanConfirmKeepBranches,
      confirmLabel: copy.cleanConfirmProceed,
      cancelLabel: copy.cleanConfirmCancel,
    });
    if (!confirmed || disposed || signal.aborted || cleaningSafe || deletingPaths.size > 0) return;

    cleaningSafe = true;
    renderRows();
    try {
      const result = await client.cleanManagedWorktrees({ mode: "safe" });
      if (disposed || signal.aborted) return;
      if (result.removedCount === 0 && result.failedCount === 0) {
        showFeedback(copy.cleanResultNone, "neutral");
      } else if (result.failedCount > 0) {
        showFeedback(
          copy.cleanResultPartial(
            result.removedCount,
            result.failedCount,
            formatStorageBytes(result.freedBytes),
          ),
          "error",
        );
      } else {
        showFeedback(
          copy.cleanResultSuccess(result.removedCount, formatStorageBytes(result.freedBytes)),
          "success",
        );
      }
      recentlyDeletedPaths.clear();
      await Promise.all([refreshWorktrees(false), refreshSummary(false)]);
    } catch (error) {
      showFeedback(
        `${copy.operationFailed}: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      cleaningSafe = false;
      renderRows();
    }
  };

  // --- Single entry delete (non-blocking: multiple entries can be queued/removed concurrently) ---
  const deleteSingleEntry = async (entry: ManagedWorktreeEntry): Promise<void> => {
    const client = getClient();
    if (
      !client?.cleanManagedWorktrees ||
      entry.status === "active" ||
      cleaningSafe ||
      deletingPaths.has(entry.path)
    ) {
      return;
    }
    const label = entry.branch ?? entry.path.split(/[\\/]/u).at(-1) ?? entry.path;
    let forceDirty = false;
    if (entry.status === "dirty") {
      const confirmed = await showConfirmDialog({
        title: copy.dirtyDeleteTitle,
        detail: copy.dirtyDeleteDetail(label),
        confirmLabel: copy.dirtyDeleteProceed,
        cancelLabel: copy.dirtyDeleteCancel,
        danger: true,
      });
      if (
        !confirmed ||
        disposed ||
        signal.aborted ||
        cleaningSafe ||
        deletingPaths.has(entry.path)
      ) {
        return;
      }
      forceDirty = true;
    }

    if (deletingPaths.size === 0) {
      deleteBatchRemoved = 0;
      deleteBatchError = null;
    }
    deletingPaths.set(entry.path, { label, tone: forceDirty ? "danger" : "warning" });
    renderRows();

    let removed = false;
    try {
      await client.cleanManagedWorktrees({
        paths: [entry.path],
        ...(forceDirty ? { forceDirty: true } : {}),
      });
      if (disposed || signal.aborted) return;
      removed = true;
      deleteBatchRemoved += 1;
      recentlyDeletedPaths.add(entry.path);
      if (worktrees) {
        worktrees = rebuildWorktreesSnapshot(worktrees, recentlyDeletedPaths);
      }
    } catch (error) {
      if (!disposed && !signal.aborted) {
        deleteBatchError = `${copy.operationFailed}: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      deletingPaths.delete(entry.path);
      if (!disposed && !signal.aborted) {
        if (deletingPaths.size === 0) {
          const batchRemoved = deleteBatchRemoved;
          const batchError = deleteBatchError;
          deleteBatchRemoved = 0;
          deleteBatchError = null;
          renderRows();
          if (batchError) {
            showFeedback(batchError, "error");
          } else if (batchRemoved > 1) {
            showFeedback(copy.deleteMultipleSuccess(batchRemoved), "success");
          } else if (removed || batchRemoved === 1) {
            showFeedback(copy.deleteSuccess, "success");
          }
          recentlyDeletedPaths.clear();
          void Promise.all([refreshWorktrees(false), refreshSummary(false)]);
        } else {
          renderRows();
        }
      }
    }
  };

  // --- Manage worktrees modal ---
  const openManageDialog = (): void => {
    if (disposed) return;
    if (activeManageDialog) return;
    const dialog = document.createElement("dialog");
    dialog.className = DIALOG_CLASS;
    dialog.dataset.storageManageDialog = "true";

    const wrapper = document.createElement("div");
    wrapper.className = "flex max-h-[82vh] flex-col";

    const modalHeader = document.createElement("div");
    modalHeader.className =
      "flex items-center justify-between gap-3 border-b border-settings-divider px-5 py-3.5";
    const titleWrap = document.createElement("div");
    titleWrap.className = "flex min-w-0 flex-col gap-0.5";
    const heading = document.createElement("h2");
    heading.id = preferenceId("storage-manage-title");
    heading.className = "m-0 text-sm leading-5 font-semibold text-settings-text";
    heading.textContent = copy.manageDialogTitle;
    dialog.setAttribute("aria-labelledby", heading.id);
    const modalSummary = document.createElement("div");
    modalSummary.className = "text-xs leading-[18px] text-settings-muted tabular-nums";
    titleWrap.append(heading, modalSummary);

    const headerActions = document.createElement("div");
    headerActions.className = "flex shrink-0 items-center gap-1.5";
    const refreshBtn = makeButton(document, copy.manageDialogRefresh, BTN_SECONDARY, "refresh");
    const closeIconBtn = document.createElement("button");
    closeIconBtn.type = "button";
    closeIconBtn.className = BTN_ICON;
    closeIconBtn.setAttribute("aria-label", copy.manageDialogClose);
    closeIconBtn.append(createRendererSettingsIcon("close", 15));
    headerActions.append(refreshBtn, closeIconBtn);
    modalHeader.append(titleWrap, headerActions);

    const listBody = document.createElement("div");
    listBody.className = "flex-1 overflow-y-auto px-5 py-3";

    const modalFooter = document.createElement("div");
    modalFooter.className =
      "flex flex-wrap items-center justify-between gap-2 border-t border-settings-divider px-5 py-3";
    const modalThinking = createThinkingIndicator(document, owner);
    const footerHint = document.createElement("span");
    footerHint.className = "text-xs text-settings-muted";
    footerHint.textContent = copy.cleanConfirmKeepBranches;
    const footerLeft = document.createElement("div");
    footerLeft.className = "flex min-w-0 flex-1 items-center";
    footerLeft.append(modalThinking.root, footerHint);
    const footerActions = document.createElement("div");
    footerActions.className = "flex items-center gap-2";
    const modalCleanBtn = makeButton(document, copy.cleanAllButton, BTN_PRIMARY, "trash");
    const modalCloseBtn = makeButton(document, copy.manageDialogClose, BTN_SECONDARY);
    footerActions.append(modalCleanBtn, modalCloseBtn);
    modalFooter.append(footerLeft, footerActions);

    wrapper.append(modalHeader, listBody, modalFooter);
    dialog.append(wrapper);

    const statusLabel: Record<ManagedWorktreeStatus, string> = {
      active: copy.statusActive,
      dirty: copy.statusDirty,
      "clean-merged": copy.statusCleanMerged,
      clean: copy.statusClean,
    };

    const renderModal = (): void => {
      const hasDeleting = deletingPaths.size > 0;
      const prevScrollTop = listBody.scrollTop;

      refreshBtn.disabled = sizingInProgress || cleaningSafe || hasDeleting;
      refreshBtn.hidden = sizingInProgress;
      setButtonLabel(
        refreshBtn,
        worktrees?.sizesIncluded ? copy.manageDialogRefresh : copy.measureSizesButton,
      );
      modalCleanBtn.disabled =
        cleaningSafe || hasDeleting || !worktrees || worktrees.cleanableCount === 0;
      setButtonLoading(modalCleanBtn, cleaningSafe, copy.cleanAllButton);
      const modalStatus = resolveActiveThinking("modal");
      if (modalStatus) {
        footerHint.hidden = true;
        modalThinking.start(modalStatus.label, modalStatus.tone);
      } else {
        modalThinking.stop();
        footerHint.hidden = false;
      }
      if (!worktrees) {
        modalSummary.textContent = copy.worktreesLoading;
        listBody.replaceChildren();
        return;
      }
      const totalLabel =
        worktrees.sizesIncluded && worktrees.totalBytes !== null
          ? formatStorageBytes(worktrees.totalBytes)
          : null;
      modalSummary.textContent =
        worktrees.totalCount === 0
          ? copy.worktreesEmpty
          : `${copy.worktreesSummary(worktrees.totalCount, totalLabel)}${sizingInProgress && !worktrees.sizesIncluded ? ` · ${copy.worktreesSizing}` : ""}`;

      if (worktrees.entries.length === 0) {
        const empty = document.createElement("p");
        empty.className = "m-0 py-8 text-center text-xs text-settings-muted";
        empty.textContent = copy.manageDialogEmpty;
        listBody.replaceChildren(empty);
        return;
      }

      const groups = new Map<string, ManagedWorktreeEntry[]>();
      for (const entry of worktrees.entries) {
        const key = entry.repoRoot ?? entry.repoBucket;
        const list = groups.get(key) ?? [];
        list.push(entry);
        groups.set(key, list);
      }

      const fragment = document.createDocumentFragment();
      for (const entries of groups.values()) {
        const first = entries[0]!;
        const section = document.createElement("section");
        section.className = "mb-4 last:mb-0";

        const repoHeader = document.createElement("div");
        repoHeader.className = "mb-1.5 flex items-center justify-between gap-2 px-1";
        const repoTitle = document.createElement("div");
        repoTitle.className = "min-w-0 truncate text-xs font-semibold text-settings-text";
        repoTitle.textContent = first.repoName;
        repoTitle.title = first.repoRoot ?? first.repoBucket;
        const groupBytes = entries.every((e) => e.sizeBytes !== null)
          ? entries.reduce((sum, e) => sum + (e.sizeBytes ?? 0), 0)
          : null;
        const repoMeta = document.createElement("span");
        repoMeta.className = "shrink-0 text-[11px] text-settings-muted tabular-nums";
        repoMeta.textContent =
          groupBytes !== null
            ? `${copy.manageRepoCount(entries.length)} · ${formatStorageBytes(groupBytes)}`
            : copy.manageRepoCount(entries.length);
        repoHeader.append(repoTitle, repoMeta);

        const listCard = document.createElement("div");
        listCard.className = "rounded-xl border border-settings-border bg-settings-surface";

        for (const entry of entries) {
          const isDeletingThis = deletingPaths.has(entry.path);
          const item = document.createElement("div");
          item.className = `flex flex-col gap-2 border-t border-settings-divider px-3 py-2.5 first:border-t-0 transition-opacity sm:flex-row sm:items-center sm:justify-between sm:gap-3${isDeletingThis ? " opacity-65" : ""}`;
          item.dataset.worktreeStatus = entry.status;

          const left = document.createElement("div");
          left.className = "flex min-w-0 flex-1 flex-col gap-1";
          const topLine = document.createElement("div");
          topLine.className = "flex flex-wrap items-center gap-1.5";
          const branchEl = document.createElement("span");
          branchEl.className = "min-w-0 truncate text-xs font-medium text-settings-text";
          branchEl.textContent = entry.branch ?? entry.path.split(/[\\/]/u).at(-1) ?? entry.path;
          topLine.append(branchEl);

          const statusPill = document.createElement("span");
          statusPill.className = STATUS_BADGE_CLASSES[entry.status];
          statusPill.textContent = statusLabel[entry.status];
          topLine.append(statusPill);

          if (entry.isLegacyLocation) {
            const legacyPill = document.createElement("span");
            legacyPill.className =
              "inline-flex items-center rounded-full bg-settings-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-settings-warning";
            legacyPill.textContent = copy.badgeLegacy;
            topLine.append(legacyPill);
          }
          if (entry.isRecent) {
            const recentPill = document.createElement("span");
            recentPill.className =
              "inline-flex items-center rounded-full bg-settings-panel px-1.5 py-0.5 text-[11px] font-medium text-settings-muted ring-1 ring-settings-border ring-inset";
            recentPill.textContent = copy.badgeRecent;
            topLine.append(recentPill);
          }
          if (entry.isDangling) {
            const danglingPill = document.createElement("span");
            danglingPill.className =
              "inline-flex items-center rounded-full bg-settings-danger/15 px-1.5 py-0.5 text-[11px] font-medium text-settings-danger";
            danglingPill.textContent = copy.badgeDangling;
            topLine.append(danglingPill);
          }

          const metaLine = document.createElement("div");
          metaLine.className = "flex min-w-0 items-center gap-2 text-[11px] text-settings-muted";
          const pathSpan = document.createElement("span");
          pathSpan.className = "min-w-0 flex-1 truncate font-mono";
          pathSpan.textContent = entry.path;
          pathSpan.title = entry.path;
          const sizeSpan = document.createElement("span");
          sizeSpan.className = "shrink-0 tabular-nums";
          sizeSpan.textContent =
            entry.sizeBytes !== null
              ? formatStorageBytes(entry.sizeBytes)
              : sizingInProgress
                ? copy.worktreesSizing
                : "—";
          metaLine.append(pathSpan, sizeSpan);
          left.append(topLine, metaLine);

          const rowActions = document.createElement("div");
          rowActions.className = "flex shrink-0 items-center gap-1.5";
          const openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = BTN_ICON;
          openBtn.title = openOrCopyLabel;
          openBtn.setAttribute("aria-label", openOrCopyLabel);
          openBtn.append(createRendererSettingsIcon(openOrCopyIcon, 14));
          openBtn.addEventListener("click", () => void openOrCopyPath(entry.path));

          const delBtn = makeButton(
            document,
            isDeletingThis ? copy.deletingButton : copy.deleteButton,
            BTN_SECONDARY,
            "trash",
          );
          delBtn.dataset.worktreeDelete = entry.path;
          if (isDeletingThis) {
            delBtn.disabled = true;
            setButtonLoading(delBtn, true, copy.deletingButton);
          } else if (entry.status === "active") {
            delBtn.disabled = true;
            delBtn.title = entry.activeReason ?? copy.activeDeleteHint;
          } else {
            delBtn.disabled = cleaningSafe;
            delBtn.addEventListener("click", () => void deleteSingleEntry(entry));
          }

          rowActions.append(openBtn, delBtn);
          item.append(left, rowActions);
          listCard.append(item);
        }

        section.append(repoHeader, listCard);
        fragment.append(section);
      }
      listBody.replaceChildren(fragment);
      listBody.scrollTop = prevScrollTop;
    };

    refreshBtn.addEventListener(
      "click",
      () => void measureAllSizes(Boolean(worktrees?.sizesIncluded)),
    );
    modalCleanBtn.addEventListener("click", () => void triggerSafeClean());
    closeIconBtn.addEventListener("click", () => closeDialogModal(dialog));
    modalCloseBtn.addEventListener("click", () => closeDialogModal(dialog));
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeDialogModal(dialog);
      }
    });
    const onAbort = (): void => closeDialogModal(dialog);
    dialog.addEventListener(
      "close",
      () => {
        signal.removeEventListener("abort", onAbort);
        modalThinking.dispose();
        activeManageDialog = null;
        dialog.remove();
      },
      { once: true },
    );
    signal.addEventListener("abort", onAbort, { once: true });

    activeManageDialog = {
      render: renderModal,
      close: () => closeDialogModal(dialog),
    };
    group.append(dialog);
    renderModal();
    openDialogModal(dialog);
  };

  // --- Wire row events ---
  measureSizesButton.addEventListener("click", () => {
    const alreadyMeasured = Boolean(worktrees?.sizesIncluded || summary?.sizesIncluded);
    void measureAllSizes(alreadyMeasured);
  });
  openDirButton.addEventListener("click", () => {
    if (settings) void openOrCopyPath(settings.effectiveDir);
  });
  changeDirButton.addEventListener("click", () => openChangeDirDialog());
  restoreDirButton.addEventListener("click", async () => {
    const client = getClient();
    if (!client?.setWorktreeStorageSettings || restoringDefault) return;
    restoringDefault = true;
    renderRows();
    try {
      settings = await client.setWorktreeStorageSettings({ worktreesDir: null });
      showFeedback(copy.restoredDefault, "success");
      await refreshWorktrees(false);
    } catch (error) {
      showFeedback(
        `${copy.operationFailed}: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      restoringDefault = false;
      renderRows();
    }
  });
  manageButton.addEventListener("click", () => openManageDialog());
  cleanAllButton.addEventListener("click", () => void triggerSafeClean());
  openDataButton.addEventListener("click", () => {
    if (summary) void openOrCopyPath(summary.dataDir);
  });
  cleanCacheButton.addEventListener("click", async () => {
    const client = getClient();
    if (
      !client?.cleanStorageCache ||
      !summary ||
      summary.cleanableCacheCount === 0 ||
      cleaningCache
    ) {
      return;
    }
    cleaningCache = true;
    renderRows();
    try {
      const result = await client.cleanStorageCache({});
      if (disposed || signal.aborted) return;
      if (result.removedCount === 0) {
        showFeedback(copy.cleanCacheNone, "neutral");
      } else {
        showFeedback(
          copy.cleanCacheSuccess(result.removedCount, formatStorageBytes(result.freedBytes)),
          "success",
        );
      }
      await refreshSummary(false);
    } catch (error) {
      showFeedback(
        `${copy.operationFailed}: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    } finally {
      cleaningCache = false;
      renderRows();
    }
  });

  void refreshAll();
  return () => {
    disposed = true;
    owner.clearTimeout(feedbackTimer);
    headerThinking.dispose();
    activeManageDialog?.close();
  };
}

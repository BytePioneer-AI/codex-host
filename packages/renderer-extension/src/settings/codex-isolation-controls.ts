import type {
  CodexIsolationSetParams,
  CodexIsolationState,
  StorageOpenFolderParams,
  StorageOpenFolderResult,
} from "@codexhost/shared-contracts";
import {
  codexIsolationErrorCode,
  isCodexIsolationUnavailable,
} from "../renderer-codex-isolation-client.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import {
  createPreferenceGroup,
  createPreferenceItem,
  createPreferenceSwitch,
  preferenceId,
} from "./preference-ui.js";
import { canOpenLocalFolder } from "./storage-worktrees-controls.js";

export interface CodexIsolationClient {
  getCodexIsolationSettings?(): Promise<CodexIsolationState>;
  setCodexIsolationSettings?(input: CodexIsolationSetParams): Promise<CodexIsolationState>;
  openStorageFolder?(input: StorageOpenFolderParams): Promise<StorageOpenFolderResult>;
}

const BTN_SECONDARY =
  "inline-flex min-h-7 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs leading-4 font-medium text-settings-text transition-colors hover:bg-settings-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

const BADGE_CLASSES = {
  neutral:
    "ml-auto inline-flex shrink-0 items-center rounded-full bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted ring-1 ring-settings-border ring-inset",
  active:
    "ml-auto inline-flex shrink-0 items-center rounded-full bg-settings-focus/15 px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-focus",
  warning:
    "ml-auto inline-flex shrink-0 items-center rounded-full bg-settings-warning/15 px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-warning",
  danger:
    "ml-auto inline-flex shrink-0 items-center rounded-full bg-settings-danger/15 px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-danger",
} as const;

type BadgeTone = keyof typeof BADGE_CLASSES;

function createActionButton(
  document: Document,
  label: string,
  icon: RendererSettingsIconName,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = BTN_SECONDARY;
  button.append(createRendererSettingsIcon(icon, 13));
  const text = document.createElement("span");
  text.dataset.buttonLabel = "true";
  text.textContent = label;
  button.append(text);
  return button;
}

function updateActionButton(
  button: HTMLButtonElement,
  label: string,
  icon: RendererSettingsIconName,
): void {
  const svg = button.querySelector("svg");
  if (svg) svg.replaceWith(createRendererSettingsIcon(icon, 13));
  const text = button.querySelector<HTMLElement>('[data-button-label="true"]');
  if (text) text.textContent = label;
}

async function copyText(owner: Window, text: string): Promise<boolean> {
  if (owner.navigator?.clipboard?.writeText) {
    try {
      await owner.navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* Fall back to execCommand below when clipboard API is blocked. */
    }
  }
  try {
    const textarea = owner.document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    owner.document.body.append(textarea);
    textarea.select();
    const ok = owner.document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

export function mountCodexIsolationControls(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getClient: () => CodexIsolationClient | null,
): () => void {
  const { content } = context;
  const document = content.ownerDocument;
  const owner = document.defaultView;
  if (!owner) return () => undefined;

  const copy = messages.codexIsolation;
  const settingsError = (error: unknown, fallback: string): string => {
    console.debug("[codexhost] Codex isolation settings request failed", error);
    const code = codexIsolationErrorCode(error);
    if (code === -32009) return copy.invalidConfig;
    if (code === -32602) return copy.invalidDirectory;
    return fallback;
  };
  const folderError = (error: unknown): string => {
    console.debug("[codexhost] Could not open Codex directory", error);
    const reason = error instanceof Error ? error.message : error;
    return codexIsolationErrorCode(error) === "ENOENT" ||
      (typeof reason === "string" && /not exist|enoent|missing/iu.test(reason))
      ? copy.openFolderMissing
      : copy.openFolderFailed;
  };
  const { group, header, card } = createPreferenceGroup(document, copy.sectionTitle);
  group.dataset.codexIsolationSection = "true";

  const statusBadge = document.createElement("span");
  statusBadge.setAttribute("role", "status");
  statusBadge.className = BADGE_CLASSES.neutral;
  statusBadge.dataset.codexIsolationBadge = "true";
  statusBadge.textContent = copy.statusLoading;
  header.append(statusBadge);

  const toggleId = preferenceId("codex-isolation-enabled");
  const toggleRow = createPreferenceItem(document, {
    title: copy.toggleTitle,
    description: copy.toggleDescription,
    controlId: toggleId,
    help: { label: copy.helpLabel, lines: copy.helpLines },
  });
  const toggle = createPreferenceSwitch(document, toggleId, toggleRow.description.id);
  toggle.dataset.codexIsolationToggle = "true";
  toggle.disabled = true;
  toggleRow.item.append(toggle);

  const detailsRow = document.createElement("div");
  detailsRow.className =
    "relative flex flex-col gap-3 px-4 py-3.5 before:pointer-events-none before:absolute before:top-0 before:right-4 before:left-4 before:h-px before:bg-settings-divider";

  // Active directory box
  const activeBlock = document.createElement("div");
  activeBlock.className = "flex flex-col gap-1.5";
  activeBlock.hidden = true;
  const activeLabel = document.createElement("div");
  activeLabel.className = "text-xs leading-4 font-medium text-settings-muted";
  activeLabel.textContent = copy.activeDirectoryLabel;
  const activeBox = document.createElement("div");
  activeBox.className =
    "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-settings-border bg-settings-surface px-2.5 py-2";
  const activePath = document.createElement("code");
  activePath.className =
    "min-w-0 flex-1 basis-48 break-all font-mono text-xs leading-[18px] text-settings-text select-all";
  activePath.dataset.codexIsolationActivePath = "true";
  const activeActions = document.createElement("div");
  activeActions.className = "flex shrink-0 flex-wrap items-center gap-1.5";
  const copyActiveButton = createActionButton(document, copy.copyPath, "copy");
  copyActiveButton.dataset.codexIsolationCopyActive = "true";
  const openFolderButton = createActionButton(document, copy.openFolder, "folder-open");
  openFolderButton.dataset.codexIsolationOpenFolder = "true";
  openFolderButton.hidden = true;
  activeActions.append(copyActiveButton, openFolderButton);
  activeBox.append(activePath, activeActions);
  activeBlock.append(activeLabel, activeBox);

  // Action feedback (copy / open folder status)
  const feedback = document.createElement("p");
  feedback.className = "m-0 text-xs leading-[18px] text-settings-muted";
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  feedback.hidden = true;

  // Callout notice (pending restart / override / error / unavailable)
  const notice = document.createElement("div");
  notice.hidden = true;
  notice.dataset.codexIsolationNotice = "true";
  const noticeHeader = document.createElement("div");
  noticeHeader.className = "flex items-center gap-1.5 font-medium";
  const noticeIconHost = document.createElement("span");
  noticeIconHost.className = "inline-flex shrink-0 items-center";
  noticeIconHost.setAttribute("aria-hidden", "true");
  const noticeTitle = document.createElement("span");
  noticeHeader.append(noticeIconHost, noticeTitle);
  const noticeBody = document.createElement("p");
  noticeBody.className = "m-0 mt-1 text-xs leading-[18px] text-settings-muted";
  const targetRow = document.createElement("div");
  targetRow.className =
    "mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-settings-border bg-settings-panel px-2.5 py-1.5";
  targetRow.hidden = true;
  const targetPath = document.createElement("code");
  targetPath.className =
    "min-w-0 flex-1 basis-48 break-all font-mono text-xs leading-[18px] text-settings-text select-all";
  targetPath.dataset.codexIsolationTargetPath = "true";
  const copyTargetButton = createActionButton(document, copy.copyPath, "copy");
  copyTargetButton.dataset.codexIsolationCopyTarget = "true";
  targetRow.append(targetPath, copyTargetButton);
  const retryButton = createActionButton(document, copy.retry, "refresh");
  retryButton.className = `${BTN_SECONDARY} mt-2`;
  retryButton.hidden = true;
  notice.append(noticeHeader, noticeBody, targetRow, retryButton);

  // Compact boundary footnote
  const boundaryNote = document.createElement("p");
  boundaryNote.className = "m-0 text-xs leading-[18px] text-settings-muted";
  boundaryNote.textContent = copy.boundaryNote;

  detailsRow.append(activeBlock, feedback, notice, boundaryNote);
  card.append(toggleRow.item, detailsRow);
  content.append(group);

  let disposed = false;
  let busy = false;
  let readGeneration = 0;
  let refreshAfterSave = false;
  let currentState: CodexIsolationState | null = null;
  let unavailable = false;
  let errorMessage: string | null = null;
  const copyTimers = new WeakMap<HTMLButtonElement, number>();

  const setBadge = (label: string, tone: BadgeTone): void => {
    statusBadge.textContent = label;
    statusBadge.className = BADGE_CLASSES[tone];
    statusBadge.dataset.tone = tone;
  };

  const setFeedback = (text: string | null): void => {
    feedback.hidden = !text;
    feedback.textContent = text ?? "";
  };

  const setNotice = (
    config: {
      tone: "warning" | "danger" | "neutral";
      icon: RendererSettingsIconName;
      title: string;
      body: string;
      target?: string;
      showRetry?: boolean;
    } | null,
  ): void => {
    if (!config) {
      notice.hidden = true;
      notice.dataset.state = "";
      return;
    }
    notice.hidden = false;
    notice.dataset.state = config.tone;
    notice.className =
      config.tone === "danger"
        ? "rounded-lg border border-settings-danger/35 bg-settings-danger/10 px-3 py-2.5 text-xs leading-[18px] text-settings-danger"
        : config.tone === "warning"
          ? "rounded-lg border border-settings-warning/35 bg-settings-warning/10 px-3 py-2.5 text-xs leading-[18px] text-settings-text"
          : "rounded-lg border border-settings-border bg-settings-surface px-3 py-2.5 text-xs leading-[18px] text-settings-muted";
    noticeIconHost.replaceChildren(createRendererSettingsIcon(config.icon, 14));
    noticeIconHost.className =
      config.tone === "danger"
        ? "inline-flex shrink-0 items-center text-settings-danger"
        : config.tone === "warning"
          ? "inline-flex shrink-0 items-center text-settings-warning"
          : "inline-flex shrink-0 items-center text-settings-muted";
    noticeTitle.textContent = config.title;
    noticeBody.textContent = config.body;
    noticeBody.className =
      config.tone === "danger"
        ? "m-0 mt-1 text-xs leading-[18px] text-settings-danger/90"
        : "m-0 mt-1 text-xs leading-[18px] text-settings-muted";
    if (config.target) {
      targetRow.hidden = false;
      targetPath.textContent = config.target;
    } else {
      targetRow.hidden = true;
      targetPath.textContent = "";
    }
    retryButton.hidden = !config.showRetry;
  };

  const render = (): void => {
    if (disposed) return;
    const client = getClient();
    const allowOpenFolder =
      canOpenLocalFolder(owner) && typeof client?.openStorageFolder === "function";

    if (unavailable) {
      setBadge(copy.statusUnavailable, "neutral");
      toggle.checked = false;
      toggle.disabled = true;
      activeBlock.hidden = true;
      setNotice({
        tone: "neutral",
        icon: "info",
        title: copy.statusUnavailable,
        body: copy.unavailableNote,
      });
      return;
    }

    if (errorMessage && !currentState) {
      setBadge(copy.statusError, "danger");
      toggle.disabled = true;
      activeBlock.hidden = true;
      setNotice({
        tone: "danger",
        icon: "alert",
        title: copy.statusError,
        body: errorMessage,
        showRetry: true,
      });
      return;
    }

    if (!currentState) {
      setBadge(copy.statusLoading, "neutral");
      toggle.disabled = true;
      activeBlock.hidden = true;
      setNotice(null);
      return;
    }

    toggle.checked = currentState.enabled;
    toggle.disabled = busy || currentState.overridden;
    activeBlock.hidden = false;
    activePath.textContent = currentState.effectiveHome;
    openFolderButton.hidden = !allowOpenFolder;

    if (busy) {
      setBadge(copy.statusSaving, "neutral");
    } else if (errorMessage) {
      setBadge(copy.statusError, "danger");
    } else if (currentState.overridden) {
      setBadge(
        currentState.source === "cli" ? copy.statusOverriddenCli : copy.statusOverriddenEnv,
        "warning",
      );
    } else if (currentState.restartRequired) {
      setBadge(copy.statusPendingRestart, "warning");
    } else if (currentState.effectiveIsolated) {
      setBadge(copy.statusIsolated, "active");
    } else {
      setBadge(copy.statusShared, "neutral");
    }

    if (errorMessage) {
      setNotice({
        tone: "danger",
        icon: "alert",
        title: copy.statusError,
        body: errorMessage,
        showRetry: true,
      });
    } else if (currentState.overridden) {
      setNotice({
        tone: "warning",
        icon: "alert",
        title: currentState.source === "cli" ? copy.overriddenCliTitle : copy.overriddenEnvTitle,
        body:
          currentState.source === "cli"
            ? copy.overriddenCliDescription
            : copy.overriddenEnvDescription,
      });
    } else if (currentState.restartRequired) {
      setNotice({
        tone: "warning",
        icon: "alert",
        title: copy.pendingRestartTitle,
        body: currentState.enabled
          ? copy.pendingRestartEnableDescription
          : copy.pendingRestartDisableDescription,
        target: currentState.targetHome,
      });
    } else {
      setNotice(null);
    }
  };

  const handleCopy = async (button: HTMLButtonElement, value: string): Promise<void> => {
    if (!value) return;
    const ok = await copyText(owner, value);
    if (disposed) return;
    if (!ok) {
      setFeedback(copy.copyFailed);
      return;
    }
    setFeedback(null);
    updateActionButton(button, copy.copiedPath, "check-mark");
    const prev = copyTimers.get(button);
    if (prev !== undefined) owner.clearTimeout(prev);
    const timer = owner.setTimeout(() => {
      if (!disposed) updateActionButton(button, copy.copyPath, "copy");
    }, 1800);
    copyTimers.set(button, timer);
  };

  const load = async (): Promise<void> => {
    if (disposed) return;
    if (busy) {
      refreshAfterSave = true;
      return;
    }
    const generation = ++readGeneration;
    const client = getClient();
    if (!client?.getCodexIsolationSettings) {
      unavailable = true;
      render();
      return;
    }
    // Keep the last confirmed card interactive during a background read.
    if (!currentState) {
      errorMessage = null;
      unavailable = false;
      render();
    }
    try {
      const next = await client.getCodexIsolationSettings();
      if (disposed || generation !== readGeneration) return;
      errorMessage = null;
      unavailable = false;
      currentState = next;
    } catch (error) {
      if (disposed || generation !== readGeneration) return;
      if (isCodexIsolationUnavailable(error)) {
        unavailable = true;
      } else {
        errorMessage = settingsError(error, copy.loadErrorFallback);
      }
    }
    render();
  };

  // Some embedded tabs stay visible without receiving focus events. A same-origin
  // notification carries no paths or settings. Each window re-reads its own Host.
  const refreshOnFocus = (): void => {
    if (!document.hidden) void load();
  };
  let changes: BroadcastChannel | undefined;
  try {
    if (owner.BroadcastChannel) {
      changes = new owner.BroadcastChannel("codexhost.codex-isolation-changed");
      changes.onmessage = refreshOnFocus;
    }
  } catch {
    // Sandboxed contexts still refresh when brought to the foreground.
  }

  toggle.addEventListener("change", () => {
    const client = getClient();
    if (!client?.setCodexIsolationSettings || busy || unavailable || currentState?.overridden) {
      if (currentState) toggle.checked = currentState.enabled;
      return;
    }
    const desired = toggle.checked;
    readGeneration++;
    busy = true;
    errorMessage = null;
    setFeedback(null);
    render();
    void client
      .setCodexIsolationSettings({ enabled: desired })
      .then((next) => {
        if (disposed) return;
        currentState = next;
        changes?.postMessage(null);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        if (isCodexIsolationUnavailable(error)) {
          unavailable = true;
        } else {
          errorMessage = settingsError(error, copy.saveErrorFallback);
        }
      })
      .finally(() => {
        if (!disposed) {
          busy = false;
          render();
          if (refreshAfterSave) {
            refreshAfterSave = false;
            void load();
          }
        }
      });
  });

  copyActiveButton.addEventListener("click", () => {
    if (currentState) void handleCopy(copyActiveButton, currentState.effectiveHome);
  });
  copyTargetButton.addEventListener("click", () => {
    if (currentState) void handleCopy(copyTargetButton, currentState.targetHome);
  });
  openFolderButton.addEventListener("click", () => {
    const client = getClient();
    if (!currentState || !client?.openStorageFolder) return;
    setFeedback(null);
    openFolderButton.disabled = true;
    void client
      .openStorageFolder({ path: currentState.effectiveHome })
      .then((result) => {
        if (disposed) return;
        if (!result.opened) setFeedback(folderError(result.reason));
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setFeedback(folderError(error));
      })
      .finally(() => {
        if (!disposed) openFolderButton.disabled = false;
      });
  });
  retryButton.addEventListener("click", () => {
    void load();
  });

  owner.addEventListener("focus", refreshOnFocus);
  document.addEventListener("visibilitychange", refreshOnFocus);
  render();
  void load();

  return () => {
    disposed = true;
    changes?.close();
    owner.removeEventListener("focus", refreshOnFocus);
    document.removeEventListener("visibilitychange", refreshOnFocus);
    for (const btn of [copyActiveButton, copyTargetButton]) {
      const timer = copyTimers.get(btn);
      if (timer !== undefined) owner.clearTimeout(timer);
    }
    group.remove();
  };
}

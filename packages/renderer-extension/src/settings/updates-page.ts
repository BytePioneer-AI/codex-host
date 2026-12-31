import type {
  UpdateCancelRestartWhenIdleResult,
  UpdateCheckParams,
  UpdateCheckResult,
  UpdateInstallation,
  UpdatePreferences,
  UpdatePreferencesSetParams,
  UpdateReleaseHistoryParams,
  UpdateReleaseHistoryResult,
  UpdateRestartWhenIdleParams,
  UpdateRestartWhenIdleResult,
  UpdateRestartWhenIdleState,
  UpdateRunningTask,
  UpdateStartParams,
  UpdateStartResult,
  UpdateStatus,
  UpdateStatusResult,
} from "@codexhost/shared-contracts";

import { createRendererColoredBrandMark } from "../renderer-brand-mark.js";
import { RendererRequestTransportError } from "../renderer-request-sender.js";
import type {
  UpdateRecoveryDismissResult,
  UpdateRecoverySnapshot,
} from "../renderer-update-client.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { createGitHubStarControl, type GitHubStarClient } from "./github-star-control.js";
import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { createRendererUpdatePageCache, type RendererUpdatePageCache } from "./update-cache.js";
import { confirmUpdateWithRunningTasks } from "./update-confirmation.js";
import {
  describeUpdateFailure,
  describeUpdateWarning,
  rollbackFailed,
  updateRollbackUsable,
} from "./update-failure-messages.js";
import { createUpdateRecoveryBanner } from "./update-recovery-banner.js";
import { createReleaseTimelineController } from "./update-release-timeline.js";
import {
  RendererUpdateRequestTimeoutError,
  runBoundedRendererUpdateRequest,
} from "./update-request.js";
import { createRendererUpdateStatusPoll } from "./update-status-poll.js";
import { mountUpdatePreferencesControl } from "./update-preferences-control.js";
import {
  createUpdateWaitingPoll,
  dispatchUpdateWaitingChanged,
  renderUpdateWaitingPanel,
} from "./update-waiting-panel.js";

const RELEASE_HISTORY_LIMIT = 8;

export interface UpdatesPageClient extends GitHubStarClient {
  checkUpdate(params?: UpdateCheckParams): Promise<UpdateCheckResult | null>;
  listReleaseHistory?(params?: UpdateReleaseHistoryParams): Promise<UpdateReleaseHistoryResult>;
  startUpdate(params?: UpdateStartParams): Promise<UpdateStartResult>;
  readUpdateStatus(): Promise<UpdateStatusResult>;
  restartWhenIdle?(params?: UpdateRestartWhenIdleParams): Promise<UpdateRestartWhenIdleResult>;
  cancelRestartWhenIdle?(): Promise<UpdateCancelRestartWhenIdleResult>;
  readUpdateRecovery?(): Promise<UpdateRecoverySnapshot | null>;
  dismissUpdateRecovery?(): Promise<UpdateRecoveryDismissResult>;
  readUpdatePreferences?(): Promise<UpdatePreferences>;
  setUpdatePreferences?(params: UpdatePreferencesSetParams): Promise<UpdatePreferences>;
}

export interface UpdatesPageUrls {
  readonly releasesUrl: string;
  readonly releasesLatestUrl: string;
  readonly npmManualCommand: string;
}

interface RendererUserAgentData {
  readonly platform?: string;
  readonly architecture?: string;
  readonly bitness?: string;
}

function rendererUserAgentData(navigator: Navigator): RendererUserAgentData | undefined {
  return (navigator as Navigator & { userAgentData?: RendererUserAgentData }).userAgentData;
}

function isWindowsRenderer(window: Window | null | undefined): boolean {
  const navigator = window?.navigator;
  if (!navigator) return false;
  const identity = `${rendererUserAgentData(navigator)?.platform ?? ""} ${navigator.platform ?? ""} ${navigator.userAgent}`;
  return /windows|win32|win64/iu.test(identity);
}

function windowsInstallerDownloadUrl(window: Window | null | undefined, version: string): string {
  const navigator = window?.navigator;
  const hints = navigator ? rendererUserAgentData(navigator) : undefined;
  const identity = `${hints?.architecture ?? ""} ${hints?.platform ?? ""} ${navigator?.platform ?? ""} ${navigator?.userAgent ?? ""}`;
  const architecture = /arm64|aarch64|\barm\b/iu.test(identity) ? "arm64" : "x64";
  return `https://github.com/BytePioneer-AI/codex-host/releases/download/v${version}/codexhost-${version}-windows-${architecture}.exe`;
}

function panelIconName(view: string): RendererSettingsIconName {
  if (view === "failed" || view === "error" || view === "warning") return "alert";
  if (view === "unavailable") return "unavailable";
  if (view === "current" || view === "ready" || view === "succeeded") return "check";
  return "updates";
}

function createUpdateProgress(
  document: Document,
  options: {
    label: string;
    percent: number;
    detail: string;
    percentText?: string;
  },
): HTMLElement {
  const clamped = Math.max(0, Math.min(100, options.percent));
  const group = document.createElement("div");
  group.className = "settings-update-progress-group";

  const track = document.createElement("div");
  track.className = "settings-update-progress-track";
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", options.label);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");
  track.setAttribute("aria-valuenow", String(Math.round(clamped)));

  const fill = document.createElement("div");
  fill.className = "settings-update-progress-fill";
  fill.style.width = `${clamped}%`;
  track.append(fill);

  const meta = document.createElement("div");
  meta.className = "settings-update-progress-meta";
  const detail = document.createElement("span");
  detail.className = "settings-update-progress-detail";
  detail.textContent = options.detail;
  meta.append(detail);
  if (options.percentText) {
    const percentValue = document.createElement("span");
    percentValue.className = "settings-update-progress-percent";
    percentValue.textContent = options.percentText;
    meta.append(percentValue);
  }

  group.append(track, meta);
  return group;
}

function createPanelHead(
  document: Document,
  view: string,
  title: string,
  meta?: HTMLElement | null,
): HTMLElement {
  const head = document.createElement("div");
  head.className = "settings-update-panel__head";
  const lead = document.createElement("div");
  lead.className = "settings-update-panel__lead";
  const label = document.createElement("strong");
  label.className = "settings-update-panel__title";
  label.textContent = title;
  lead.append(createRendererSettingsIcon(panelIconName(view), 16), label);
  head.append(lead);
  if (meta) head.append(meta);
  return head;
}

function createPanelActions(document: Document, ...buttons: readonly HTMLElement[]): HTMLElement {
  const actions = document.createElement("div");
  actions.className = "settings-update-actions";
  actions.append(...buttons);
  return actions;
}

function installationLabel(
  installation: UpdateInstallation | null,
  messages: RendererSettingsMessages,
): string {
  if (installation === "npm") return messages.updateInstallationNpm;
  if (installation === "windows-installer") {
    return messages.updateInstallationWindowsInstaller;
  }
  if (installation === "macos-dmg") return messages.updateInstallationMacOsDmg;
  if (installation === "linux-archive") return messages.updateInstallationLinuxArchive;
  return messages.updateInstallationUnknown;
}

function isPendingStatus(status: UpdateStatus | null): boolean {
  return status !== null && status.phase !== "succeeded" && status.phase !== "failed";
}

function statusMessage(
  status: UpdateStatus | null,
  messages: RendererSettingsMessages,
): string | null {
  if (!status) return null;
  if (status.phase === "succeeded") return messages.updateSucceeded;
  if (status.phase === "failed") return describeUpdateFailure(status, messages);
  if (status.phase === "waiting-for-exit") return messages.updateWaitingForExit;
  if (status.phase === "installing") {
    return status.installation === "npm" ? messages.updateInstallingNpm : messages.updateInstalling;
  }
  if (status.phase === "restarting") return messages.updateRestarting;
  if (status.phase === "downloading") return messages.updateDownloading;
  return messages.updatePreparing;
}

function formatUpdateBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB"];
  let scaled = value;
  let unit = "B";
  for (const nextUnit of units) {
    scaled /= 1024;
    unit = nextUnit;
    if (scaled < 1024 || nextUnit === units.at(-1)) break;
  }
  return `${scaled.toFixed(scaled >= 10 ? 0 : 1)} ${unit}`;
}

export function formatLastCheckedLabel(
  checkedAt: number | undefined,
  messages: RendererSettingsMessages,
  nowMs = Date.now(),
): string | null {
  if (checkedAt === undefined || !Number.isFinite(checkedAt) || checkedAt <= 0) return null;
  const elapsedMs = Math.max(0, nowMs - checkedAt);
  if (elapsedMs < 60_000) return messages.updateCheckedJustNow;
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) {
    return messages.updateCheckedMinutesAgo.replace("{minutes}", String(minutes));
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return messages.updateCheckedHoursAgo.replace("{hours}", String(hours));
  }
  try {
    const tag = messages.locale === "zh-CN" ? "zh-CN" : "en-US";
    const formatted = new Intl.DateTimeFormat(tag, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(checkedAt));
    return messages.updateCheckedAtTime.replace("{time}", formatted);
  } catch {
    return messages.updateCheckedHoursAgo.replace("{hours}", String(hours));
  }
}

function updateStarBanner(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  client: UpdatesPageClient | null,
): HTMLElement {
  const document = context.content.ownerDocument;
  const banner = document.createElement("div");
  banner.className = "settings-update-star";
  const copy = document.createElement("p");
  copy.className = "settings-update-star__copy";
  copy.textContent = messages.updateStarCallout;
  banner.append(copy, createGitHubStarControl(document, messages, client, context.signal));
  return banner;
}

export function createUpdatesSettingsPage(
  messages: RendererSettingsMessages,
  getClient: () => UpdatesPageClient | null,
  urls: UpdatesPageUrls,
  cache: RendererUpdatePageCache = createRendererUpdatePageCache(),
): RendererSettingsPageDefinition {
  return Object.freeze({
    id: "updates",
    label: messages.pageLabels.updates,
    icon: "updates",
    mount(context: RendererSettingsPageMountContext) {
      const document = context.content.ownerDocument;
      const windows = isWindowsRenderer(document.defaultView);
      const page = document.createElement("div");
      page.className = "settings-update-page";

      const header = document.createElement("header");
      header.className = "settings-update-header";
      const headerCopy = document.createElement("div");
      const heading = document.createElement("h1");
      heading.className = "settings-section-label";
      heading.textContent = messages.pageLabels.updates;
      const headerDescription = document.createElement("p");
      headerDescription.className = "settings-page-description";
      headerDescription.textContent = messages.updatesDescription;
      headerCopy.append(heading, headerDescription);
      header.append(headerCopy);

      // Unified top version & status card: identity, metadata, explicit refresh, and inset status strip.
      const heroCard = document.createElement("div");
      heroCard.className = "settings-update-card";

      const heroTop = document.createElement("div");
      heroTop.className = "settings-update-card__top";
      const heroIdentity = document.createElement("div");
      heroIdentity.className = "settings-update-card__identity";
      const brandMark = document.createElement("span");
      brandMark.className = "settings-update-card__mark";
      brandMark.append(createRendererColoredBrandMark(document, 42));

      const identityCopy = document.createElement("div");
      identityCopy.className = "settings-update-card__copy";
      const productName = document.createElement("strong");
      productName.className = "settings-update-card__product";
      productName.textContent = "CodexHost";

      const metadata = document.createElement("div");
      metadata.className = "settings-update-metadata";
      const currentVersionValue = document.createElement("strong");
      currentVersionValue.className = "settings-update-version";
      const metaSeparator = document.createElement("span");
      metaSeparator.className = "settings-update-meta-sep";
      metaSeparator.setAttribute("aria-hidden", "true");
      metaSeparator.textContent = "·";
      metaSeparator.hidden = true;
      const installationValue = document.createElement("span");
      installationValue.className = "settings-install-pill";
      const latestVersionValue = document.createElement("strong");
      latestVersionValue.className = "settings-version-pill settings-version-pill--latest";
      latestVersionValue.hidden = true;
      const versionSkeleton = document.createElement("span");
      versionSkeleton.className = "settings-skeleton settings-skeleton--pill";
      versionSkeleton.setAttribute("aria-hidden", "true");
      const installSkeleton = document.createElement("span");
      installSkeleton.className = "settings-skeleton settings-skeleton--pill-sm";
      installSkeleton.setAttribute("aria-hidden", "true");
      metadata.append(
        versionSkeleton,
        installSkeleton,
        currentVersionValue,
        metaSeparator,
        installationValue,
        latestVersionValue,
      );
      identityCopy.append(productName, metadata);
      heroIdentity.append(brandMark, identityCopy);

      const checkButton = document.createElement("button");
      checkButton.type = "button";
      checkButton.className =
        "settings-command-button settings-command-button--secondary settings-update-check-button";
      const checkButtonIcon = createRendererSettingsIcon("refresh", 14);
      checkButton.append(checkButtonIcon, messages.updateCheckAction);

      heroTop.append(heroIdentity, checkButton);

      const syncMetaSeparator = (): void => {
        metaSeparator.hidden = currentVersionValue.hidden || installationValue.hidden;
      };

      const setMetadataLoading = (loadingState: boolean): void => {
        versionSkeleton.hidden = !loadingState;
        installSkeleton.hidden = !loadingState;
        if (loadingState) {
          currentVersionValue.hidden = true;
          installationValue.hidden = true;
          latestVersionValue.hidden = true;
          metaSeparator.hidden = true;
        }
        checkButton.disabled = loadingState;
      };

      const setCheckSpinning = (spinning: boolean, disableButton = spinning): void => {
        checkButton.dataset.refreshing = spinning ? "true" : "false";
        checkButton.disabled = disableButton;
      };

      const restoreMetadata = (): void => {
        currentVersionValue.hidden = !currentVersionValue.textContent;
        installationValue.hidden = !installationValue.textContent;
        latestVersionValue.hidden = !latestVersionValue.textContent;
        syncMetaSeparator();
      };

      const panel = document.createElement("section");
      panel.className = "settings-update-panel";
      panel.setAttribute("aria-live", "polite");

      heroCard.append(heroTop, panel);

      // Manual install & fallback section: only shown for npm / Windows installer or when
      // automatic update fails or is unavailable, avoiding redundant chrome on healthy installs.
      const controls = document.createElement("section");
      controls.className = "settings-update-controls is-quiet";
      const controlsTitle = document.createElement("h2");
      controlsTitle.className = "settings-update-group__title";
      controlsTitle.textContent = messages.updateManualTitle;
      const controlsCard = document.createElement("div");
      controlsCard.className = "settings-update-group__card";

      const releaseLink = document.createElement("a");
      releaseLink.className = "settings-update-row settings-update-row--interactive";
      releaseLink.hidden = true;
      releaseLink.href = urls.releasesLatestUrl;
      releaseLink.target = "_blank";
      releaseLink.rel = "noopener noreferrer";
      const releaseLinkText = document.createElement("div");
      releaseLinkText.className = "settings-update-row__text";
      const releaseLinkTitle = document.createElement("span");
      releaseLinkTitle.className = "settings-update-row__title";
      releaseLinkTitle.textContent = messages.updateReleasesRowTitle;
      const releaseLinkDesc = document.createElement("span");
      releaseLinkDesc.className = "settings-update-row__desc";
      releaseLinkDesc.textContent = messages.updateDownloadFromReleases;
      releaseLinkText.append(releaseLinkTitle, releaseLinkDesc);
      const releaseLinkTrailing = document.createElement("span");
      releaseLinkTrailing.className = "settings-update-row__trailing";
      releaseLinkTrailing.append(createRendererSettingsIcon("external-link", 14));
      releaseLink.append(releaseLinkText, releaseLinkTrailing);

      const manualWindowsInstallerLink = document.createElement("a");
      manualWindowsInstallerLink.className = "settings-update-row settings-update-row--interactive";
      manualWindowsInstallerLink.hidden = true;
      manualWindowsInstallerLink.href = urls.releasesLatestUrl;
      manualWindowsInstallerLink.target = "_blank";
      manualWindowsInstallerLink.rel = "noopener noreferrer";
      const windowsInstallerText = document.createElement("div");
      windowsInstallerText.className = "settings-update-row__text";
      const windowsInstallerTitle = document.createElement("span");
      windowsInstallerTitle.className = "settings-update-row__title";
      windowsInstallerTitle.textContent = messages.updateDownloadWindowsInstaller;
      const windowsInstallerDesc = document.createElement("span");
      windowsInstallerDesc.className = "settings-update-row__desc";
      windowsInstallerDesc.textContent = messages.updateWindowsInstallerDescription;
      windowsInstallerText.append(windowsInstallerTitle, windowsInstallerDesc);
      const windowsInstallerTrailing = document.createElement("span");
      windowsInstallerTrailing.className = "settings-update-row__trailing";
      windowsInstallerTrailing.append(createRendererSettingsIcon("external-link", 14));
      manualWindowsInstallerLink.append(windowsInstallerText, windowsInstallerTrailing);

      const manualNpm = document.createElement("div");
      manualNpm.className = "settings-update-manual";
      manualNpm.hidden = true;
      const manualNpmDescription = document.createElement("p");
      manualNpmDescription.className = "settings-update-manual-description";
      manualNpmDescription.textContent = messages.updateManualNpmDescription;
      const manualNpmCommandRow = document.createElement("div");
      manualNpmCommandRow.className = "settings-update-command";
      const manualNpmCommand = document.createElement("code");
      manualNpmCommand.textContent = urls.npmManualCommand;
      const copyCommand = document.createElement("button");
      copyCommand.type = "button";
      copyCommand.className = "settings-update-command__copy";
      let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
      const setCopyState = (state: "idle" | "copied" | "failed", label: string): void => {
        if (state === "idle") delete copyCommand.dataset.copyState;
        else copyCommand.dataset.copyState = state;
        copyCommand.replaceChildren(
          createRendererSettingsIcon(state === "copied" ? "check-mark" : "copy", 14),
          label,
        );
      };
      setCopyState("idle", messages.updateCopyCommand);
      copyCommand.addEventListener("click", () => {
        const clipboard = document.defaultView?.navigator.clipboard;
        const restore = (state: "copied" | "failed", label: string): void => {
          if (copyResetTimer !== undefined) {
            document.defaultView?.clearTimeout(copyResetTimer);
          }
          setCopyState(state, label);
          copyResetTimer = document.defaultView?.setTimeout(() => {
            copyResetTimer = undefined;
            setCopyState("idle", messages.updateCopyCommand);
          }, 2_000);
        };
        if (!clipboard) {
          restore("failed", messages.updateCopyFailed);
          return;
        }
        void clipboard.writeText(urls.npmManualCommand).then(
          () => restore("copied", messages.updateCommandCopied),
          () => restore("failed", messages.updateCopyFailed),
        );
      });
      manualNpmCommandRow.append(manualNpmCommand, copyCommand);
      manualNpm.append(manualNpmDescription, manualNpmCommandRow);

      controlsCard.append(releaseLink, manualWindowsInstallerLink, manualNpm);
      controls.append(controlsTitle, controlsCard);

      const syncControlsVisibility = (): void => {
        controls.hidden =
          releaseLink.hidden && manualWindowsInstallerLink.hidden && manualNpm.hidden;
      };
      syncControlsVisibility();

      const preferencesGroup = mountUpdatePreferencesControl(context, messages, getClient, {
        onChanged(enabled) {
          if (pending || isPendingStatus(checkedStatus)) return;
          if (
            latestCheckResult &&
            (latestCheckResult.backgroundPhase === "downloading" ||
              latestCheckResult.backgroundPhase === "failed" ||
              (enabled && latestCheckResult.updateAvailable))
          ) {
            void load({ silent: true });
          }
        },
      });
      // Multi-version changelog timeline section (with lightweight GitHub Releases link in header).
      const notes = document.createElement("section");
      notes.className = "settings-update-notes-section";
      const starBanner = updateStarBanner(context, messages, getClient());
      const recoveryBanner = createUpdateRecoveryBanner({
        document,
        messages,
        signal: context.signal,
        getClient,
      });

      page.append(
        header,
        recoveryBanner.element,
        heroCard,
        preferencesGroup,
        controls,
        notes,
        starBanner,
      );
      context.content.append(page);

      let latestCheckResult: UpdateCheckResult | null = cache.getCheck();
      let latestHistoryResult: UpdateReleaseHistoryResult | null = cache.getHistory();
      let silentRefreshInFlight = false;
      let historyLoading = false;
      const releaseTimeline = createReleaseTimelineController({
        container: notes,
        messages,
        releasesUrl: urls.releasesUrl,
      });

      const setManualFallback = (fallback: boolean): void => {
        controls.className = fallback
          ? "settings-update-controls"
          : "settings-update-controls is-quiet";
        controls.dataset.fallback = fallback ? "true" : "false";
        manualNpmDescription.textContent = fallback
          ? messages.updateManualFallbackDescription
          : messages.updateManualNpmDescription;
        manualNpmDescription.className = fallback
          ? "settings-update-manual-description is-fallback"
          : "settings-update-manual-description";
        releaseLink.hidden = !fallback || windows;
        syncControlsVisibility();
      };

      const renderReleaseTimeline = (): void => {
        releaseTimeline.render({
          check: latestCheckResult,
          history: latestHistoryResult,
          loading: historyLoading,
        });
      };

      const buildCheckedAtBadge = (
        checkedAt: number | undefined,
        refreshing: boolean,
      ): HTMLElement | null => {
        const label = formatLastCheckedLabel(checkedAt, messages);
        if (!label && !refreshing) return null;
        const container = document.createElement("span");
        container.className = "settings-update-checked-at";
        if (refreshing) {
          container.dataset.refreshing = "true";
          container.textContent = label
            ? `${label} · ${messages.updateRefreshingBackground}`
            : messages.updateRefreshingBackground;
        } else if (label) {
          container.textContent = label;
        }
        return container;
      };

      let pending = false;
      let checkedStatus: UpdateStatus | null = null;
      let waitingState: UpdateRestartWhenIdleState | null = null;
      let waitingTasks: readonly UpdateRunningTask[] = [];
      let waitingActionBusy = false;

      const syncWaitingBroadcast = (state: UpdateRestartWhenIdleState | null): void => {
        dispatchUpdateWaitingChanged(document.defaultView, {
          restartWhenIdle: state,
          version: latestCheckResult?.latestVersion ?? null,
        });
      };

      const handleWaitingStatusResult = (result: UpdateStatusResult): void => {
        if (isPendingStatus(result.status)) {
          waitingState = null;
          waitingTasks = [];
          waitingPoll.stop();
          syncWaitingBroadcast(null);
          renderPendingStatus(
            result.status,
            statusMessage(result.status, messages) ?? messages.updatePreparing,
          );
          const activeClient = getClient();
          if (activeClient) statusPoll.start(() => activeClient.readUpdateStatus());
          return;
        }
        if (result.restartWhenIdle) {
          waitingState = result.restartWhenIdle;
          waitingTasks = result.runningTasks ?? waitingTasks;
          syncWaitingBroadcast(waitingState);
          const activeClient = getClient();
          if (activeClient) showWaitingPanel(activeClient, waitingState, waitingTasks);
          return;
        }
        if (result.status?.phase === "succeeded" || result.status?.phase === "failed") {
          waitingState = null;
          waitingTasks = [];
          waitingPoll.stop();
          syncWaitingBroadcast(null);
          void load({ force: true });
          return;
        }
        waitingState = null;
        waitingTasks = [];
        waitingPoll.stop();
        syncWaitingBroadcast(null);
        void load({ silent: true });
      };

      const waitingPoll = createUpdateWaitingPoll(context, {
        onStatusResult: handleWaitingStatusResult,
      });

      const statusPoll = createRendererUpdateStatusPoll(context, {
        status(status) {
          const message = statusMessage(status, messages);
          if (message) renderPendingStatus(status, message);
          if (status?.phase === "failed") void load({ recheck: status, force: true });
          if (status?.phase === "succeeded") {
            latestCheckResult = null;
            cache.setCheck(null);
            checkedStatus = status;
            setMetadataLoading(false);
            currentVersionValue.textContent = `v${status.version}`;
            currentVersionValue.hidden = false;
            latestVersionValue.textContent = "";
            latestVersionValue.className = "settings-version-pill settings-version-pill--latest";
            latestVersionValue.hidden = true;
            syncMetaSeparator();
          }
        },
        reconnecting() {
          renderPendingStatus(null, messages.updateReconnecting);
        },
        unavailable() {
          renderPendingStatus(null, messages.updateResultUnavailable, "unavailable");
        },
      });

      const renderUnavailable = (detail: string): void => {
        setMetadataLoading(false);
        setCheckSpinning(false, false);
        latestCheckResult = null;
        cache.setCheck(null);
        currentVersionValue.textContent = "";
        currentVersionValue.hidden = true;
        latestVersionValue.textContent = "";
        latestVersionValue.hidden = true;
        installationValue.textContent = "";
        installationValue.hidden = true;
        metaSeparator.hidden = true;
        checkButton.hidden = true;
        manualNpm.hidden = true;
        manualWindowsInstallerLink.hidden = true;
        manualWindowsInstallerLink.href = urls.releasesLatestUrl;
        releaseLink.hidden = false;
        releaseLink.href = urls.releasesLatestUrl;
        controls.className = "settings-update-controls";
        controls.dataset.fallback = "false";
        syncControlsVisibility();
        panel.dataset.updateState = "unavailable";
        delete panel.dataset.inline;
        panel.replaceChildren();
        const copy = document.createElement("p");
        copy.className = "settings-update-summary";
        copy.textContent = detail;
        panel.append(createPanelHead(document, "unavailable", messages.notAvailable), copy);
        notes.replaceChildren();
      };

      const createRetryCheckButton = (): HTMLButtonElement => {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "settings-command-button settings-command-button--secondary";
        retry.append(createRendererSettingsIcon("refresh", 16), messages.updateRetry);
        retry.addEventListener("click", () => void load({ force: true }));
        return retry;
      };

      const renderRequestFailure = (
        error: unknown,
        client: UpdatesPageClient | null = null,
        allowRetry = false,
      ): void => {
        console.error("codexhost update request failed", error);
        const isTimeout = error instanceof RendererUpdateRequestTimeoutError;
        if (
          allowRetry &&
          client &&
          latestCheckResult &&
          !latestCheckResult.error &&
          !isPendingStatus(latestCheckResult.status)
        ) {
          renderCheck(latestCheckResult, client, {
            message: isTimeout
              ? messages.updateCheckTimeoutRetained
              : messages.updateServiceUnavailable,
          });
          return;
        }
        renderPendingStatus(
          null,
          isTimeout ? messages.updateRequestTimeout : messages.updateServiceUnavailable,
          "failed",
        );
        if (isTimeout) {
          panel.append(createPanelActions(document, createRetryCheckButton()));
        }
      };

      const appendServiceStopOutput = (status: UpdateStatus | null): void => {
        if (status?.phase !== "failed" || !status.serviceStopOutput) return;
        const output = document.createElement("pre");
        output.className = "settings-update-service-stop-output";
        output.textContent = status.serviceStopOutput;
        panel.append(output);
      };

      const appendUpdateText = (text: string | null | undefined, className: string): void => {
        if (!text) return;
        const copy = document.createElement("p");
        copy.className = className;
        copy.textContent = text;
        panel.append(copy);
      };

      const appendUpdateDiagnostics = (status: UpdateStatus | null): void => {
        if (status?.phase !== "failed") return;
        appendUpdateText(
          status.error,
          updateRollbackUsable(status) ? "settings-update-summary" : "settings-update-error",
        );
      };

      const rollbackDownload = (status: UpdateStatus | null): HTMLAnchorElement | null => {
        if (
          status?.phase !== "failed" ||
          status.installation === "npm" ||
          !rollbackFailed(status)
        ) {
          return null;
        }
        const windowsInstaller = !manualWindowsInstallerLink.hidden;
        const download = document.createElement("a");
        download.className = "settings-command-button";
        download.href = windowsInstaller ? manualWindowsInstallerLink.href : releaseLink.href;
        download.target = "_blank";
        download.rel = "noopener noreferrer";
        download.append(
          windowsInstaller
            ? messages.updateDownloadWindowsInstaller
            : messages.updateDownloadFromReleases,
          createRendererSettingsIcon("external-link", 14),
        );
        return download;
      };

      const renderPendingStatus = (
        status: UpdateStatus | null,
        message: string,
        viewPhase: UpdateStatus["phase"] | "pending" | "unavailable" = status?.phase ?? "pending",
      ): void => {
        panel.dataset.updateState = viewPhase;
        delete panel.dataset.inline;
        panel.replaceChildren();
        panel.append(createPanelHead(document, viewPhase, message));
        appendServiceStopOutput(status);
        appendUpdateDiagnostics(status);
        const download = rollbackDownload(status);
        if (download) panel.append(createPanelActions(document, download));
        setManualFallback(viewPhase === "failed");
        if (
          status?.phase === "downloading" &&
          status.totalBytes !== undefined &&
          status.downloadedBytes !== undefined
        ) {
          const percent =
            status.totalBytes > 0
              ? Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 1000) / 10)
              : 0;
          panel.append(
            createUpdateProgress(document, {
              label: messages.updateDownloading,
              percent,
              detail: `${formatUpdateBytes(status.downloadedBytes)} / ${formatUpdateBytes(status.totalBytes)}`,
              percentText: `${percent}%`,
            }),
          );
        } else if (status?.phase === "downloading" && status.npmDownload) {
          const percent =
            status.npmDownload.total > 0
              ? Math.min(
                  100,
                  Math.round((status.npmDownload.completed / status.npmDownload.total) * 100),
                )
              : 0;
          panel.append(
            createUpdateProgress(document, {
              label: messages.updateDownloading,
              percent,
              detail: messages.updateNpmDownloadProgress
                .replace("{completed}", String(status.npmDownload.completed))
                .replace("{total}", String(status.npmDownload.total))
                .replace("{percent}", String(percent)),
            }),
          );
        }
      };

      const showWaitingPanel = (
        client: UpdatesPageClient,
        waiting: UpdateRestartWhenIdleState,
        tasks: readonly UpdateRunningTask[] = waitingTasks,
        errorMessage?: string | null,
      ): void => {
        waitingState = waiting;
        waitingTasks = tasks;
        syncWaitingBroadcast(waiting);
        renderUpdateWaitingPanel(panel, {
          waiting,
          targetVersion: latestCheckResult?.latestVersion ?? null,
          runningTasks: tasks,
          messages,
          busy: waitingActionBusy,
          error: errorMessage,
          onRestartNow: () => {
            if (waitingActionBusy || pending) return;
            const autoResume = waitingState?.autoResume ?? true;
            waitingPoll.stop();
            waitingState = null;
            waitingTasks = [];
            syncWaitingBroadcast(null);
            start(client, { autoResume });
          },
          onCancelWaiting: () => {
            if (waitingActionBusy || !client.cancelRestartWhenIdle) return;
            waitingActionBusy = true;
            showWaitingPanel(client, waitingState ?? waiting, waitingTasks);
            const cancelFn = client.cancelRestartWhenIdle.bind(client);
            void runBoundedRendererUpdateRequest(() => cancelFn(), context.signal)
              .then((result) => {
                if (context.signal.aborted) return;
                waitingActionBusy = false;
                if (result.cancelled) {
                  waitingPoll.stop();
                  waitingState = null;
                  waitingTasks = [];
                  syncWaitingBroadcast(null);
                  if (latestCheckResult) {
                    renderCheck({ ...latestCheckResult, restartWhenIdle: null }, client);
                  } else {
                    void load({ silent: true });
                  }
                  return;
                }
                void runBoundedRendererUpdateRequest(
                  () => client.readUpdateStatus(),
                  context.signal,
                )
                  .then((statusResult) => {
                    if (context.signal.aborted) return;
                    handleWaitingStatusResult(statusResult);
                    if (waitingState) waitingPoll.start(() => client.readUpdateStatus());
                  })
                  .catch((error) => {
                    if (context.signal.aborted) return;
                    const msg =
                      error instanceof RendererUpdateRequestTimeoutError
                        ? messages.updateRequestTimeout
                        : messages.updateServiceUnavailable;
                    showWaitingPanel(client, waitingState ?? waiting, waitingTasks, msg);
                    waitingPoll.start(() => client.readUpdateStatus());
                  });
              })
              .catch((error) => {
                if (context.signal.aborted) return;
                waitingActionBusy = false;
                const msg =
                  error instanceof RendererUpdateRequestTimeoutError
                    ? messages.updateRequestTimeout
                    : messages.updateServiceUnavailable;
                showWaitingPanel(client, waitingState ?? waiting, waitingTasks, msg);
              });
          },
        });
      };

      const startWaitingWhenIdle = (client: UpdatesPageClient, autoResume: boolean): void => {
        if (pending || !client.restartWhenIdle) return;
        pending = true;
        const requestLoadToken = loadToken;
        const restartWhenIdleFn = client.restartWhenIdle.bind(client);
        void context.runLatest(
          (signal) =>
            runBoundedRendererUpdateRequest(() => restartWhenIdleFn({ autoResume }), signal),
          {
            success(result) {
              pending = false;
              showWaitingPanel(client, result.restartWhenIdle, waitingTasks);
              waitingPoll.start(() => client.readUpdateStatus());
            },
            failure(error) {
              pending = false;
              if (
                error instanceof RendererUpdateRequestTimeoutError ||
                error instanceof RendererRequestTransportError
              ) {
                void runBoundedRendererUpdateRequest(
                  () => client.readUpdateStatus(),
                  context.signal,
                )
                  .then((statusResult) => {
                    if (context.signal.aborted || pending || loadToken !== requestLoadToken) return;
                    if (statusResult.restartWhenIdle || isPendingStatus(statusResult.status)) {
                      handleWaitingStatusResult(statusResult);
                      if (waitingState) waitingPoll.start(() => client.readUpdateStatus());
                      return;
                    }
                    renderRequestFailure(error, client, true);
                  })
                  .catch(() => {
                    if (context.signal.aborted || pending || loadToken !== requestLoadToken) return;
                    renderRequestFailure(error, client, true);
                  });
                return;
              }
              renderRequestFailure(error, client, true);
            },
          },
        );
      };

      let confirming = false;
      const requestStart = (
        client: UpdatesPageClient,
        fallbackRunningTaskCount: number,
        fallbackRunningTasks: readonly UpdateRunningTask[] = [],
      ): void => {
        if (pending || confirming) return;
        confirming = true;
        void (async () => {
          try {
            let latestRunningTaskCount = fallbackRunningTaskCount;
            let latestRunningTasks: readonly UpdateRunningTask[] = fallbackRunningTasks;
            try {
              const fresh = await runBoundedRendererUpdateRequest(
                () => client.checkUpdate(),
                context.signal,
              );
              if (context.signal.aborted) return;
              if (fresh) {
                latestRunningTaskCount = fresh.runningTaskCount ?? 0;
                latestRunningTasks = fresh.runningTasks ?? [];
              }
            } catch {
              if (context.signal.aborted) return;
            }
            if (latestRunningTaskCount > 0 || latestRunningTasks.length > 0) {
              waitingTasks = latestRunningTasks;
              const choice = await confirmUpdateWithRunningTasks(
                context.content,
                messages,
                context.signal,
                {
                  runningTaskCount: latestRunningTaskCount,
                  runningTasks: latestRunningTasks,
                  targetVersion: latestCheckResult?.latestVersion ?? null,
                  supportsRestartWhenIdle: typeof client.restartWhenIdle === "function",
                  pollTasks: async () => {
                    try {
                      const statusResult = await client.readUpdateStatus();
                      if (
                        statusResult.runningTaskCount !== undefined ||
                        statusResult.runningTasks !== undefined
                      ) {
                        return {
                          runningTaskCount: statusResult.runningTaskCount,
                          runningTasks: statusResult.runningTasks,
                        };
                      }
                    } catch {
                      // Fall back to checkUpdate when status endpoint is unavailable.
                    }
                    const refreshed = await client.checkUpdate();
                    return refreshed
                      ? {
                          runningTaskCount: refreshed.runningTaskCount,
                          runningTasks: refreshed.runningTasks,
                        }
                      : null;
                  },
                },
              );
              if (choice.action === "cancel" || context.signal.aborted) return;
              if (choice.action === "when-idle" && client.restartWhenIdle) {
                startWaitingWhenIdle(client, choice.autoResume);
                return;
              }
              if (!context.signal.aborted) {
                start(client, { autoResume: choice.autoResume });
              }
              return;
            }
            if (!context.signal.aborted) start(client);
          } finally {
            confirming = false;
          }
        })();
      };

      const start = (client: UpdatesPageClient, params?: UpdateStartParams): void => {
        if (pending) return;
        pending = true;
        waitingPoll.stop();
        waitingState = null;
        waitingTasks = [];
        syncWaitingBroadcast(null);
        const previousStatus = checkedStatus;
        renderPendingStatus(null, messages.updatePreparing);
        void context.runLatest(
          (signal) =>
            runBoundedRendererUpdateRequest(
              () => (params ? client.startUpdate(params) : client.startUpdate()),
              signal,
            ),
          {
            success(result) {
              pending = false;
              renderPendingStatus(
                result.status,
                statusMessage(result.status, messages) ?? messages.updatePreparing,
              );
              if (isPendingStatus(result.status)) statusPoll.start(() => client.readUpdateStatus());
            },
            failure(error) {
              pending = false;
              if (
                error instanceof RendererUpdateRequestTimeoutError ||
                error instanceof RendererRequestTransportError
              ) {
                renderPendingStatus(null, messages.updateReconnecting);
                statusPoll.start(() => client.readUpdateStatus(), previousStatus);
              } else {
                renderRequestFailure(error);
              }
            },
          },
        );
      };

      const renderCheck = (
        result: UpdateCheckResult | null,
        client: UpdatesPageClient,
        refreshFailure?: { readonly message: string },
      ): void => {
        if (result === null) {
          renderUnavailable(messages.runtimeCapabilityNotInstalled);
          return;
        }
        latestCheckResult = result;
        cache.setCheck(result);
        setMetadataLoading(false);
        setCheckSpinning(false, false);
        checkButton.hidden = false;
        checkedStatus = result.status;
        currentVersionValue.textContent = `v${result.currentVersion}`;
        currentVersionValue.hidden = false;
        const installText = installationLabel(result.installation, messages);
        installationValue.textContent = installText;
        installationValue.hidden = !installText;
        syncMetaSeparator();
        if (result.latestVersion && result.updateAvailable) {
          latestVersionValue.textContent = messages.updateLatestBadge.replace(
            "{version}",
            result.latestVersion,
          );
          latestVersionValue.className =
            "settings-version-pill settings-version-pill--latest settings-update-metadata__value--newer";
          latestVersionValue.hidden = false;
        } else if (result.latestVersion && result.error) {
          latestVersionValue.textContent = `v${result.latestVersion}`;
          latestVersionValue.className = "settings-version-pill";
          latestVersionValue.hidden = false;
        } else {
          latestVersionValue.textContent = "";
          latestVersionValue.className = "settings-version-pill settings-version-pill--latest";
          latestVersionValue.hidden = true;
        }
        manualNpm.hidden = result.installation !== "npm";
        manualWindowsInstallerLink.hidden = !windows || result.installation !== "windows-installer";
        if (windows && result.installation === "windows-installer" && result.latestVersion) {
          manualWindowsInstallerLink.href = windowsInstallerDownloadUrl(
            document.defaultView,
            result.latestVersion,
          );
        }
        releaseLink.href = result.releaseNotesUrl || urls.releasesLatestUrl;

        const operationMessage = statusMessage(result.status, messages);
        if (isPendingStatus(result.status)) {
          waitingPoll.stop();
          waitingState = null;
          syncWaitingBroadcast(null);
          renderPendingStatus(result.status, operationMessage ?? messages.updatePreparing);
          statusPoll.start(() => client.readUpdateStatus());
          renderReleaseTimeline();
          return;
        }
        if (result.restartWhenIdle) {
          showWaitingPanel(client, result.restartWhenIdle, result.runningTasks ?? []);
          waitingPoll.start(() => client.readUpdateStatus());
          renderReleaseTimeline();
          return;
        }
        waitingPoll.stop();
        if (waitingState) {
          waitingState = null;
          syncWaitingBroadcast(null);
        }
        const failedStatus = result.status?.phase === "failed" ? result.status : null;
        const warningStatus =
          !result.error &&
          !(result.updateAvailable && result.backgroundPhase === "failed") &&
          failedStatus?.version === result.currentVersion
            ? failedStatus
            : null;
        const actionableStatus =
          !warningStatus && failedStatus?.version === result.latestVersion ? failedStatus : null;
        const stagedReady =
          !result.error &&
          !actionableStatus &&
          result.updateAvailable &&
          result.installationAvailable &&
          result.latestVersion !== null &&
          result.stagedVersion === result.latestVersion &&
          result.backgroundPhase === "ready";
        const backgroundDownloading =
          !result.error &&
          !actionableStatus &&
          result.updateAvailable &&
          result.installationAvailable &&
          result.backgroundPhase === "downloading";
        const backgroundFailed =
          !result.error &&
          !actionableStatus &&
          result.updateAvailable &&
          result.backgroundPhase === "failed";
        const runningTaskCount = result.runningTaskCount ?? 0;
        const runningTasks = result.runningTasks ?? [];

        const view = result.error
          ? "error"
          : warningStatus
            ? "warning"
            : actionableStatus || backgroundFailed
              ? "failed"
              : stagedReady
                ? "ready"
                : backgroundDownloading
                  ? "downloading"
                  : result.updateAvailable
                    ? "available"
                    : "current";
        panel.dataset.updateState = view;
        panel.replaceChildren();
        setManualFallback(view === "error" || view === "failed");

        const inlineUpdate =
          !refreshFailure &&
          !result.error &&
          !warningStatus &&
          !actionableStatus &&
          !backgroundFailed &&
          !stagedReady &&
          !backgroundDownloading &&
          !(result.status?.phase === "failed" && result.status.serviceStopOutput) &&
          result.updateAvailable &&
          result.installationAvailable;
        if (inlineUpdate) panel.dataset.inline = "";
        else delete panel.dataset.inline;

        const checkedAtMeta = buildCheckedAtBadge(
          result.checkedAt,
          silentRefreshInFlight || result.stale === true,
        );
        panel.append(
          createPanelHead(
            document,
            view,
            warningStatus
              ? messages.updateCompletedWithWarning.replace(
                  "{version}",
                  `v${warningStatus.version}`,
                )
              : actionableStatus
                ? (statusMessage(actionableStatus, messages) ?? messages.updateFailed)
                : result.error
                  ? messages.updateFailed
                  : backgroundFailed
                    ? messages.updateBackgroundFailedTitle.replace(
                        "{version}",
                        result.latestVersion ?? "",
                      )
                    : backgroundDownloading
                      ? messages.updateBackgroundDownloading.replace(
                          "{version}",
                          result.latestVersion ?? "",
                        )
                      : result.updateAvailable
                        ? result.installationAvailable
                          ? messages.updateAvailable
                          : messages.updateWaitingForRegistry
                        : messages.updateUpToDate,
            checkedAtMeta,
          ),
        );
        if (!warningStatus) appendServiceStopOutput(result.status);
        if (stagedReady && result.latestVersion) {
          const summary = document.createElement("p");
          summary.className = "settings-update-summary";
          summary.textContent = messages.updateReadyDetail.replace(
            "{version}",
            result.latestVersion,
          );
          panel.append(summary);
        }
        if (backgroundDownloading && result.backgroundDownload) {
          const percent =
            result.backgroundDownload.totalBytes > 0
              ? Math.min(
                  100,
                  Math.round(
                    (result.backgroundDownload.downloadedBytes /
                      result.backgroundDownload.totalBytes) *
                      1000,
                  ) / 10,
                )
              : 0;
          panel.append(
            createUpdateProgress(document, {
              label: messages.updateDownloading,
              percent,
              detail: `${formatUpdateBytes(result.backgroundDownload.downloadedBytes)} / ${formatUpdateBytes(result.backgroundDownload.totalBytes)}`,
              percentText: `${percent}%`,
            }),
          );
        }
        if (warningStatus) {
          const warning = describeUpdateWarning(warningStatus, messages);
          appendUpdateText(warning.detail, "settings-update-summary");
          appendUpdateText(warning.diagnostic, "settings-update-summary");
        } else {
          appendUpdateDiagnostics(actionableStatus);
        }
        if (backgroundFailed) {
          if (result.backgroundError) {
            const error = document.createElement("p");
            error.className = "settings-update-error";
            error.textContent = result.backgroundError;
            panel.append(error);
          }
          const hint = document.createElement("p");
          hint.className = "settings-update-summary";
          hint.textContent = messages.updateBackgroundFailedHint;
          panel.append(hint);
        }
        if (result.error) {
          const error = document.createElement("p");
          error.className = "settings-update-error";
          error.textContent = result.error;
          panel.append(error);
        } else if (refreshFailure) {
          appendUpdateText(refreshFailure.message, "settings-update-error");
        }
        const manualDownload = warningStatus ? null : rollbackDownload(actionableStatus);
        const buttons: HTMLElement[] = manualDownload ? [manualDownload] : [];
        if (backgroundFailed) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "settings-command-button";
          retry.append(createRendererSettingsIcon("refresh", 16), messages.updateRetry);
          retry.addEventListener("click", () => {
            if (result.installationAvailable) requestStart(client, runningTaskCount, runningTasks);
            else void load({ force: true });
          });
          buttons.push(retry);
        } else if (result.updateAvailable && result.installationAvailable) {
          const update = document.createElement("button");
          update.type = "button";
          update.className = manualDownload
            ? "settings-command-button settings-command-button--secondary"
            : "settings-command-button";
          update.append(
            createRendererSettingsIcon("updates", 16),
            actionableStatus
              ? messages.updateRetryAutomatic
              : stagedReady
                ? messages.updateRestartToUpdate
                : messages.updateAndRestart,
          );
          update.addEventListener("click", () =>
            requestStart(client, runningTaskCount, runningTasks),
          );
          buttons.push(update);
        }
        if (result.error || (refreshFailure && !backgroundFailed)) {
          buttons.push(createRetryCheckButton());
        }
        if (buttons.length > 0) panel.append(createPanelActions(document, ...buttons));
        renderReleaseTimeline();
      };

      let latestHistoryToken = 0;
      const loadReleaseHistory = (client: UpdatesPageClient, force = false): void => {
        if (!client.listReleaseHistory) return;
        const listHistory = client.listReleaseHistory.bind(client);
        const historyToken = ++latestHistoryToken;
        const showInitialLoading = !latestHistoryResult && !latestCheckResult?.releaseNotes;
        if (showInitialLoading) {
          historyLoading = true;
          renderReleaseTimeline();
        }
        void runBoundedRendererUpdateRequest(
          () => listHistory({ limit: RELEASE_HISTORY_LIMIT, ...(force ? { force: true } : {}) }),
          context.signal,
        )
          .then((result) => {
            if (context.signal.aborted || historyToken !== latestHistoryToken) return;
            historyLoading = false;
            latestHistoryResult = result;
            cache.setHistory(result);
            renderReleaseTimeline();
          })
          .catch(() => {
            if (context.signal.aborted || historyToken !== latestHistoryToken) return;
            historyLoading = false;
            if (!latestHistoryResult && latestCheckResult?.releaseNotes) {
              latestHistoryResult = { releases: [], fetchedAt: null, degraded: true };
            }
            renderReleaseTimeline();
          });
      };

      let loadToken = 0;
      const load = ({
        recheck,
        force = false,
        silent = false,
      }: { recheck?: UpdateStatus; force?: boolean; silent?: boolean } = {}): Promise<void> => {
        const client = getClient();
        if (!client) {
          renderUnavailable(messages.runtimeCapabilityNotInstalled);
          return Promise.resolve();
        }
        statusPoll.stop();
        const token = ++loadToken;
        let settled = false;
        const preserveExisting = latestCheckResult !== null;
        if (silent) {
          silentRefreshInFlight = true;
          if (preserveExisting) renderCheck(latestCheckResult, client);
        } else {
          pending = true;
          if (preserveExisting) {
            setCheckSpinning(true, true);
          } else {
            setMetadataLoading(true);
            if (!recheck) renderPendingStatus(null, messages.updateChecking);
          }
        }
        const checkParams: UpdateCheckParams | undefined = force ? { force: true } : undefined;
        return context
          .runLatest(
            (signal) =>
              runBoundedRendererUpdateRequest(
                () => (checkParams ? client.checkUpdate(checkParams) : client.checkUpdate()),
                signal,
              ),
            {
              success(result) {
                settled = true;
                pending = false;
                silentRefreshInFlight = false;
                setCheckSpinning(false, false);
                if (
                  recheck &&
                  (!result ||
                    result.error ||
                    result.status?.phase !== "failed" ||
                    result.status.version !== recheck.version ||
                    result.status.updatedAt !== recheck.updatedAt)
                ) {
                  setMetadataLoading(false);
                  restoreMetadata();
                  return;
                }
                renderCheck(result, client);
                if (result !== null && result.stale === true && !force) {
                  // Host returned a stale cached snapshot immediately and kicked off
                  // a background refresh; follow up silently once to pick up fresh data.
                  void load({ force: true, silent: true });
                }
              },
              failure(error) {
                settled = true;
                pending = false;
                silentRefreshInFlight = false;
                setCheckSpinning(false, false);
                if (silent && preserveExisting) {
                  renderCheck(latestCheckResult, client);
                  return;
                }
                setMetadataLoading(false);
                restoreMetadata();
                if (!recheck) renderRequestFailure(error, client, true);
              },
            },
          )
          .finally(() => {
            if (!settled && loadToken === token) {
              pending = false;
              silentRefreshInFlight = false;
              setMetadataLoading(false);
              setCheckSpinning(false, false);
              restoreMetadata();
            }
          });
      };

      checkButton.addEventListener("click", () => {
        if (pending) return;
        const client = getClient();
        if (client) loadReleaseHistory(client, true);
        void load({ force: true });
      });

      const initialClient = getClient();
      if (initialClient && latestCheckResult) {
        // Instant paint from session/localStorage cache without blocking skeleton or spinner.
        renderCheck(latestCheckResult, initialClient);
        loadReleaseHistory(initialClient, false);
        recoveryBanner.refresh();
        void load({ silent: true });
      } else {
        if (latestHistoryResult && latestHistoryResult.releases.length > 0) {
          renderReleaseTimeline();
        }
        if (initialClient) {
          loadReleaseHistory(initialClient, false);
          recoveryBanner.refresh();
        }
        void load();
      }

      return () => {
        if (copyResetTimer !== undefined) {
          document.defaultView?.clearTimeout(copyResetTimer);
          copyResetTimer = undefined;
        }
        waitingPoll.dispose();
        statusPoll.dispose();
      };
    },
  });
}

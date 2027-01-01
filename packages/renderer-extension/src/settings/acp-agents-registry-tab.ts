import {
  featuredAcpRegistryAgentById,
  isBuiltInCoveredAcpRegistryAgent,
  type AcpRegistryAgentSummary,
  type AcpRegistryDistributionKind,
  type AcpRegistryInstallConfirmation,
  type AcpRegistryListResult,
} from "@codexhost/shared-contracts";
import type { RendererAcpAgentsClient } from "../acp-registry-client.js";
import type { AcpAgentsMessages } from "./acp-agents-messages.js";
import { formatAcpMessage } from "./acp-agents-messages.js";
import {
  ACP_BADGE_DANGER,
  ACP_BADGE_NEUTRAL,
  ACP_BADGE_SUCCESS,
  ACP_BADGE_WARNING,
  ACP_BTN_DANGER_GHOST,
  ACP_BTN_DANGER_SOLID,
  ACP_BTN_GHOST,
  ACP_BTN_PRIMARY,
  ACP_BTN_SECONDARY,
  ACP_BTN_TINTED,
  ACP_INPUT_CLASS,
  ACP_NOTICE_CLASSES,
  abortableDelay,
  createAcpButton,
  createFeaturedAcpAgentIcon,
  extractErrorMessage,
  isAbortError,
  isImeComposing,
  parseSafeHttpsUrl,
  type AcpNoticePayload,
} from "./acp-agents-shared.js";
import { createRendererSettingsIcon, createRendererSettingsSpinner } from "./icons.js";

export type AcpRegistryFilter = "all" | "installed" | "autoInstall";

export interface AcpCustomDraftSeed {
  readonly id: string;
  readonly name: string;
}

export interface AcpRegistryTabController {
  readonly element: HTMLElement;
  load(refresh?: boolean): Promise<void>;
  openInstallForAgent(agentId: string): Promise<void>;
  hasSubView(): boolean;
  closeSubView(): boolean;
  isBusy(): boolean;
  dispose(): void;
}

export interface AcpActiveInstallSnapshot {
  readonly agent: AcpRegistryAgentSummary;
  readonly confirmation: AcpRegistryInstallConfirmation;
  readonly isUpdate: boolean;
  readonly status: "running" | "succeeded" | "failed";
  readonly restartRequired?: boolean;
  readonly error?: string;
}

export interface AcpInstallTracker {
  getState(): AcpActiveInstallSnapshot | null;
  start(
    agent: AcpRegistryAgentSummary,
    confirmation: AcpRegistryInstallConfirmation,
    isUpdate: boolean,
  ): Promise<void>;
  clearTerminal(): void;
  subscribe(listener: (state: AcpActiveInstallSnapshot | null) => void): () => void;
}

export interface AcpRegistryTabOptions {
  readonly document: Document;
  readonly messages: AcpAgentsMessages;
  readonly client: RendererAcpAgentsClient;
  readonly pollIntervalMs: number;
  readonly installTracker?: AcpInstallTracker;
  readonly onNotice: (notice: AcpNoticePayload | null) => void;
  readonly onCatalogLoaded: (catalog: AcpRegistryListResult) => void;
  readonly onMutated: () => void;
  readonly onOpenCustomDraft: (seed: AcpCustomDraftSeed) => void;
}

const FILTER_BTN_IDLE =
  "inline-flex min-h-7 pointer-coarse:min-h-10 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 text-xs leading-4 font-medium text-settings-muted transition-colors hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";
const FILTER_BTN_ACTIVE =
  "inline-flex min-h-7 pointer-coarse:min-h-10 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-settings-panel px-2.5 text-xs leading-4 font-medium text-settings-text shadow-settings-control focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

function canAutoInstall(agent: AcpRegistryAgentSummary): boolean {
  return agent.resolution.canAutoInstall && Boolean(agent.resolution.confirmation);
}

function distributionLabel(kind: AcpRegistryDistributionKind, messages: AcpAgentsMessages): string {
  switch (kind) {
    case "binary":
      return messages.distBinary;
    case "npx":
      return messages.distNpx;
    case "uvx":
      return messages.distUvx;
  }
}

export function createAcpRegistryTab(options: AcpRegistryTabOptions): AcpRegistryTabController {
  const { document, messages, client, pollIntervalMs } = options;

  const root = document.createElement("div");
  root.className = "flex min-w-0 flex-col gap-3";
  root.dataset.acpTabPanel = "registry";

  let catalog: AcpRegistryListResult | null = null;
  let loading = false;
  let loadError: string | null = null;
  let searchQuery = "";
  let filter: AcpRegistryFilter = "all";
  let confirmUninstallId: string | null = null;
  let uninstallingId: string | null = null;

  let pendingInstall: {
    readonly agent: AcpRegistryAgentSummary;
    readonly confirmation: AcpRegistryInstallConfirmation;
    readonly isUpdate: boolean;
  } | null = null;
  let targetInstallState:
    | { readonly kind: "loading"; readonly agentId: string }
    | {
        readonly kind: "error";
        readonly agentId: string;
        readonly message: string;
        readonly retryable: boolean;
      }
    | { readonly kind: "blocked"; readonly agent: AcpRegistryAgentSummary }
    | null = null;
  let installing = false;
  let installError: string | null = null;

  let loadController: AbortController | null = null;
  let installController: AbortController | null = null;
  let uninstallController: AbortController | null = null;
  let unsubscribeTracker: (() => void) | null = null;
  let disposed = false;

  const abortAll = (): void => {
    loadController?.abort();
    loadController = null;
    if (!options.installTracker) {
      installController?.abort();
      installController = null;
    }
    uninstallController?.abort();
    uninstallController = null;
    unsubscribeTracker?.();
    unsubscribeTracker = null;
  };

  // Persistent toolbar controls so typing in search never loses input focus on re-render.
  const toolbar = document.createElement("div");
  toolbar.className = "flex flex-wrap items-center gap-2";

  const searchWrap = document.createElement("div");
  searchWrap.className = "relative min-w-0 flex-1";
  const searchIconWrap = document.createElement("span");
  searchIconWrap.className =
    "pointer-events-none absolute top-1/2 left-2.5 inline-flex -translate-y-1/2 text-settings-subtle";
  searchIconWrap.append(createRendererSettingsIcon("search", 14));

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = `${ACP_INPUT_CLASS} pr-8 pl-8`;
  searchInput.placeholder = messages.searchPlaceholder;
  searchInput.setAttribute("aria-label", messages.searchLabel);
  searchInput.autocomplete = "off";
  searchInput.spellcheck = false;
  searchInput.dataset.acpRegistrySearch = "true";

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className =
    "absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-settings-subtle hover:bg-settings-surface-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-settings-focus";
  clearBtn.setAttribute("aria-label", messages.clearSearch);
  clearBtn.append(createRendererSettingsIcon("close", 12));
  clearBtn.hidden = true;

  let composing = false;
  const applySearch = (): void => {
    searchQuery = searchInput.value;
    clearBtn.hidden = searchQuery.length === 0;
    renderListRegion();
  };
  searchInput.addEventListener("compositionstart", () => {
    composing = true;
  });
  searchInput.addEventListener("compositionend", () => {
    composing = false;
    applySearch();
  });
  searchInput.addEventListener("input", () => {
    if (composing) return;
    applySearch();
  });
  searchInput.addEventListener("keydown", (event) => {
    if (isImeComposing(event)) {
      event.stopPropagation();
    }
  });
  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    composing = false;
    applySearch();
    searchInput.focus();
  });
  searchWrap.append(searchIconWrap, searchInput, clearBtn);

  const refreshBtn = createAcpButton(document, messages.refresh, ACP_BTN_SECONDARY, "refresh");
  refreshBtn.dataset.acpRegistryRefresh = "true";
  refreshBtn.addEventListener("click", () => {
    void load(true);
  });
  toolbar.append(searchWrap, refreshBtn);

  const filterBar = document.createElement("div");
  filterBar.className =
    "inline-flex max-w-full flex-wrap items-center gap-1 self-start rounded-lg bg-settings-surface p-1";
  filterBar.setAttribute("role", "group");
  filterBar.dataset.acpRegistryFilters = "true";

  const filterDefinitions: readonly { id: AcpRegistryFilter; label: string }[] = [
    { id: "all", label: messages.filterAll },
    { id: "installed", label: messages.filterInstalled },
    { id: "autoInstall", label: messages.filterAutoInstall },
  ];
  const filterButtons = new Map<
    AcpRegistryFilter,
    { button: HTMLButtonElement; countEl: HTMLSpanElement }
  >();
  for (const def of filterDefinitions) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.acpRegistryFilter = def.id;
    const text = document.createElement("span");
    text.textContent = def.label;
    const countEl = document.createElement("span");
    countEl.className = "text-[11px] text-settings-subtle tabular-nums";
    countEl.textContent = "0";
    button.append(text, countEl);
    button.addEventListener("click", () => {
      if (filter === def.id) return;
      filter = def.id;
      confirmUninstallId = null;
      updateFilterBar();
      renderListRegion();
    });
    filterButtons.set(def.id, { button, countEl });
    filterBar.append(button);
  }

  const readOnlyBanner = document.createElement("div");
  readOnlyBanner.className = ACP_NOTICE_CLASSES.warning;
  readOnlyBanner.setAttribute("role", "status");
  readOnlyBanner.hidden = true;
  readOnlyBanner.append(createRendererSettingsIcon("info", 14));
  const readOnlyText = document.createElement("span");
  readOnlyText.textContent = messages.readOnlyNotice;
  readOnlyBanner.append(readOnlyText);

  const listRegion = document.createElement("div");
  listRegion.className = "flex min-w-0 flex-col";

  const confirmRegion = document.createElement("div");
  confirmRegion.className = "flex min-w-0 flex-col gap-3";
  confirmRegion.hidden = true;

  root.append(toolbar, filterBar, readOnlyBanner, listRegion, confirmRegion);

  const updateRefreshButton = (): void => {
    refreshBtn.disabled = loading || installing;
    refreshBtn.replaceChildren(
      loading
        ? createRendererSettingsSpinner(14, document)
        : createRendererSettingsIcon("refresh", 14),
    );
    const label = document.createElement("span");
    label.textContent = loading ? messages.refreshing : messages.refresh;
    refreshBtn.append(label);
  };

  const updateFilterBar = (): void => {
    const agents = catalog?.agents ?? [];
    const counts: Record<AcpRegistryFilter, number> = {
      all: agents.length,
      installed: agents.filter((agent) => Boolean(agent.installedVersion)).length,
      autoInstall: agents.filter(canAutoInstall).length,
    };
    for (const [id, entry] of filterButtons) {
      const active = filter === id;
      entry.button.className = active ? FILTER_BTN_ACTIVE : FILTER_BTN_IDLE;
      entry.button.setAttribute("aria-pressed", String(active));
      entry.countEl.textContent = String(counts[id]);
    }
  };

  const matchesFilterAndSearch = (agent: AcpRegistryAgentSummary): boolean => {
    if (filter === "installed" && !agent.installedVersion) return false;
    if (filter === "autoInstall" && !canAutoInstall(agent)) return false;
    const query = searchQuery.trim().toLowerCase();
    if (!query) return true;
    return (
      agent.name.toLowerCase().includes(query) ||
      agent.id.toLowerCase().includes(query) ||
      (agent.description?.toLowerCase().includes(query) ?? false)
    );
  };

  const createExternalLink = (url: string, label: string): HTMLAnchorElement => {
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className =
      "inline-flex items-center gap-1 text-xs text-settings-muted underline-offset-2 transition-colors hover:text-settings-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";
    link.append(label, createRendererSettingsIcon("external-link", 12));
    return link;
  };

  const runUninstall = async (agent: AcpRegistryAgentSummary): Promise<void> => {
    if (uninstallingId || installing) return;
    uninstallingId = agent.id;
    confirmUninstallId = null;
    options.onNotice(null);
    renderListRegion();

    uninstallController?.abort();
    const controller = new AbortController();
    uninstallController = controller;
    try {
      const result = await client.uninstallRegistry({ agentId: agent.id }, controller.signal);
      if (disposed || controller.signal.aborted) return;
      uninstallingId = null;
      options.onNotice({
        tone: result.restartRequired ? "warning" : "success",
        text: formatAcpMessage(
          result.restartRequired ? messages.uninstallSucceededRestart : messages.uninstallSucceeded,
          { name: agent.name },
        ),
      });
      await load(false);
      options.onMutated();
    } catch (error) {
      if (disposed || isAbortError(error)) return;
      uninstallingId = null;
      options.onNotice({
        tone: "error",
        text: extractErrorMessage(error, messages.uninstallFailedFallback),
      });
      renderListRegion();
    }
  };

  const renderAgentRow = (agent: AcpRegistryAgentSummary, writable: boolean): HTMLElement => {
    const row = document.createElement("div");
    row.className =
      "relative flex flex-wrap items-start justify-between gap-3 py-3 before:pointer-events-none before:absolute before:top-0 before:right-0 before:left-0 before:h-px before:bg-settings-divider first:before:hidden";
    row.dataset.acpRegistryAgent = agent.id;

    const lead = document.createElement("div");
    lead.className = "flex min-w-0 flex-1 items-start gap-2.5";

    const featured = featuredAcpRegistryAgentById(agent.id);
    const iconWrap = document.createElement("span");
    iconWrap.className = featured
      ? "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-settings-surface text-settings-text"
      : "mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-settings-surface text-settings-muted";
    iconWrap.setAttribute("aria-hidden", "true");
    iconWrap.dataset.acpRegistryIcon = agent.id;
    iconWrap.append(
      featured
        ? createFeaturedAcpAgentIcon(document, featured, 16)
        : createRendererSettingsIcon("plug", 16),
    );

    const info = document.createElement("div");
    info.className = "flex min-w-0 flex-1 flex-col gap-1";

    const titleLine = document.createElement("div");
    titleLine.className = "flex min-w-0 flex-wrap items-center gap-1.5";

    const nameEl = document.createElement("span");
    nameEl.className = "truncate text-[13px] leading-5 font-medium text-settings-text";
    nameEl.textContent = agent.name;
    titleLine.append(nameEl);

    const versionEl = document.createElement("span");
    versionEl.className =
      "font-mono [font-variant-ligatures:none] text-[11px] leading-4 text-settings-subtle tabular-nums";
    versionEl.textContent = formatAcpMessage(messages.versionLabel, { version: agent.version });
    titleLine.append(versionEl);

    if (agent.resolution.kind) {
      const distBadge = document.createElement("span");
      distBadge.className = ACP_BADGE_NEUTRAL;
      distBadge.textContent = distributionLabel(agent.resolution.kind, messages);
      titleLine.append(distBadge);
    }

    if (isBuiltInCoveredAcpRegistryAgent(agent.id)) {
      const builtInBadge = document.createElement("span");
      builtInBadge.className = ACP_BADGE_NEUTRAL;
      builtInBadge.dataset.acpBuiltinCovered = agent.id;
      builtInBadge.textContent = messages.builtInAvailableBadge;
      titleLine.append(builtInBadge);
    }

    if (agent.installedVersion) {
      const installedBadge = document.createElement("span");
      installedBadge.className = ACP_BADGE_SUCCESS;
      installedBadge.dataset.acpInstalledBadge = agent.id;
      installedBadge.textContent = formatAcpMessage(messages.installedBadge, {
        version: agent.installedVersion,
      });
      titleLine.append(installedBadge);
    }

    info.append(titleLine);

    if (agent.description) {
      const desc = document.createElement("p");
      desc.className = "m-0 text-xs leading-[18px] text-settings-muted";
      desc.textContent = agent.description;
      info.append(desc);
    }

    const metaLine = document.createElement("div");
    metaLine.className = "flex flex-wrap items-center gap-x-3 gap-y-1";
    const idCode = document.createElement("code");
    idCode.className =
      "font-mono [font-variant-ligatures:none] text-[11px] leading-4 text-settings-subtle";
    idCode.textContent = agent.id;
    metaLine.append(idCode);

    const website = parseSafeHttpsUrl(agent.website);
    if (website) metaLine.append(createExternalLink(website, messages.websiteLink));
    const repo = parseSafeHttpsUrl(agent.repository);
    if (repo) metaLine.append(createExternalLink(repo, messages.repositoryLink));
    info.append(metaLine);

    const autoInstallable = canAutoInstall(agent);
    if (!autoInstallable && !agent.installedVersion) {
      const blockedBox = document.createElement("div");
      blockedBox.className = "mt-1 flex flex-wrap items-center gap-2 text-xs";
      blockedBox.dataset.acpBlockedReason = agent.resolution.blockedReason ?? "unavailable";

      const reasonBadge = document.createElement("span");
      reasonBadge.className =
        agent.resolution.blockedReason === "unsupportedPlatform"
          ? ACP_BADGE_WARNING
          : ACP_BADGE_DANGER;
      reasonBadge.textContent = agent.resolution.blockedReason
        ? messages.blockedReasons[agent.resolution.blockedReason]
        : messages.blockedFallback;

      const guide = document.createElement("span");
      guide.className = "text-xs text-settings-subtle";
      guide.textContent = messages.blockedGuideHint;

      blockedBox.append(reasonBadge, guide);
      info.append(blockedBox);
    }

    const actions = document.createElement("div");
    actions.className = "flex shrink-0 flex-wrap items-center gap-1.5 max-sm:w-full";

    const isInstalled = Boolean(agent.installedVersion);
    const isUninstalling = uninstallingId === agent.id;

    if (isInstalled) {
      if (agent.updateAvailable && autoInstallable && agent.resolution.confirmation) {
        const updateBtn = createAcpButton(
          document,
          messages.updateButton,
          ACP_BTN_TINTED,
          "download",
        );
        updateBtn.dataset.acpUpdateAgent = agent.id;
        updateBtn.disabled = !writable || isUninstalling;
        if (!writable) updateBtn.title = messages.readOnlyNotice;
        updateBtn.addEventListener("click", () => {
          if (!agent.resolution.confirmation) return;
          openConfirmView(agent, agent.resolution.confirmation, true);
        });
        actions.append(updateBtn);
      }

      if (confirmUninstallId === agent.id) {
        const confirmBtn = createAcpButton(
          document,
          messages.confirmUninstallButton,
          ACP_BTN_DANGER_SOLID,
          "trash",
        );
        confirmBtn.dataset.acpConfirmUninstall = agent.id;
        confirmBtn.disabled = !writable || isUninstalling;
        confirmBtn.addEventListener("click", () => {
          void runUninstall(agent);
        });
        const cancelBtn = createAcpButton(document, messages.cancel, ACP_BTN_SECONDARY);
        cancelBtn.addEventListener("click", () => {
          confirmUninstallId = null;
          renderListRegion();
        });
        actions.append(confirmBtn, cancelBtn);
      } else {
        const uninstallBtn = createAcpButton(
          document,
          isUninstalling ? messages.uninstallingButton : messages.uninstallButton,
          ACP_BTN_DANGER_GHOST,
          "trash",
        );
        uninstallBtn.dataset.acpUninstallAgent = agent.id;
        uninstallBtn.disabled = !writable || isUninstalling;
        if (!writable) uninstallBtn.title = messages.readOnlyNotice;
        uninstallBtn.addEventListener("click", () => {
          confirmUninstallId = agent.id;
          renderListRegion();
        });
        actions.append(uninstallBtn);
      }
    } else if (autoInstallable && agent.resolution.confirmation) {
      const installBtn = createAcpButton(
        document,
        messages.installButton,
        ACP_BTN_TINTED,
        "download",
      );
      installBtn.dataset.acpInstallAgent = agent.id;
      installBtn.disabled = !writable;
      if (!writable) installBtn.title = messages.readOnlyNotice;
      installBtn.addEventListener("click", () => {
        if (!agent.resolution.confirmation) return;
        openConfirmView(agent, agent.resolution.confirmation, false);
      });
      actions.append(installBtn);
    } else {
      const customBtn = createAcpButton(
        document,
        messages.switchToCustomButton,
        ACP_BTN_SECONDARY,
        "add",
      );
      customBtn.dataset.acpFallbackCustom = agent.id;
      customBtn.addEventListener("click", () => {
        options.onOpenCustomDraft({ id: agent.harnessId, name: agent.name });
      });
      actions.append(customBtn);
    }

    lead.append(iconWrap, info);
    row.append(lead, actions);
    return row;
  };

  const hasSubView = (): boolean => pendingInstall !== null || targetInstallState !== null;

  const renderListRegion = (): void => {
    const showConfirm = hasSubView();
    toolbar.hidden = showConfirm;
    filterBar.hidden = showConfirm;
    readOnlyBanner.hidden = showConfirm || !catalog || catalog.writable;
    listRegion.hidden = showConfirm;
    confirmRegion.hidden = !showConfirm;
    if (showConfirm) return;

    listRegion.replaceChildren();
    if (loading && !catalog) {
      const box = document.createElement("div");
      box.className = "flex items-center justify-center gap-2 py-10 text-xs text-settings-muted";
      box.setAttribute("role", "status");
      box.append(createRendererSettingsSpinner(14, document), messages.loadingRegistry);
      listRegion.append(box);
      return;
    }

    if (loadError && !catalog) {
      const box = document.createElement("div");
      box.className = "flex flex-col items-start gap-2.5 py-6";
      const alert = document.createElement("div");
      alert.className = `${ACP_NOTICE_CLASSES.error} w-full`;
      alert.setAttribute("role", "alert");
      alert.append(createRendererSettingsIcon("alert", 14));
      const text = document.createElement("span");
      text.textContent = loadError;
      alert.append(text);
      const retryBtn = createAcpButton(document, messages.retry, ACP_BTN_SECONDARY, "refresh");
      retryBtn.addEventListener("click", () => {
        void load(true);
      });
      box.append(alert, retryBtn);
      listRegion.append(box);
      return;
    }

    const agents = catalog?.agents ?? [];
    if (agents.length === 0) {
      const empty = document.createElement("p");
      empty.className = "m-0 py-8 text-center text-xs text-settings-muted";
      empty.textContent = messages.emptyRegistry;
      listRegion.append(empty);
      return;
    }

    const filtered = agents.filter(matchesFilterAndSearch);
    if (filtered.length === 0) {
      const empty = document.createElement("p");
      empty.className = "m-0 py-8 text-center text-xs text-settings-muted";
      empty.textContent = messages.emptySearch;
      listRegion.append(empty);
      return;
    }

    const writable = catalog?.writable ?? false;
    for (const agent of filtered) {
      listRegion.append(renderAgentRow(agent, writable));
    }
  };

  const renderTargetInstallState = (): void => {
    confirmRegion.replaceChildren();
    if (!targetInstallState) return;
    const state = targetInstallState;

    const topRow = document.createElement("div");
    topRow.className = "flex items-center justify-between gap-2";
    const backBtn = createAcpButton(document, messages.backToList, ACP_BTN_GHOST, "chevron-left");
    backBtn.dataset.acpInstallBack = "true";
    backBtn.addEventListener("click", () => {
      targetInstallState = null;
      renderListRegion();
      if (!catalog && !loading) void load(false);
    });
    topRow.append(backBtn);
    confirmRegion.append(topRow);

    if (state.kind === "loading") {
      const box = document.createElement("div");
      box.className = "flex items-center justify-center gap-2 py-10 text-xs text-settings-muted";
      box.setAttribute("role", "status");
      box.dataset.acpTargetInstallLoading = state.agentId;
      const displayName = featuredAcpRegistryAgentById(state.agentId)?.name ?? state.agentId;
      box.append(
        createRendererSettingsSpinner(14, document),
        formatAcpMessage(messages.preparingInstall, { name: displayName }),
      );
      confirmRegion.append(box);
      return;
    }

    if (state.kind === "error") {
      const errBox = document.createElement("div");
      errBox.className = ACP_NOTICE_CLASSES.error;
      errBox.setAttribute("role", "alert");
      errBox.dataset.acpTargetInstallError = state.agentId;
      errBox.append(createRendererSettingsIcon("alert", 14));
      const errText = document.createElement("span");
      errText.textContent = state.message;
      errBox.append(errText);
      confirmRegion.append(errBox);

      if (state.retryable) {
        const actions = document.createElement("div");
        actions.className = "flex flex-wrap items-center justify-end gap-2 pt-1";
        const retryBtn = createAcpButton(document, messages.retry, ACP_BTN_SECONDARY, "refresh");
        retryBtn.addEventListener("click", () => {
          void openInstallForAgent(state.agentId);
        });
        actions.append(retryBtn);
        confirmRegion.append(actions);
      }
      return;
    }

    const { agent } = state;
    const heading = document.createElement("div");
    heading.className = "flex items-center gap-2";
    const featured = featuredAcpRegistryAgentById(agent.id);
    if (featured) {
      const iconWrap = document.createElement("span");
      iconWrap.className =
        "inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-settings-surface text-settings-text";
      iconWrap.setAttribute("aria-hidden", "true");
      iconWrap.append(createFeaturedAcpAgentIcon(document, featured, 16));
      heading.append(iconWrap);
    }
    const title = document.createElement("h3");
    title.className = "m-0 text-[15px] leading-6 font-medium text-settings-text";
    title.textContent = agent.name;
    heading.append(title);

    const blockedNotice = document.createElement("div");
    blockedNotice.className =
      agent.resolution.blockedReason === "unsupportedPlatform"
        ? ACP_NOTICE_CLASSES.warning
        : ACP_NOTICE_CLASSES.error;
    blockedNotice.setAttribute("role", "alert");
    blockedNotice.dataset.acpBlockedReason = agent.resolution.blockedReason ?? "unavailable";
    blockedNotice.append(createRendererSettingsIcon("alert", 14));
    const blockedCopy = document.createElement("div");
    blockedCopy.className = "flex min-w-0 flex-col gap-0.5";
    const reasonText = document.createElement("span");
    reasonText.className = "font-medium";
    reasonText.textContent = agent.resolution.blockedReason
      ? messages.blockedReasons[agent.resolution.blockedReason]
      : messages.blockedFallback;
    const guideText = document.createElement("span");
    guideText.className = "opacity-90";
    guideText.textContent = messages.blockedGuideHint;
    blockedCopy.append(reasonText, guideText);
    blockedNotice.append(blockedCopy);

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center justify-end gap-2 pt-1";
    const customBtn = createAcpButton(
      document,
      messages.switchToCustomButton,
      ACP_BTN_TINTED,
      "add",
    );
    customBtn.dataset.acpFallbackCustom = agent.id;
    customBtn.addEventListener("click", () => {
      targetInstallState = null;
      options.onOpenCustomDraft({ id: agent.harnessId, name: agent.name });
    });
    actions.append(customBtn);
    confirmRegion.append(heading, blockedNotice, actions);
  };

  const renderConfirmView = (): void => {
    confirmRegion.replaceChildren();
    if (!pendingInstall) return;
    const { agent, confirmation, isUpdate } = pendingInstall;
    const writable = catalog?.writable ?? true;

    const topRow = document.createElement("div");
    topRow.className = "flex items-center justify-between gap-2";
    const backBtn = createAcpButton(document, messages.backToList, ACP_BTN_GHOST, "chevron-left");
    backBtn.dataset.acpInstallBack = "true";
    backBtn.disabled = installing;
    backBtn.addEventListener("click", () => {
      if (installing) return;
      pendingInstall = null;
      installError = null;
      renderListRegion();
    });
    topRow.append(backBtn);

    const heading = document.createElement("div");
    heading.className = "flex flex-col gap-1";
    const titleRow = document.createElement("div");
    titleRow.className = "flex items-center gap-2";
    const featured = featuredAcpRegistryAgentById(agent.id);
    if (featured) {
      const iconWrap = document.createElement("span");
      iconWrap.className =
        "inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-settings-surface text-settings-text";
      iconWrap.setAttribute("aria-hidden", "true");
      iconWrap.append(createFeaturedAcpAgentIcon(document, featured, 16));
      titleRow.append(iconWrap);
    }
    const title = document.createElement("h3");
    title.className = "m-0 text-[15px] leading-6 font-medium text-settings-text";
    title.textContent = formatAcpMessage(
      isUpdate ? messages.confirmUpdateTitle : messages.confirmInstallTitle,
      { name: agent.name },
    );
    titleRow.append(title);
    const subtitle = document.createElement("p");
    subtitle.className = "m-0 text-xs leading-[18px] text-settings-muted";
    subtitle.textContent = messages.confirmSubtitle;
    heading.append(titleRow, subtitle);

    const dl = document.createElement("dl");
    dl.className =
      "m-0 grid grid-cols-[minmax(110px,auto)_minmax(0,1fr)] max-sm:grid-cols-1 gap-x-4 gap-y-2 rounded-xl border border-settings-border bg-settings-subpanel-fill p-3.5 text-xs";
    dl.dataset.acpInstallSnapshot = "true";

    const addField = (label: string, value: string, mono = false, testKey?: string): void => {
      const dt = document.createElement("dt");
      dt.className = "m-0 font-medium text-settings-muted";
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.className = mono
        ? "m-0 min-w-0 break-all font-mono [font-variant-ligatures:none] text-settings-text"
        : "m-0 min-w-0 break-words text-settings-text";
      if (testKey) dd.dataset.acpSnapshotField = testKey;
      dd.textContent = value;
      dl.append(dt, dd);
    };

    addField(messages.fieldAgentId, confirmation.agentId, true, "agentId");
    addField(messages.fieldVersion, confirmation.version, true, "version");
    if (confirmation.platform) {
      addField(messages.fieldPlatform, confirmation.platform, true, "platform");
    }
    addField(
      messages.fieldDistribution,
      distributionLabel(confirmation.distributionKind, messages),
      true,
      "distributionKind",
    );
    addField(messages.fieldTargetSpec, confirmation.targetSpec, true, "targetSpec");
    addField(messages.fieldCommand, confirmation.command, true, "command");
    if (confirmation.args && confirmation.args.length > 0) {
      addField(messages.fieldArgs, confirmation.args.join(" "), true, "args");
    }
    if (confirmation.env && Object.keys(confirmation.env).length > 0) {
      addField(
        messages.fieldEnv,
        Object.entries(confirmation.env)
          .map(([k, v]) => `${k}=${v}`)
          .join(", "),
        true,
        "env",
      );
    }
    addField(
      messages.fieldSha256,
      confirmation.sha256 ?? messages.sha256NotApplicable,
      Boolean(confirmation.sha256),
      "sha256",
    );
    addField(messages.fieldSourceUrl, confirmation.sourceUrl, true, "sourceUrl");

    confirmRegion.append(topRow, heading, dl);

    if (installing) {
      const progress = document.createElement("div");
      progress.className = ACP_NOTICE_CLASSES.info;
      progress.setAttribute("role", "status");
      progress.dataset.acpInstallProgress = "true";
      progress.append(
        createRendererSettingsSpinner(14, document),
        formatAcpMessage(messages.installingStatus, { name: agent.name }),
      );
      confirmRegion.append(progress);
    }

    if (installError) {
      const errBox = document.createElement("div");
      errBox.className = ACP_NOTICE_CLASSES.error;
      errBox.setAttribute("role", "alert");
      errBox.append(createRendererSettingsIcon("alert", 14));
      const errText = document.createElement("span");
      errText.textContent = installError;
      errBox.append(errText);
      confirmRegion.append(errBox);
    }

    if (!writable) {
      const readOnly = document.createElement("div");
      readOnly.className = ACP_NOTICE_CLASSES.warning;
      readOnly.setAttribute("role", "status");
      readOnly.append(createRendererSettingsIcon("info", 14));
      const readOnlyCopy = document.createElement("span");
      readOnlyCopy.textContent = messages.readOnlyNotice;
      readOnly.append(readOnlyCopy);
      confirmRegion.append(readOnly);
    }

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center justify-end gap-2 pt-1";
    const cancelBtn = createAcpButton(document, messages.cancel, ACP_BTN_SECONDARY);
    cancelBtn.disabled = installing;
    cancelBtn.addEventListener("click", () => {
      if (installing) return;
      pendingInstall = null;
      installError = null;
      renderListRegion();
    });

    const confirmBtn = createAcpButton(
      document,
      isUpdate ? messages.confirmUpdateAction : messages.confirmInstallAction,
      ACP_BTN_PRIMARY,
      "shield-check",
    );
    confirmBtn.dataset.acpConfirmInstall = "true";
    confirmBtn.disabled = installing || !writable;
    if (!writable) confirmBtn.title = messages.readOnlyNotice;
    confirmBtn.addEventListener("click", () => {
      void runInstall();
    });
    actions.append(cancelBtn, confirmBtn);
    confirmRegion.append(actions);
  };

  const openConfirmView = (
    agent: AcpRegistryAgentSummary,
    confirmation: AcpRegistryInstallConfirmation,
    isUpdate: boolean,
  ): void => {
    confirmUninstallId = null;
    installError = null;
    targetInstallState = null;
    pendingInstall = { agent, confirmation, isUpdate };
    options.onNotice(null);
    renderListRegion();
    renderConfirmView();
  };

  const resolveTargetInstall = (agentId: string): void => {
    const agent = catalog?.agents.find((entry) => entry.id === agentId);
    if (!agent) {
      targetInstallState = {
        kind: "error",
        agentId,
        message: formatAcpMessage(messages.targetAgentNotFound, { id: agentId }),
        retryable: false,
      };
      renderListRegion();
      renderTargetInstallState();
      return;
    }

    if (agent.installedVersion) {
      if (agent.updateAvailable && canAutoInstall(agent) && agent.resolution.confirmation) {
        openConfirmView(agent, agent.resolution.confirmation, true);
        return;
      }
      targetInstallState = null;
      options.onNotice({
        tone: "info",
        text: formatAcpMessage(messages.targetAgentAlreadyInstalled, {
          name: agent.name,
          version: agent.installedVersion,
        }),
      });
      renderListRegion();
      return;
    }

    if (canAutoInstall(agent) && agent.resolution.confirmation) {
      openConfirmView(agent, agent.resolution.confirmation, false);
      return;
    }

    targetInstallState = { kind: "blocked", agent };
    renderListRegion();
    renderTargetInstallState();
  };

  const openInstallForAgent = async (agentId: string): Promise<void> => {
    if (disposed) return;
    confirmUninstallId = null;
    installError = null;
    pendingInstall = null;
    options.onNotice(null);

    if (catalog) {
      resolveTargetInstall(agentId);
      return;
    }

    targetInstallState = { kind: "loading", agentId };
    renderListRegion();
    renderTargetInstallState();
    await load(false);
    if (
      disposed ||
      targetInstallState?.kind !== "loading" ||
      targetInstallState.agentId !== agentId
    ) {
      return;
    }
    if (catalog) {
      resolveTargetInstall(agentId);
      return;
    }
    targetInstallState = {
      kind: "error",
      agentId,
      message: loadError ?? messages.loadRegistryFailed,
      retryable: true,
    };
    renderListRegion();
    renderTargetInstallState();
  };

  const applyTrackerState = (state: AcpActiveInstallSnapshot | null): void => {
    if (disposed || !state) return;
    if (state.status === "running") {
      installing = true;
      installError = null;
      targetInstallState = null;
      pendingInstall = {
        agent: state.agent,
        confirmation: state.confirmation,
        isUpdate: state.isUpdate,
      };
      updateRefreshButton();
      renderListRegion();
      renderConfirmView();
      return;
    }
    if (state.status === "failed") {
      installing = false;
      installError = state.error || messages.installFailedFallback;
      targetInstallState = null;
      pendingInstall = {
        agent: state.agent,
        confirmation: state.confirmation,
        isUpdate: state.isUpdate,
      };
      updateRefreshButton();
      renderListRegion();
      renderConfirmView();
      return;
    }
    installing = false;
    pendingInstall = null;
    installError = null;
    options.installTracker?.clearTerminal();
    options.onNotice({
      tone: state.restartRequired ? "warning" : "success",
      text: formatAcpMessage(
        state.restartRequired ? messages.installSucceededRestart : messages.installSucceeded,
        { name: state.agent.name },
      ),
    });
    updateRefreshButton();
    renderListRegion();
    void load(false);
  };

  const runInstall = async (): Promise<void> => {
    if (!pendingInstall || installing) return;
    const { agent, confirmation, isUpdate } = pendingInstall;
    if (options.installTracker) {
      await options.installTracker.start(agent, confirmation, isUpdate);
      return;
    }
    installing = true;
    installError = null;
    renderConfirmView();

    installController?.abort();
    const controller = new AbortController();
    installController = controller;

    try {
      let task = await client.startInstall({ agentId: agent.id, confirmation }, controller.signal);
      while (task.status === "running") {
        await abortableDelay(pollIntervalMs, controller.signal);
        task = await client.getInstallStatus({ taskId: task.taskId }, controller.signal);
      }
      if (disposed || controller.signal.aborted) return;

      if (task.status === "failed") {
        installing = false;
        installError = task.error.message || messages.installFailedFallback;
        renderConfirmView();
        return;
      }

      installing = false;
      pendingInstall = null;
      installError = null;
      const restartRequired = task.result.restartRequired;
      options.onNotice({
        tone: restartRequired ? "warning" : "success",
        text: formatAcpMessage(
          restartRequired ? messages.installSucceededRestart : messages.installSucceeded,
          { name: agent.name },
        ),
      });
      renderListRegion();
      await load(false);
      options.onMutated();
    } catch (error) {
      if (disposed || isAbortError(error)) return;
      installing = false;
      installError = extractErrorMessage(error, messages.installFailedFallback);
      renderConfirmView();
    }
  };

  const load = async (refresh = false): Promise<void> => {
    if (disposed) return;
    loadController?.abort();
    const controller = new AbortController();
    loadController = controller;
    loading = true;
    loadError = null;
    updateRefreshButton();
    renderListRegion();

    try {
      const result = await client.listRegistry(refresh ? { refresh: true } : {}, controller.signal);
      if (disposed || controller.signal.aborted) return;
      catalog = result;
      loading = false;
      options.onCatalogLoaded(result);
      updateRefreshButton();
      updateFilterBar();
      renderListRegion();
    } catch (error) {
      if (disposed || isAbortError(error)) return;
      loading = false;
      loadError = extractErrorMessage(error, messages.loadRegistryFailed);
      if (catalog) {
        options.onNotice({ tone: "error", text: loadError });
      }
      updateRefreshButton();
      renderListRegion();
    }
  };

  updateRefreshButton();
  updateFilterBar();
  renderListRegion();
  if (options.installTracker) {
    unsubscribeTracker = options.installTracker.subscribe(applyTrackerState);
    const existing = options.installTracker.getState();
    if (existing) applyTrackerState(existing);
  }

  return {
    element: root,
    load,
    openInstallForAgent,
    hasSubView,
    closeSubView() {
      if (!hasSubView()) return false;
      if (installing) {
        // Keep the active install view open on Esc so task tracking is never lost.
        return true;
      }
      options.installTracker?.clearTerminal();
      pendingInstall = null;
      targetInstallState = null;
      installError = null;
      renderListRegion();
      if (!catalog && !loading) void load(false);
      return true;
    },
    isBusy: () => installing || uninstallingId !== null,
    dispose() {
      disposed = true;
      abortAll();
    },
  };
}

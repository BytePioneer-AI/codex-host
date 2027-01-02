import type {
  AcpRegistryAgentSummary,
  AcpRegistryInstallConfirmation,
  AcpRegistryListResult,
  CustomAcpAgentsListResult,
} from "@codexhost/shared-contracts";
import type { RendererAcpAgentsClient } from "../acp-registry-client.js";
import { acpAgentsMessagesFor, formatAcpMessage } from "./acp-agents-messages.js";
import { createAcpCustomTab, type AcpCustomTabController } from "./acp-agents-custom-tab.js";
import { createAcpFeaturedPanel } from "./acp-agents-featured.js";
import {
  createAcpRegistryTab,
  type AcpActiveInstallSnapshot,
  type AcpCustomDraftSeed,
  type AcpInstallTracker,
  type AcpRegistryTabController,
} from "./acp-agents-registry-tab.js";
import {
  ACP_BTN_ICON,
  ACP_BTN_TINTED,
  ACP_NOTICE_CLASSES,
  abortableDelay,
  createAcpButton,
  extractErrorMessage,
  isAbortError,
  isImeComposing,
  type AcpNoticePayload,
} from "./acp-agents-shared.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { preferenceId } from "./preference-ui.js";

export type AcpAgentsDialogTab = "registry" | "custom";

export interface AcpAgentsSectionOptions {
  readonly document: Document;
  readonly container: HTMLElement;
  readonly messages: RendererSettingsMessages;
  readonly signal: AbortSignal;
  readonly getClient: (hostId: string) => RendererAcpAgentsClient | null;
  readonly onMutated: (hostId: string) => void;
  readonly pollIntervalMs?: number;
}

export interface AcpAgentsSectionController {
  readonly headerButton: HTMLButtonElement;
  readonly summaryElement: HTMLElement;
  setHost(hostId: string | null): void;
  setLoadedHarnessIds(harnessIds: Iterable<string>): void;
  open(initialTab?: AcpAgentsDialogTab, opener?: HTMLElement): void;
  openRegistryInstall(agentId: string, opener?: HTMLElement): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

const DIALOG_CLASS =
  "m-auto w-[min(760px,calc(100vw-24px))] max-h-[84vh] max-sm:mb-0 max-sm:mt-auto max-sm:w-full max-sm:max-w-none max-sm:max-h-[90vh] max-sm:rounded-b-none max-sm:rounded-t-2xl overflow-hidden rounded-2xl border border-settings-border bg-settings-panel p-0 text-settings-text shadow-[0_20px_50px_rgb(0_0_0/0.35)] backdrop:bg-black/50";

const TAB_BTN_IDLE =
  "inline-flex min-h-7 pointer-coarse:min-h-10 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-3 text-xs leading-4 font-medium text-settings-muted transition-colors hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const TAB_BTN_ACTIVE =
  "inline-flex min-h-7 pointer-coarse:min-h-10 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-settings-panel px-3 text-xs leading-4 font-medium text-settings-text shadow-settings-control focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([hidden]):not([tabindex="-1"])',
  'a[href]:not([hidden]):not([tabindex="-1"])',
  'input:not([disabled]):not([hidden]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([hidden]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"]):not([disabled]):not([hidden])',
].join(", ");

function openDialogModal(dialog: HTMLDialogElement): void {
  dialog.tabIndex = -1;
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
}

function closeDialogModal(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === "function") {
    if (dialog.open) dialog.close();
    else dialog.dispatchEvent(new Event("close"));
  } else {
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new Event("close"));
  }
}

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (el) => !el.closest("[hidden]"),
  );
}

export function createAcpAgentsSection(
  options: AcpAgentsSectionOptions,
): AcpAgentsSectionController {
  const { document, container, signal, getClient, onMutated } = options;
  const pollIntervalMs = options.pollIntervalMs ?? 600;
  const msg = acpAgentsMessagesFor(options.messages.locale);

  let currentHostId: string | null = null;
  let disposed = false;
  let summaryController: AbortController | null = null;
  let loadedHarnessIds = new Set<string>();
  let configuredCustomHarnessIds = new Set<string>();
  let installedRegistryAgentIds = new Set<string>();
  let summaryState:
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "error" }
    | { kind: "ready"; configured: number; installed: number } = { kind: "idle" };

  let activeDialog: {
    readonly dialog: HTMLDialogElement;
    readonly hostId: string;
    readonly close: () => void;
  } | null = null;

  interface HostInstallTrackerEntry {
    state: AcpActiveInstallSnapshot | null;
    controller: AbortController | null;
    readonly listeners: Set<(state: AcpActiveInstallSnapshot | null) => void>;
  }
  const installTrackers = new Map<string, HostInstallTrackerEntry>();

  const getInstallTracker = (
    hostId: string,
    client: RendererAcpAgentsClient,
  ): AcpInstallTracker => {
    let entry = installTrackers.get(hostId);
    if (!entry) {
      entry = { state: null, controller: null, listeners: new Set() };
      installTrackers.set(hostId, entry);
    }
    const emit = (next: AcpActiveInstallSnapshot | null): void => {
      entry!.state = next;
      for (const listener of [...entry!.listeners]) {
        listener(next);
      }
    };
    return {
      getState: () => entry!.state,
      clearTerminal() {
        if (entry!.state && entry!.state.status !== "running") {
          entry!.state = null;
        }
      },
      subscribe(listener) {
        entry!.listeners.add(listener);
        return () => {
          entry!.listeners.delete(listener);
        };
      },
      async start(
        agent: AcpRegistryAgentSummary,
        confirmation: AcpRegistryInstallConfirmation,
        isUpdate: boolean,
      ) {
        if (entry!.state?.status === "running") return;
        entry!.controller?.abort();
        const controller = new AbortController();
        entry!.controller = controller;
        emit({ agent, confirmation, isUpdate, status: "running" });
        try {
          let task = await client.startInstall(
            { agentId: agent.id, confirmation },
            controller.signal,
          );
          while (task.status === "running") {
            await abortableDelay(pollIntervalMs, controller.signal);
            task = await client.getInstallStatus({ taskId: task.taskId }, controller.signal);
          }
          if (disposed || controller.signal.aborted) return;
          if (task.status === "failed") {
            emit({
              agent,
              confirmation,
              isUpdate,
              status: "failed",
              error: task.error.message || msg.installFailedFallback,
            });
            return;
          }
          emit({
            agent,
            confirmation,
            isUpdate,
            status: "succeeded",
            restartRequired: task.result.restartRequired,
          });
          if (!disposed && currentHostId === hostId) {
            onMutated(hostId);
            const activeClient = getClient(hostId);
            if (activeClient) refreshSummary(hostId, activeClient);
          }
        } catch (error) {
          if (disposed || isAbortError(error)) return;
          emit({
            agent,
            confirmation,
            isUpdate,
            status: "failed",
            error: extractErrorMessage(error, msg.installFailedFallback),
          });
        } finally {
          if (entry!.controller === controller) {
            entry!.controller = null;
          }
        }
      },
    };
  };

  // Header button (mounted alongside Connections Refresh button)
  const headerButton = createAcpButton(document, msg.addAcpButton, ACP_BTN_TINTED, "add");
  headerButton.dataset.connectionAction = "acp-agents";
  headerButton.hidden = true;
  headerButton.addEventListener("click", () => {
    open("registry", headerButton);
  });

  const featuredPanel = createAcpFeaturedPanel({
    document,
    messages: msg,
    onInstallFeatured: (agentId, opener) => {
      openRegistryInstall(agentId, opener);
    },
    onOpenRegistry: (opener) => {
      open("registry", opener);
    },
    onOpenCustom: (opener) => {
      open("custom", opener);
    },
  });
  const summaryElement = featuredPanel.element;

  const syncFeaturedExclusions = (): void => {
    const excludedHarnessIds = new Set<string>(loadedHarnessIds);
    for (const id of configuredCustomHarnessIds) excludedHarnessIds.add(id);
    featuredPanel.setExcludedAgents(excludedHarnessIds, installedRegistryAgentIds);
  };

  const renderSummaryMeta = (): void => {
    switch (summaryState.kind) {
      case "idle":
        featuredPanel.setSummaryText(msg.summaryDescription);
        break;
      case "loading":
        featuredPanel.setSummaryText(msg.summaryLoading);
        break;
      case "error":
        featuredPanel.setSummaryText(msg.summaryLoadError);
        break;
      case "ready":
        featuredPanel.setSummaryText(
          summaryState.configured === 0 && summaryState.installed === 0
            ? msg.summaryEmpty
            : formatAcpMessage(msg.summaryCounts, {
                configured: summaryState.configured,
                installed: summaryState.installed,
              }),
        );
        break;
    }
  };

  const updateSummaryFromCatalog = (catalog: AcpRegistryListResult): void => {
    const installedAgents = catalog.agents.filter((agent) => Boolean(agent.installedVersion));
    installedRegistryAgentIds = new Set(installedAgents.map((agent) => agent.id));
    featuredPanel.setRegistryTotalCount(catalog.agents.length);
    syncFeaturedExclusions();
    const installed = installedAgents.length;
    const configured =
      summaryState.kind === "ready" ? Math.max(summaryState.configured, installed) : installed;
    summaryState = { kind: "ready", configured, installed };
    renderSummaryMeta();
  };

  const updateSummaryFromCustomList = (result: CustomAcpAgentsListResult): void => {
    configuredCustomHarnessIds = new Set(result.agents.map((agent) => agent.id));
    syncFeaturedExclusions();
    const installed = summaryState.kind === "ready" ? summaryState.installed : 0;
    summaryState = { kind: "ready", configured: result.agents.length, installed };
    renderSummaryMeta();
  };

  const refreshSummary = (hostId: string, client: RendererAcpAgentsClient): void => {
    summaryController?.abort();
    const controller = new AbortController();
    summaryController = controller;
    summaryState = { kind: "loading" };
    renderSummaryMeta();

    void Promise.all([
      client.listCustomAgents(controller.signal).catch((error: unknown) => {
        if (isAbortError(error)) throw error;
        return null;
      }),
      client.listRegistry({}, controller.signal).catch((error: unknown) => {
        if (isAbortError(error)) throw error;
        return null;
      }),
    ])
      .then(([customList, registryList]) => {
        if (disposed || controller.signal.aborted || currentHostId !== hostId) return;
        if (!customList && !registryList) {
          summaryState = { kind: "error" };
          renderSummaryMeta();
          return;
        }
        if (customList) {
          configuredCustomHarnessIds = new Set(customList.agents.map((agent) => agent.id));
        }
        if (registryList) {
          installedRegistryAgentIds = new Set(
            registryList.agents
              .filter((agent) => Boolean(agent.installedVersion))
              .map((agent) => agent.id),
          );
          featuredPanel.setRegistryTotalCount(registryList.agents.length);
        }
        syncFeaturedExclusions();
        const installed =
          registryList?.agents.filter((agent) => Boolean(agent.installedVersion)).length ?? 0;
        const configured = customList?.agents.length ?? installed;
        summaryState = { kind: "ready", configured, installed };
        renderSummaryMeta();
      })
      .catch((error: unknown) => {
        if (disposed || isAbortError(error)) return;
        summaryState = { kind: "error" };
        renderSummaryMeta();
      });
  };

  const close = (): void => {
    activeDialog?.close();
  };

  const openDialog = (
    initialTab: AcpAgentsDialogTab = "registry",
    opener?: HTMLElement,
    targetInstallAgentId?: string,
  ): void => {
    if (disposed || signal.aborted || !currentHostId) return;
    const hostId = currentHostId;
    const client = getClient(hostId);
    if (!client) return;

    if (activeDialog) {
      activeDialog.close();
    }

    const rootNode = container.getRootNode?.() as Document | ShadowRoot | undefined;
    const restoreTarget =
      opener ?? (rootNode?.activeElement instanceof HTMLElement ? rootNode.activeElement : null);

    const dialog = document.createElement("dialog");
    dialog.className = DIALOG_CLASS;
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.dataset.acpAgentsDialog = "true";

    const titleId = preferenceId("acp-dialog-title");
    dialog.setAttribute("aria-labelledby", titleId);

    const shell = document.createElement("div");
    shell.className = "flex max-h-[84vh] max-sm:max-h-[90vh] min-w-0 flex-col";

    const header = document.createElement("header");
    header.className =
      "flex flex-wrap items-center justify-between gap-2 border-b border-settings-divider bg-settings-subpanel-fill px-4 py-3";

    const headerLeft = document.createElement("div");
    headerLeft.className = "flex min-w-0 flex-wrap items-center gap-3";
    const heading = document.createElement("h2");
    heading.id = titleId;
    heading.className = "m-0 text-[15px] leading-6 font-medium text-settings-text";
    heading.textContent = msg.dialogTitle;

    const tabList = document.createElement("div");
    tabList.className = "inline-flex items-center gap-1 rounded-lg bg-settings-surface p-1";
    tabList.setAttribute("role", "tablist");
    tabList.setAttribute("aria-label", msg.dialogTitle);

    const registryTabBtn = document.createElement("button");
    registryTabBtn.type = "button";
    registryTabBtn.setAttribute("role", "tab");
    registryTabBtn.dataset.acpTab = "registry";
    registryTabBtn.textContent = msg.tabRegistry;

    const customTabBtn = document.createElement("button");
    customTabBtn.type = "button";
    customTabBtn.setAttribute("role", "tab");
    customTabBtn.dataset.acpTab = "custom";
    customTabBtn.textContent = msg.tabCustom;

    tabList.append(registryTabBtn, customTabBtn);
    headerLeft.append(heading, tabList);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = ACP_BTN_ICON;
    closeBtn.setAttribute("aria-label", msg.closeDialog);
    closeBtn.dataset.acpDialogClose = "true";
    closeBtn.append(createRendererSettingsIcon("close", 16));

    header.append(headerLeft, closeBtn);

    const noticeBar = document.createElement("div");
    noticeBar.className = "px-4 pt-3";
    noticeBar.hidden = true;

    const body = document.createElement("div");
    body.className = "min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3.5";

    const setNotice = (notice: AcpNoticePayload | null): void => {
      noticeBar.replaceChildren();
      if (!notice) {
        noticeBar.hidden = true;
        return;
      }
      noticeBar.hidden = false;
      const box = document.createElement("div");
      box.className = `${ACP_NOTICE_CLASSES[notice.tone]} items-center justify-between`;
      box.setAttribute("role", notice.tone === "error" ? "alert" : "status");
      box.dataset.acpDialogNotice = notice.tone;
      const content = document.createElement("div");
      content.className = "flex min-w-0 items-start gap-2";
      const iconName =
        notice.tone === "error" ? "alert" : notice.tone === "success" ? "check" : "info";
      content.append(createRendererSettingsIcon(iconName, 14));
      const text = document.createElement("span");
      text.className = "min-w-0 break-words";
      text.textContent = notice.text;
      content.append(text);
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.className =
        "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-current opacity-70 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-settings-focus";
      dismiss.setAttribute("aria-label", msg.closeDialog);
      dismiss.append(createRendererSettingsIcon("close", 12));
      dismiss.addEventListener("click", () => setNotice(null));
      box.append(content, dismiss);
      noticeBar.append(box);
    };

    let activeTab: AcpAgentsDialogTab = initialTab;
    let registryLoaded = false;
    let customLoaded = false;

    const handleMutated = (): void => {
      if (disposed || currentHostId !== hostId) return;
      onMutated(hostId);
      const activeClient = getClient(hostId);
      if (activeClient) refreshSummary(hostId, activeClient);
    };

    const registryTab: AcpRegistryTabController = createAcpRegistryTab({
      document,
      messages: msg,
      client,
      pollIntervalMs,
      installTracker: getInstallTracker(hostId, client),
      onNotice: setNotice,
      onCatalogLoaded: updateSummaryFromCatalog,
      onMutated: () => {
        if (customLoaded) void customTab.load();
        handleMutated();
      },
      onOpenCustomDraft: (seed: AcpCustomDraftSeed) => {
        selectTab("custom", seed);
      },
    });

    const customTab: AcpCustomTabController = createAcpCustomTab({
      document,
      messages: msg,
      client,
      onNotice: setNotice,
      onListLoaded: updateSummaryFromCustomList,
      onMutated: () => {
        if (registryLoaded) void registryTab.load(false);
        handleMutated();
      },
    });

    body.append(registryTab.element, customTab.element);
    shell.append(header, noticeBar, body);
    dialog.append(shell);

    const selectTab = (next: AcpAgentsDialogTab, draftSeed?: AcpCustomDraftSeed): void => {
      activeTab = next;
      const isRegistry = next === "registry";
      registryTabBtn.className = isRegistry ? TAB_BTN_ACTIVE : TAB_BTN_IDLE;
      registryTabBtn.setAttribute("aria-selected", String(isRegistry));
      registryTabBtn.tabIndex = isRegistry ? 0 : -1;

      customTabBtn.className = !isRegistry ? TAB_BTN_ACTIVE : TAB_BTN_IDLE;
      customTabBtn.setAttribute("aria-selected", String(!isRegistry));
      customTabBtn.tabIndex = !isRegistry ? 0 : -1;

      registryTab.element.hidden = !isRegistry;
      customTab.element.hidden = isRegistry;

      if (isRegistry) {
        if (!registryLoaded) {
          registryLoaded = true;
          void registryTab.load(false);
        }
      } else {
        if (!customLoaded) {
          customLoaded = true;
          void customTab.load();
        }
        if (draftSeed) {
          customTab.openAddForm(draftSeed);
        }
      }
    };

    registryTabBtn.addEventListener("click", () => selectTab("registry"));
    customTabBtn.addEventListener("click", () => selectTab("custom"));

    tabList.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const next: AcpAgentsDialogTab = activeTab === "registry" ? "custom" : "registry";
      selectTab(next);
      (next === "registry" ? registryTabBtn : customTabBtn).focus();
    });

    let closed = false;
    const finalizeClose = (): void => {
      if (closed) return;
      closed = true;
      registryTab.dispose();
      customTab.dispose();
      signal.removeEventListener("abort", requestClose);
      dialog.remove();
      if (activeDialog?.dialog === dialog) {
        activeDialog = null;
      }
      if (restoreTarget && restoreTarget.isConnected) {
        restoreTarget.focus?.({ preventScroll: true });
      }
    };

    const requestClose = (): void => {
      if (closed) return;
      closeDialogModal(dialog);
      finalizeClose();
    };

    const handleEscape = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation?.();
      if (activeTab === "registry" && registryTab.hasSubView()) {
        registryTab.closeSubView();
        return;
      }
      if (activeTab === "custom" && customTab.hasSubView()) {
        customTab.closeSubView();
        return;
      }
      requestClose();
    };

    closeBtn.addEventListener("click", requestClose);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) {
        requestClose();
      }
    });
    dialog.addEventListener("cancel", handleEscape);
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (isImeComposing(event)) return;
        handleEscape(event);
        return;
      }
      if (event.key === "Tab") {
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = (dialog.getRootNode?.() as Document | ShadowRoot | undefined)?.activeElement;
        if (event.shiftKey && (active === first || active === dialog)) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    });
    dialog.addEventListener("close", finalizeClose, { once: true });
    signal.addEventListener("abort", requestClose, { once: true });

    activeDialog = { dialog, hostId, close: requestClose };
    container.append(dialog);
    if (targetInstallAgentId) {
      registryLoaded = true;
      selectTab("registry");
      void registryTab.openInstallForAgent(targetInstallAgentId);
    } else {
      selectTab(initialTab);
    }
    openDialogModal(dialog);

    const initialFocus =
      (targetInstallAgentId
        ? dialog.querySelector<HTMLElement>('[data-acp-install-back="true"]')
        : initialTab === "registry"
          ? dialog.querySelector<HTMLElement>('[data-acp-registry-search="true"]')
          : dialog.querySelector<HTMLElement>('[data-acp-add-custom="true"]')) ?? closeBtn;
    initialFocus.focus({ preventScroll: true });
  };

  const open = (initialTab: AcpAgentsDialogTab = "registry", opener?: HTMLElement): void => {
    openDialog(initialTab, opener);
  };

  const openRegistryInstall = (agentId: string, opener?: HTMLElement): void => {
    openDialog("registry", opener, agentId);
  };

  const setLoadedHarnessIds = (harnessIds: Iterable<string>): void => {
    if (disposed) return;
    loadedHarnessIds = new Set(harnessIds);
    syncFeaturedExclusions();
  };

  const setHost = (hostId: string | null): void => {
    if (disposed) return;
    if (currentHostId === hostId) return;
    currentHostId = hostId;

    if (activeDialog && activeDialog.hostId !== hostId) {
      activeDialog.close();
    }
    summaryController?.abort();
    summaryController = null;
    loadedHarnessIds = new Set();
    configuredCustomHarnessIds = new Set();
    installedRegistryAgentIds = new Set();
    featuredPanel.setRegistryTotalCount(null);
    syncFeaturedExclusions();

    const client = hostId ? getClient(hostId) : null;
    const available = Boolean(hostId && client);
    headerButton.hidden = !available;
    featuredPanel.setVisible(available);

    if (hostId && client) {
      refreshSummary(hostId, client);
    } else {
      summaryState = { kind: "idle" };
      renderSummaryMeta();
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    summaryController?.abort();
    summaryController = null;
    for (const entry of installTrackers.values()) {
      entry.controller?.abort();
      entry.controller = null;
      entry.listeners.clear();
    }
    installTrackers.clear();
    close();
  };

  signal.addEventListener("abort", dispose, { once: true });

  return {
    headerButton,
    summaryElement,
    setHost,
    setLoadedHarnessIds,
    open,
    openRegistryInstall,
    close,
    isOpen: () => activeDialog !== null,
    dispose,
  };
}

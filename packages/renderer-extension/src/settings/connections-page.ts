import {
  harnessIdSchema,
  type CodexInstallationState,
  type CodexStatusResult,
  type CodexhostError,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessEnablementGetResult,
  type HarnessEnablementSetResult,
  type HarnessInstallationState,
  type HarnessLaunchSettings,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import {
  getAgentGroupPreferenceStore,
  type AgentGroupEntry,
  type AgentGroupPreferenceStore,
  type AgentGroupSection,
} from "../agent-group-preference.js";
import type {
  ExternalRendererAgent,
  RendererAgent,
  RendererAgentAvailability,
} from "../agent-selection-state.js";
import { rendererAgentLabel } from "../renderer-agent-icon.js";
import type { RemoteConnectionsControl } from "../remote-connections-control.js";
import type { RendererAdapterStatus } from "../versioned-renderer-adapter.js";
import { createConnectionEnablementSwitch } from "./connection-enablement.js";
import {
  CODEXHOST_GITHUB_ISSUES_NEW_URL,
  captureListScrollPosition,
  copyDiagnosticsToClipboard,
  inspectorRenderSignature,
  renderConnectionInspector,
  shouldMountHarnessAuthPanel,
  updateInspectorVersionBadge,
} from "./connection-inspector.js";
import {
  createConnectionRowView,
  reconcileElementChildren,
  type ConnectionListItem,
  type ConnectionRowGroupController,
  type ConnectionRowView,
} from "./connection-row.js";
import { createCodexEngineVersions, type CodexEngineVersionPanel } from "./codex-engine-panel.js";
import { createConnectionUpdates } from "./connection-updates.js";
import { createConnectionVersions } from "./connection-versions.js";
import type { CliInstallationCache } from "./cli-installation-cache.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { harnessInstallStore } from "./harness-install-store.js";
import { harnessHasInstallCommands } from "./harness-installation-guides.js";
import type { HarnessLaunchControls, LaunchPathDraft } from "./harness-launch-controls.js";
import { mountHarnessAuthPanel, type HarnessAuthPanelHandle } from "./harness-auth.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export { CODEXHOST_GITHUB_ISSUES_NEW_URL };

export interface RendererConnectionAgentSnapshot {
  readonly agent: ExternalRendererAgent;
  readonly plugin?: HarnessPluginDescriptor;
  readonly availability: RendererAgentAvailability;
  readonly error: CodexhostError | null;
  readonly webUiAvailable?: true;
}

export interface RendererConnectionCodexSnapshot {
  readonly availability: RendererAgentAvailability;
  readonly status: CodexStatusResult | null;
  readonly error: CodexhostError | null;
  readonly legacyFallback?: boolean;
}

export interface RendererConnectionHostSnapshot {
  readonly hostId: string;
  readonly active: boolean;
  readonly codex?: RendererConnectionCodexSnapshot;
  readonly agents: readonly RendererConnectionAgentSnapshot[];
  readonly directoryError?: string;
  readonly directoryUnsupported?: boolean;
  readonly enablement?: HarnessEnablementGetResult;
}

export interface RendererConnectionSnapshot {
  readonly adapter: RendererAdapterStatus;
  readonly hosts: readonly RendererConnectionHostSnapshot[];
}

export interface RendererConnectionDiagnostics {
  snapshot(): RendererConnectionSnapshot;
  /** With a Host, wait for existing diagnostics and start a fresh post-mutation inspection. */
  refresh(hostId?: string, credentialAccess?: "retry"): Promise<void>;
  setHarnessEnabled?(
    hostId: string,
    agent: ExternalRendererAgent,
    enabled: boolean,
  ): Promise<HarnessEnablementSetResult | undefined>;
  openWebUi?(hostId: string, agent: ExternalRendererAgent): Promise<void>;
  installation?(
    hostId: string,
    agent: ExternalRendererAgent,
    action: "check" | "update" | "install",
    confirmedVersion?: string,
  ): Promise<HarnessInstallationState>;
  refreshCodex?(hostId: string): Promise<void>;
  codexInstallation?(
    hostId: string,
    action: "check" | "install" | "update",
    confirmedVersion?: string,
  ): Promise<CodexInstallationState>;
  readonly installationCache?: CliInstallationCache | undefined;
  harnessAuth?(hostId: string, params: HarnessAuthParams): Promise<HarnessAuthStatus>;
  getLaunchSettings?(hostId: string, agent: ExternalRendererAgent): Promise<HarnessLaunchSettings>;
  setLaunchSettings?(
    hostId: string,
    agent: ExternalRendererAgent,
    path: string | null,
  ): Promise<HarnessLaunchSettings>;
  subscribe(listener: () => void): () => void;
}

export function connectionHostName(hostId: string, messages: RendererSettingsMessages): string {
  if (hostId === "local") return messages.connectionLocalHost;
  const separator = hostId.lastIndexOf(":");
  const encodedName = separator >= 0 ? hostId.slice(separator + 1) : hostId;
  try {
    return decodeURIComponent(encodedName);
  } catch {
    return encodedName;
  }
}

function createHostScrollButton(
  document: Document,
  direction: "left" | "right",
  messages: RendererSettingsMessages,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-connection-host-scroll";
  button.dataset.connectionHostScroll = direction;
  const label =
    direction === "left" ? messages.connectionHostsScrollLeft : messages.connectionHostsScrollRight;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.append(
    createRendererSettingsIcon(direction === "left" ? "chevron-left" : "chevron-right", 16),
  );
  return button;
}

function configureHostScroller(
  document: Document,
  strip: HTMLElement,
  tabs: HTMLElement,
  left: HTMLButtonElement,
  right: HTMLButtonElement,
): { update(): void; dispose(): void } {
  const maxScrollLeft = (): number =>
    Math.max(0, (tabs.scrollWidth || 0) - (tabs.clientWidth || 0));
  const updateButtons = (): void => {
    const maximum = maxScrollLeft();
    strip.dataset.connectionHostOverflow = String(maximum > 1);
    left.disabled = tabs.scrollLeft <= 1;
    right.disabled = maximum <= 1 || tabs.scrollLeft >= maximum - 1;
  };
  const scroll = (direction: -1 | 1): void => {
    const distance = Math.max(180, Math.round((tabs.clientWidth || 250) * 0.72));
    if (typeof tabs.scrollBy === "function") {
      tabs.scrollBy({ left: direction * distance, behavior: "smooth" });
    } else {
      tabs.scrollLeft += direction * distance;
      updateButtons();
    }
  };
  const onLeft = (): void => scroll(-1);
  const onRight = (): void => scroll(1);
  const onWheel = (event: WheelEvent): void => {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    const maximum = maxScrollLeft();
    const canScroll = delta < 0 ? tabs.scrollLeft > 1 : tabs.scrollLeft < maximum - 1;
    if (!delta || maximum <= 1 || !canScroll) return;
    event.preventDefault();
    tabs.scrollLeft += delta;
  };
  left.addEventListener("click", onLeft);
  right.addEventListener("click", onRight);
  tabs.addEventListener("scroll", updateButtons, { passive: true });
  tabs.addEventListener("wheel", onWheel, { passive: false });
  const ownerWindow = document.defaultView;
  ownerWindow?.addEventListener("resize", updateButtons);
  const refreshLayout = (): void => {
    ownerWindow?.setTimeout(updateButtons, 0);
    updateButtons();
  };
  refreshLayout();
  return {
    update: refreshLayout,
    dispose() {
      left.removeEventListener("click", onLeft);
      right.removeEventListener("click", onRight);
      tabs.removeEventListener("scroll", updateButtons);
      tabs.removeEventListener("wheel", onWheel);
      ownerWindow?.removeEventListener("resize", updateButtons);
    },
  };
}

function connectionItems(
  snapshot: RendererConnectionSnapshot,
  host: RendererConnectionHostSnapshot,
  messages: RendererSettingsMessages,
  diagnostics: RendererConnectionDiagnostics | null,
): ConnectionListItem[] {
  const inventory = new Map(
    host.enablement?.harnesses.map((entry) => [String(entry.plugin.id), entry] as const),
  );
  const agents = new Map(host.agents.map((agent) => [agent.agent, agent]));
  for (const { plugin, enabled } of inventory.values()) {
    if (!agents.has(plugin.id)) {
      agents.set(plugin.id, {
        agent: plugin.id,
        plugin,
        availability: enabled ? "checking" : "unavailable",
        error: null,
      });
    }
  }
  return [
    ...(host.codex
      ? [
          {
            key: "codex",
            name: rendererAgentLabel("codex"),
            availability: host.codex.availability,
            error: host.codex.availability === "notInstalled" ? null : host.codex.error,
            codexSnapshot: host.codex,
          },
        ]
      : []),
    {
      key: "renderer-adapter",
      name: messages.connectionAdapter,
      availability: snapshot.adapter.state,
      error: null,
    },
    ...(host.directoryError
      ? [
          {
            key: "plugin-directory",
            name: "Harness plugins",
            availability: "error" as const,
            error: {
              code: "unavailable" as const,
              message: host.directoryError,
              retryable: !host.directoryUnsupported,
            },
          },
        ]
      : []),
    ...[...agents.values()].map((agent): ConnectionListItem => {
      const entry = inventory.get(agent.agent);
      const setEnabled = diagnostics?.setHarnessEnabled?.bind(diagnostics);
      const disabled = entry?.enabled === false;
      const item: ConnectionListItem = {
        key: agent.agent,
        name: rendererAgentLabel(agent.agent, entry?.plugin ?? agent.plugin),
        availability: disabled ? "disabled" : agent.availability,
        error: disabled || agent.availability === "notInstalled" ? null : agent.error,
        agentSnapshot: disabled ? { ...agent, plugin: entry.plugin } : agent,
        ...(entry?.restartToRelease ? { restartToRelease: true } : {}),
        ...(entry?.error ? { enablementError: entry.error } : {}),
        ...(entry && host.enablement?.writable && setEnabled && agent.agent !== "codex"
          ? {
              enablement: {
                enabled: entry.enabled,
                save: (enabled) => setEnabled(host.hostId, agent.agent, enabled),
              },
            }
          : entry && !host.enablement?.writable
            ? { enablementReadOnly: true }
            : {}),
      };
      if (disabled || host.hostId !== "local" || !agent.webUiAvailable || !diagnostics?.openWebUi) {
        return item;
      }
      return { ...item, openWebUi: () => diagnostics.openWebUi!(host.hostId, agent.agent) };
    }),
  ];
}

// Lets another surface (currently: the Agent picker's error indicator, see
// renderer-agent-picker.ts) ask the Connections page to focus a specific
// Agent's row the next time it mounts, instead of falling back to "the
// first Agent that needs attention". Consumed once, then cleared — if the
// requested Agent isn't present under whichever Host tab is selected by
// default, this silently falls through to the existing fallback below.
let pendingFocusAgent: string | null = null;
const pendingFocusListeners = new Set<() => void>();

export function requestConnectionsPageFocus(agentKey: string): void {
  pendingFocusAgent = agentKey;
  for (const listener of [...pendingFocusListeners]) listener();
}

function createGroupDivider(document: Document): HTMLElement {
  const divider = document.createElement("div");
  divider.className = "settings-connection-group-divider";
  divider.setAttribute("role", "presentation");
  return divider;
}

interface GroupDisclosureToggle {
  readonly element: HTMLButtonElement;
  update(expanded: boolean, labelText: string): void;
}

function createGroupDisclosureToggle(
  document: Document,
  controlsId: string,
  onToggle: () => void,
): GroupDisclosureToggle {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-connection-group-divider settings-connection-group-divider--toggle";
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", controlsId);
  let renderedExpanded: boolean | null = null;
  let chevronIcon: SVGElement = createRendererSettingsIcon("chevron-right", 14);
  const label = document.createElement("span");
  button.append(chevronIcon, label);
  button.addEventListener("click", onToggle);
  return {
    element: button,
    update(expanded, labelText) {
      const nextExpanded = String(expanded);
      if (button.getAttribute("aria-expanded") !== nextExpanded) {
        button.setAttribute("aria-expanded", nextExpanded);
      }
      if (renderedExpanded !== expanded) {
        renderedExpanded = expanded;
        chevronIcon = createRendererSettingsIcon(expanded ? "chevron-down" : "chevron-right", 14);
        button.replaceChildren(chevronIcon, label);
      }
      if (label.textContent !== labelText) {
        label.textContent = labelText;
      }
    },
  };
}

function createGroupMoreHint(document: Document, messages: RendererSettingsMessages): HTMLElement {
  const hint = document.createElement("div");
  hint.className = "settings-connection-group-hint";
  hint.setAttribute("role", "presentation");
  const title = document.createElement("strong");
  title.textContent = messages.connectionGroupMoreHintTitle;
  const body = document.createElement("span");
  body.textContent = messages.connectionGroupMoreHintBody;
  hint.append(title, body);
  return hint;
}

function createGroupResetButton(
  document: Document,
  messages: RendererSettingsMessages,
  onReset: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "settings-connection-group-reset";
  button.append(createRendererSettingsIcon("undo", 14), messages.connectionGroupReset);
  button.addEventListener("click", onReset);
  return button;
}

export function createConnectionsSettingsPage(
  messages: RendererSettingsMessages,
  getDiagnostics: () => RendererConnectionDiagnostics | null,
  groupPreferenceFor: (hostId: string) => AgentGroupPreferenceStore = getAgentGroupPreferenceStore,
  getRemoteConnections: () => RemoteConnectionsControl | null = () => null,
): RendererSettingsPageDefinition {
  return Object.freeze({
    id: "connections",
    label: messages.pageLabels.connections,
    icon: "connections",
    mount(context: RendererSettingsPageMountContext) {
      const document = context.content.ownerDocument;
      const header = document.createElement("div");
      header.className = "settings-connection-page-header";
      const headingCopy = document.createElement("div");
      const heading = document.createElement("div");
      heading.className = "settings-section-label";
      heading.textContent = messages.pageLabels.connections;
      const description = document.createElement("p");
      description.className = "settings-page-description";
      description.textContent = messages.connectionsDescription;
      headingCopy.append(heading, description);
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.className = "settings-command-button settings-command-button--secondary";
      refresh.dataset.connectionAction = "refresh";
      refresh.append(createRendererSettingsIcon("diagnose", 16), messages.connectionRefresh);
      header.append(headingCopy, refresh);
      const content = document.createElement("div");
      content.className = "settings-connections-content";
      const syncMessage = document.createElement("p");
      syncMessage.className = "settings-page-description";
      syncMessage.setAttribute("role", "status");
      context.content.append(header, syncMessage, content);

      let pending = false;
      let selectedHostId: string | null = null;
      let renderedHostId: string | null = null;
      let selectedItemKey: string | null = null;
      // Background availability updates must not discard a path draft, an in-flight save,
      // or an active OAuth / device-code sign-in panel.
      let launchControls: {
        hostId: string;
        itemKey: string;
        controls: HarnessLaunchControls | null;
      } | null = null;
      let authPanel: {
        hostId: string;
        itemKey: string;
        handle: HarnessAuthPanelHandle;
        controller: AbortController;
      } | null = null;
      const disposeAuthPanel = (): void => {
        if (!authPanel) return;
        authPanel.handle.dispose();
        authPanel.controller.abort();
        authPanel = null;
      };
      let renderedInspector: {
        signature: string;
        versionElement: HTMLElement | null;
        versionBadge: HTMLElement;
      } | null = null;
      let inspectorSwitch: ReturnType<typeof createConnectionEnablementSwitch> | null = null;
      let inspectorSwitchKey: string | null = null;
      const hostNames = new Map<string, string>();
      const knownNotInstalled = new Map<string, boolean>();
      let latestSnapshot: RendererConnectionSnapshot | null = null;
      let disposed = false;
      let renderQueued = false;
      let renderFrame: number | null = null;

      // Inspections arrive per Harness. Render their latest state once per
      // frame rather than updating rows on every notification.
      const scheduleRender = (): void => {
        if (disposed || context.signal.aborted || renderQueued) return;
        renderQueued = true;
        const flush = (): void => {
          renderFrame = null;
          renderQueued = false;
          if (!disposed && !context.signal.aborted) {
            render(diagnostics?.snapshot() ?? latestSnapshot);
          }
        };
        if (document.defaultView?.requestAnimationFrame) {
          renderFrame = document.defaultView.requestAnimationFrame(flush);
        } else {
          queueMicrotask(flush);
        }
      };
      const cancelRender = (): void => {
        disposed = true;
        if (renderFrame !== null) document.defaultView?.cancelAnimationFrame(renderFrame);
        renderFrame = null;
      };

      const diagnostics = getDiagnostics();
      const versions = createConnectionVersions(
        context.content,
        messages,
        context.signal,
        diagnostics,
        scheduleRender,
      );
      const codexVersions = createCodexEngineVersions(
        document,
        messages,
        context.signal,
        diagnostics,
        scheduleRender,
        (button, command, label) =>
          copyDiagnosticsToClipboard(document, button, command, messages, label),
      );
      const resetDisabledVersions = (snapshot: RendererConnectionSnapshot): void => {
        for (const host of snapshot.hosts) {
          for (const { plugin, enabled } of host.enablement?.harnesses ?? []) {
            if (!enabled) versions.reset(host.hostId, plugin.id);
          }
        }
      };
      const installs = diagnostics ? harnessInstallStore(diagnostics) : null;
      const updates = createConnectionUpdates(
        document,
        messages,
        context.signal,
        scheduleRender,
        diagnostics,
      );

      const panelId = "codexhost-settings-connection-host-panel";
      const empty = document.createElement("div");
      empty.className = "settings-empty";
      empty.textContent = messages.connectionNoRuntime;

      const layout = document.createElement("div");
      layout.className = "settings-connections-layout";
      layout.dataset.connectionMobileView = "list";
      const list = document.createElement("section");
      list.className = "settings-connection-list";
      const hostStrip = document.createElement("div");
      hostStrip.className = "settings-connection-host-strip";
      const scrollLeft = createHostScrollButton(document, "left", messages);
      const tabs = document.createElement("div");
      tabs.className = "settings-connection-host-tabs";
      tabs.setAttribute("role", "tablist");
      tabs.setAttribute("aria-label", messages.connectionHosts);
      const scrollRight = createHostScrollButton(document, "right", messages);
      hostStrip.append(scrollLeft, tabs, scrollRight);

      const updateControls = updates.createControls("local", []);
      const hostHeader = document.createElement("div");
      hostHeader.className = "settings-connection-host-header";
      hostHeader.append(hostStrip, updateControls.button);

      const rows = document.createElement("div");
      rows.className = "settings-connection-rows";
      rows.id = panelId;
      rows.setAttribute("role", "rowgroup");
      rows.dataset.connectionDraggingAny = "false";
      list.append(rows);

      const mobileBackButton = document.createElement("button");
      mobileBackButton.type = "button";
      mobileBackButton.className = "settings-connection-mobile-back";
      mobileBackButton.dataset.connectionAction = "mobile-back";
      const mobileBackLabel = document.createElement("span");
      mobileBackLabel.textContent = messages.connectionMobileBack;
      mobileBackButton.append(createRendererSettingsIcon("chevron-left", 16), mobileBackLabel);

      let mobileDetailOpen = false;
      let savedListScroll: { element: HTMLElement; scrollTop: number } | null = null;

      const isNarrowLayout = (): boolean => {
        const width = content.clientWidth || layout.clientWidth;
        return width > 0 && width < 700;
      };

      const openMobileDetail = (): void => {
        if (!mobileDetailOpen) {
          savedListScroll = captureListScrollPosition(list);
          mobileDetailOpen = true;
          layout.dataset.connectionMobileView = "detail";
          if (isNarrowLayout()) {
            savedListScroll.element.scrollTop = 0;
          }
        }
      };

      const closeMobileDetail = (): void => {
        if (!mobileDetailOpen) return;
        mobileDetailOpen = false;
        layout.dataset.connectionMobileView = "list";
        const target = savedListScroll;
        savedListScroll = null;
        if (!target) return;
        target.element.scrollTop = target.scrollTop;
        document.defaultView?.requestAnimationFrame?.(() => {
          if (!disposed && !mobileDetailOpen) {
            target.element.scrollTop = target.scrollTop;
          }
        });
      };

      mobileBackButton.addEventListener("click", closeMobileDetail);

      const inspector = document.createElement("aside");
      inspector.className = "settings-connection-inspector";
      inspector.setAttribute("aria-live", "polite");

      const panes = document.createElement("div");
      panes.className = "settings-connections-panes";
      panes.append(list, inspector);
      layout.append(hostHeader, updateControls.result, panes);

      const hostScroller = configureHostScroller(
        document,
        hostStrip,
        tabs,
        scrollLeft,
        scrollRight,
      );
      const hostTabElements = new Map<string, HTMLButtonElement>();
      const hostRowViews = new Map<string, Map<string, ConnectionRowView>>();

      const morePanelId = "codexhost-settings-connection-more-panel";
      let moreOpen = false;
      const disabledPanelId = "codexhost-settings-connection-disabled-panel";
      let disabledOpen = false;
      let lastAutoExpandedDisabledKey: string | null = null;
      let deferredFocusAgent: string | null = null;
      const seenMoreErrorKeys = new Set<string>();
      const emptyGroupDivider = createGroupDivider(document);
      emptyGroupDivider.dataset.connectionEmptyMore = "true";
      const groupDisclosure = createGroupDisclosureToggle(document, morePanelId, () => {
        moreOpen = !moreOpen;
        render(latestSnapshot);
      });
      groupDisclosure.element.dataset.connectionMoreToggle = "true";
      const moreHint = createGroupMoreHint(document, messages);
      const moreZone = document.createElement("div");
      moreZone.className = "settings-connection-group-more";
      moreZone.id = morePanelId;
      moreZone.setAttribute("role", "presentation");
      const disabledDisclosure = createGroupDisclosureToggle(document, disabledPanelId, () => {
        disabledOpen = !disabledOpen;
        render(latestSnapshot);
      });
      disabledDisclosure.element.dataset.connectionDisabledToggle = "true";
      const disabledZone = document.createElement("div");
      disabledZone.className = "settings-connection-group-disabled";
      disabledZone.id = disabledPanelId;
      disabledZone.setAttribute("role", "presentation");
      // Each Host tab reads and writes the order of its own Host, not the Composer's Host.
      const groupPreference = (): AgentGroupPreferenceStore =>
        groupPreferenceFor(selectedHostId ?? "local");
      let groupHostId: string | null = null;
      let unsubscribeGroup = (): void => {};
      let groupDisabled = false;
      const resetButton = createGroupResetButton(document, messages, () =>
        groupPreference().resetToDefault(),
      );

      let draggingAgent: RendererAgent | null = null;
      let currentCatalog: { id: string; name: string }[] = [];
      let currentMainEntries: readonly AgentGroupEntry[] = [];
      let currentMoreEntries: readonly AgentGroupEntry[] = [];
      let currentHostRows = new Map<string, ConnectionRowView>();

      const setDraggingState = (agent: RendererAgent | null): void => {
        draggingAgent = agent;
        rows.dataset.connectionDraggingAny = agent ? "true" : "false";
        if (currentMoreEntries.length === 0) {
          moreZone.hidden = agent === null;
        }
      };

      const clearDropIndicators = (): void => {
        for (const view of currentHostRows.values()) {
          view.element.dataset.connectionDropIndicator = "";
        }
        emptyGroupDivider.dataset.connectionDragOver = "false";
        groupDisclosure.element.dataset.connectionDragOver = "false";
        moreZone.dataset.connectionDragOver = "false";
      };

      const bindMoreDropTarget = (target: HTMLElement): void => {
        target.addEventListener("dragover", (event) => {
          if (groupDisabled || !draggingAgent) return;
          const eventTarget = (event as DragEvent | undefined)?.target as
            { closest?: (selector: string) => Element | null } | null | undefined;
          if (target === moreZone && eventTarget?.closest?.(".settings-connection-row")) return;
          event.preventDefault();
          clearDropIndicators();
          target.dataset.connectionDragOver = "true";
        });
        target.addEventListener("dragleave", (event) => {
          const related = (event as DragEvent | undefined)?.relatedTarget;
          if (
            related &&
            typeof Node !== "undefined" &&
            related instanceof Node &&
            typeof target.contains === "function" &&
            target.contains(related)
          ) {
            return;
          }
          target.dataset.connectionDragOver = "false";
        });
        target.addEventListener("drop", (event) => {
          event.preventDefault();
          target.dataset.connectionDragOver = "false";
          if (groupDisabled || !draggingAgent) return;
          const movedAgent = draggingAgent;
          setDraggingState(null);
          const movedRow = currentHostRows.get(movedAgent)?.element;
          if (movedRow) movedRow.dataset.connectionDragging = "false";
          clearDropIndicators();
          groupPreference().moveAgent(movedAgent, "more", null, currentCatalog);
        });
      };

      bindMoreDropTarget(emptyGroupDivider);
      bindMoreDropTarget(groupDisclosure.element);
      bindMoreDropTarget(moreZone);

      const runRefresh = (): void => {
        if (pending || !diagnostics) return;
        pending = true;
        refresh.disabled = true;
        refresh.replaceChildren(
          createRendererSettingsIcon("diagnose", 16),
          messages.connectionRefreshing,
        );
        void context.runLatest(() => diagnostics.refresh(undefined, "retry"), {
          success() {
            installs?.clearErrors();
            pending = false;
            renderedInspector = null;
            refresh.disabled = false;
            refresh.replaceChildren(
              createRendererSettingsIcon("diagnose", 16),
              messages.connectionRefresh,
            );
            diagnostics.installationCache?.invalidateAll();
            versions.invalidateAll();
            codexVersions.invalidateAll();
            render(diagnostics.snapshot());
          },
          failure(error) {
            pending = false;
            renderedInspector = null;
            refresh.disabled = false;
            refresh.replaceChildren(
              createRendererSettingsIcon("diagnose", 16),
              messages.connectionRefresh,
            );
            const snapshot = diagnostics.snapshot();
            render({
              ...snapshot,
              hosts: snapshot.hosts.map((host) => ({
                ...host,
                agents: host.agents.map((agent) => ({
                  ...agent,
                  availability: "error",
                  error: {
                    code: "internalError",
                    message: error instanceof Error ? error.message : String(error),
                    retryable: true,
                    stage: "request",
                  },
                })),
              })),
            });
          },
        });
      };

      const syncSelectedInspector = (hostId: string, item: ConnectionListItem): void => {
        const currentDiagnostics = getDiagnostics();
        const codexVersionPanel =
          item.codexSnapshot && item.version
            ? (item.version as CodexEngineVersionPanel)
            : undefined;
        const signature = inspectorRenderSignature(
          hostId,
          item,
          messages,
          currentDiagnostics,
          codexVersionPanel,
        );
        const versionElement = item.version?.element ?? null;
        if (
          renderedInspector?.signature === signature &&
          renderedInspector.versionElement === versionElement
        ) {
          updateInspectorVersionBadge(renderedInspector.versionBadge, item);
          if (item.enablement) inspectorSwitch?.update(item.name, item.enablement);
          return;
        }
        const key = JSON.stringify([hostId, item.key]);
        const previousStderr =
          inspectorSwitchKey === key
            ? inspector.querySelector<HTMLElement>(".settings-connection-stderr")
            : null;
        const savedStderrScrollTop = previousStderr ? previousStderr.scrollTop : null;
        const root = inspector.getRootNode?.() as Document | ShadowRoot | undefined;
        const activeElement = root?.activeElement as HTMLElement | null | undefined;
        const restoreSwitchFocus =
          inspectorSwitchKey === key && activeElement === inspectorSwitch?.input;
        const existing =
          launchControls?.hostId === hostId && launchControls.itemKey === item.key
            ? launchControls.controls
            : null;
        let authPanelElement: HTMLElement | null = null;
        if (shouldMountHarnessAuthPanel(item, currentDiagnostics) && item.agentSnapshot) {
          const parsedHarnessId = harnessIdSchema.safeParse(item.agentSnapshot.agent);
          if (parsedHarnessId.success) {
            if (authPanel?.hostId === hostId && authPanel.itemKey === item.key) {
              authPanelElement = authPanel.handle.element;
            } else {
              disposeAuthPanel();
              const panelController = new AbortController();
              const authFn = currentDiagnostics?.harnessAuth?.bind(currentDiagnostics);
              const handle = mountHarnessAuthPanel(
                inspector,
                panelController.signal,
                () =>
                  authFn
                    ? {
                        harnessAuth: (params) => authFn(hostId, params),
                      }
                    : null,
                messages.harnessAuth,
                {
                  hostId,
                  harnessId: parsedHarnessId.data,
                  harnessName: item.name,
                  ...(item.agentSnapshot.plugin ? { plugin: item.agentSnapshot.plugin } : {}),
                  compact: true,
                  settingsMessages: messages,
                  onAuthChanged: () => {
                    void currentDiagnostics?.refresh(hostId, "retry").catch(() => undefined);
                  },
                },
              );
              authPanel = {
                hostId,
                itemKey: item.key,
                handle,
                controller: panelController,
              };
              authPanelElement = handle.element;
              void handle.refresh();
            }
          } else {
            disposeAuthPanel();
          }
        } else {
          disposeAuthPanel();
        }
        const restoreAuthFocus =
          activeElement &&
          authPanelElement &&
          typeof authPanelElement.contains === "function" &&
          authPanelElement.contains(activeElement)
            ? activeElement
            : null;
        const authSelectionStart =
          restoreAuthFocus && "selectionStart" in restoreAuthFocus
            ? (restoreAuthFocus as HTMLInputElement).selectionStart
            : null;
        const authSelectionEnd =
          restoreAuthFocus && "selectionEnd" in restoreAuthFocus
            ? (restoreAuthFocus as HTMLInputElement).selectionEnd
            : null;
        inspectorSwitch = item.enablement
          ? ((inspectorSwitchKey === key ? inspectorSwitch : null) ??
            createConnectionEnablementSwitch(document, messages, context.signal))
          : null;
        inspectorSwitchKey = key;
        if (inspectorSwitch && item.enablement) inspectorSwitch.update(item.name, item.enablement);
        const { launchControls: controls, versionBadge } = renderConnectionInspector(
          document,
          inspector,
          item,
          hostId,
          messages,
          currentDiagnostics,
          existing,
          authPanelElement,
          runRefresh,
          mobileBackButton,
          codexVersionPanel,
          () => {
            if (currentDiagnostics?.refreshCodex) {
              codexVersionPanel?.invalidate();
              void currentDiagnostics
                .refreshCodex(hostId)
                .then(() => codexVersionPanel?.check({ force: true }))
                .catch(() => undefined);
            } else {
              runRefresh();
            }
          },
          inspectorSwitch?.element,
        );
        launchControls = { hostId, itemKey: item.key, controls };
        if (savedStderrScrollTop !== null && savedStderrScrollTop > 0) {
          const nextStderr = inspector.querySelector<HTMLElement>(".settings-connection-stderr");
          if (nextStderr) nextStderr.scrollTop = savedStderrScrollTop;
        }
        if (restoreSwitchFocus) {
          inspectorSwitch?.input.focus();
        } else if (restoreAuthFocus) {
          restoreAuthFocus.focus();
          if (
            authSelectionStart !== null &&
            authSelectionEnd !== null &&
            typeof (restoreAuthFocus as HTMLInputElement).setSelectionRange === "function"
          ) {
            (restoreAuthFocus as HTMLInputElement).setSelectionRange(
              authSelectionStart,
              authSelectionEnd,
            );
          }
        }
        if (versionElement) inspector.append(versionElement);
        renderedInspector = { signature, versionElement, versionBadge };
      };

      const render = (snapshot: RendererConnectionSnapshot | null): void => {
        latestSnapshot = snapshot;
        if (!snapshot) {
          renderedHostId = null;
          renderedInspector = null;
          reconcileElementChildren(content, [empty]);
          return;
        }
        const selectedHost =
          (selectedHostId
            ? snapshot.hosts.find((host) => host.hostId === selectedHostId)
            : undefined) ??
          snapshot.hosts.find((host) => host.active) ??
          snapshot.hosts.find((host) => host.hostId === "local") ??
          snapshot.hosts[0];
        if (!selectedHost) return;
        selectedHostId = selectedHost.hostId;
        // Follow the selected Host's order, also when another picker or Settings page changes it.
        if (groupHostId !== selectedHostId) {
          groupHostId = selectedHostId;
          unsubscribeGroup();
          unsubscribeGroup = groupPreference().subscribe(scheduleRender);
          setDraggingState(null);
        }
        const syncStatus = groupPreference().syncStatus();
        const groupUnsupported = selectedHost.directoryUnsupported === true;
        groupDisabled = groupUnsupported || syncStatus === "loading" || syncStatus === "saving";
        if (groupDisabled && draggingAgent) {
          setDraggingState(null);
          clearDropIndicators();
        }
        syncMessage.hidden = !groupUnsupported && syncStatus === "ready";
        syncMessage.textContent = groupUnsupported
          ? selectedHost.hostId === "local"
            ? messages.connectionLocalHarnessUnsupported
            : messages.connectionGroupUnavailable
          : syncStatus === "error"
            ? messages.connectionGroupSyncFailed
            : syncStatus === "saving"
              ? messages.connectionGroupSaving
              : messages.connectionGroupLoading;

        const layoutFirstMount = content.children[0] !== layout;
        reconcileElementChildren(content, [layout]);

        let tabsChanged = tabs.children.length !== snapshot.hosts.length;
        const nextTabs = snapshot.hosts.map((host) => {
          let tab = hostTabElements.get(host.hostId);
          if (!tab) {
            tab = document.createElement("button");
            tab.type = "button";
            tab.className = "settings-connection-host-tab";
            tab.dataset.connectionHostTab = host.hostId;
            tab.setAttribute("role", "tab");
            tab.setAttribute("aria-controls", panelId);
            tab.addEventListener("click", () => {
              deferredFocusAgent = null;
              selectedHostId = host.hostId;
              mobileDetailOpen = false;
              savedListScroll = null;
              layout.dataset.connectionMobileView = "list";
              disabledOpen = false;
              lastAutoExpandedDisabledKey = null;
              render(latestSnapshot);
            });
            tab.addEventListener("keydown", (event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const hosts = latestSnapshot?.hosts ?? [];
              const index = hosts.findIndex((candidate) => candidate.hostId === host.hostId);
              if (index < 0) return;
              const direction = event.key === "ArrowRight" ? 1 : -1;
              const next = hosts[(index + direction + hosts.length) % hosts.length];
              if (!next) return;
              deferredFocusAgent = null;
              selectedHostId = next.hostId;
              mobileDetailOpen = false;
              savedListScroll = null;
              layout.dataset.connectionMobileView = "list";
              disabledOpen = false;
              lastAutoExpandedDisabledKey = null;
              render(latestSnapshot);
              hostTabElements.get(next.hostId)?.focus();
            });
            hostTabElements.set(host.hostId, tab);
            tabsChanged = true;
          }
          const isSelected = host.hostId === selectedHost.hostId;
          const activeValue = String(host.active);
          if (tab.dataset.connectionHostActive !== activeValue) {
            tab.dataset.connectionHostActive = activeValue;
          }
          const selectedValue = String(isSelected);
          if (tab.getAttribute("aria-selected") !== selectedValue) {
            tab.setAttribute("aria-selected", selectedValue);
          }
          const nextTabIndex = isSelected ? 0 : -1;
          if (tab.tabIndex !== nextTabIndex) {
            tab.tabIndex = nextTabIndex;
          }
          const hostName = hostNames.get(host.hostId) || connectionHostName(host.hostId, messages);
          if (tab.textContent !== hostName) {
            tab.textContent = hostName;
            tabsChanged = true;
          }
          const tabTitle = host.active
            ? `${hostName} · ${messages.connectionActiveHost}`
            : hostName;
          if (tab.title !== tabTitle) {
            tab.title = tabTitle;
          }
          return tab;
        });
        reconcileElementChildren(tabs, nextTabs);

        if (rows.dataset.connectionHost !== selectedHost.hostId) {
          rows.dataset.connectionHost = selectedHost.hostId;
        }

        resetDisabledVersions(snapshot);
        const items = connectionItems(snapshot, selectedHost, messages, diagnostics).map(
          (item): ConnectionListItem => {
            if (item.codexSnapshot) {
              const codexPanel = codexVersions.get(selectedHost.hostId, item.codexSnapshot);
              const codexInstalling = codexPanel?.installing === true;
              const codexUpdating = codexPanel?.updating === true;
              const canInstallCodex =
                Boolean(codexPanel) &&
                !item.codexSnapshot.legacyFallback &&
                (codexPanel?.codexState ? codexPanel.codexState.canInstall : true);
              return {
                ...item,
                ...(codexPanel ? { version: codexPanel } : {}),
                ...(codexInstalling
                  ? { availability: "installing" as const }
                  : codexUpdating
                    ? { availability: "updating" as const }
                    : {}),
                ...(canInstallCodex && codexPanel
                  ? {
                      install: () => {
                        void codexPanel.install();
                      },
                    }
                  : {}),
              };
            }
            const agent = item.agentSnapshot?.agent;
            if (!agent || item.availability === "disabled") return item;
            const state = installs?.get(selectedHost.hostId, agent);
            const availability = state?.status ?? item.availability;
            const updating = versions.isUpdating(selectedHost.hostId, agent);
            const version =
              updating ||
              (item.agentSnapshot?.availability !== "notInstalled" &&
                availability !== "installing" &&
                availability !== "checking")
                ? versions.get(selectedHost.hostId, agent, item.name)
                : undefined;
            return {
              ...item,
              ...(state ? { availability: state.status } : {}),
              ...(version ? { version } : {}),
              ...(version?.updating ? { availability: "updating" as const } : {}),
              ...(state?.error ? { installError: state.error } : {}),
              ...(diagnostics?.installation && harnessHasInstallCommands(item.agentSnapshot?.plugin)
                ? {
                    install: () => {
                      void installs?.install(selectedHost.hostId, agent);
                    },
                  }
                : {}),
            };
          },
        );
        const isGroupableItem = (item: ConnectionListItem): boolean =>
          item.agentSnapshot !== undefined || item.codexSnapshot !== undefined;
        const rawItemAvailability = (
          item: ConnectionListItem,
        ): RendererAgentAvailability | undefined =>
          item.agentSnapshot?.availability ?? item.codexSnapshot?.availability;

        // Non-Harness host components (e.g. Renderer adapter) stay pinned above
        // the Main / More grouping; Codex and external Harnesses share the same
        // user-controlled order and sections.
        const pinnedItems = items.filter((item) => !isGroupableItem(item));
        const groupableItems = items.filter(isGroupableItem);
        const hasExternalAgents = groupableItems.some((item) => item.agentSnapshot !== undefined);
        const agentByKey = new Map(
          groupableItems
            .filter(({ availability }) => availability !== "disabled")
            .map((item) => [item.key, item]),
        );
        currentCatalog = groupableItems.map((item) => ({ id: item.key, name: item.name }));

        // Preserve each Harness's last settled installation state while a refresh
        // temporarily reports "checking", avoiding Main <-> More layout jumps.
        const notInstalledAgents = new Set<RendererAgent>();
        for (const item of groupableItems) {
          const agent = item.key;
          const rawAvailability = rawItemAvailability(item);
          const stateKey = `${selectedHost.hostId}:${agent}`;
          if (item.availability !== "disabled" && rawAvailability !== "checking") {
            knownNotInstalled.set(stateKey, rawAvailability === "notInstalled");
          }
          const isNotInstalled =
            item.availability === "disabled" || rawAvailability === "checking"
              ? (knownNotInstalled.get(stateKey) ?? false)
              : rawAvailability === "notInstalled";
          if (isNotInstalled) notInstalledAgents.add(agent);
        }

        const preferenceOrder = groupPreference()
          .list(notInstalledAgents, currentCatalog)
          .filter((entry) => agentByKey.has(entry.agent));
        currentMainEntries = preferenceOrder.filter((entry) => entry.section === "main");
        currentMoreEntries = preferenceOrder.filter((entry) => entry.section === "more");
        if (currentMoreEntries.length === 0) {
          moreOpen = false;
        }
        const moreKeys = new Set<string>(currentMoreEntries.map((entry) => entry.agent));
        const mainItems = currentMainEntries
          .map((entry) => agentByKey.get(entry.agent))
          .filter((item): item is ConnectionListItem => item !== undefined);
        const moreItems = currentMoreEntries
          .map((entry) => agentByKey.get(entry.agent))
          .filter((item): item is ConnectionListItem => item !== undefined);
        const disabledItems = items.filter(({ availability }) => availability === "disabled");
        const disabledKeys = new Set<string>(disabledItems.map((item) => item.key));
        if (disabledItems.length === 0) {
          disabledOpen = false;
          lastAutoExpandedDisabledKey = null;
        }

        let requestedFocus: string | null = null;
        if (pendingFocusAgent !== null) {
          requestedFocus = pendingFocusAgent;
          pendingFocusAgent = null;
          deferredFocusAgent = null;
        } else if (deferredFocusAgent !== null && hasExternalAgents) {
          requestedFocus = deferredFocusAgent;
          deferredFocusAgent = null;
        }
        if (requestedFocus !== null) {
          if (items.some((item) => item.key === requestedFocus)) {
            selectedItemKey = requestedFocus;
            if (moreKeys.has(requestedFocus)) {
              moreOpen = true;
            }
            if (disabledKeys.has(requestedFocus)) {
              disabledOpen = true;
              lastAutoExpandedDisabledKey = requestedFocus;
            }
            openMobileDetail();
          } else if (
            !hasExternalAgents &&
            !selectedHost.directoryError &&
            !selectedHost.directoryUnsupported
          ) {
            deferredFocusAgent = requestedFocus;
          }
        }

        const isMoreRealError = (item: ConnectionListItem): boolean =>
          rawItemAvailability(item) !== "notInstalled" && item.error !== null;
        const hostPrefix = `${selectedHost.hostId}:`;
        const activeHostMoreErrorKeys = new Set<string>();
        for (const item of moreItems) {
          if (isMoreRealError(item)) {
            activeHostMoreErrorKeys.add(`${hostPrefix}${item.key}`);
          }
        }
        for (const key of [...seenMoreErrorKeys]) {
          if (key.startsWith(hostPrefix) && !activeHostMoreErrorKeys.has(key)) {
            seenMoreErrorKeys.delete(key);
          }
        }
        for (const key of activeHostMoreErrorKeys) {
          if (!seenMoreErrorKeys.has(key)) {
            seenMoreErrorKeys.add(key);
            moreOpen = true;
          }
        }

        if (!items.some((item) => item.key === selectedItemKey)) {
          const visibleErrorItem = [...pinnedItems, ...mainItems].find(
            (item) => item.error !== null,
          );
          const moreErrorItem = visibleErrorItem ? undefined : moreItems.find(isMoreRealError);
          if (moreErrorItem) {
            moreOpen = true;
          }
          selectedItemKey =
            visibleErrorItem?.key ??
            moreErrorItem?.key ??
            mainItems[0]?.key ??
            pinnedItems[0]?.key ??
            items[0]?.key ??
            null;
        }

        if (selectedItemKey !== null && disabledKeys.has(selectedItemKey)) {
          if (lastAutoExpandedDisabledKey !== selectedItemKey) {
            disabledOpen = true;
            lastAutoExpandedDisabledKey = selectedItemKey;
          }
        } else {
          lastAutoExpandedDisabledKey = null;
        }

        let hostRows = hostRowViews.get(selectedHost.hostId);
        if (!hostRows) {
          hostRows = new Map();
          hostRowViews.set(selectedHost.hostId, hostRows);
        }
        currentHostRows = hostRows;

        const selectItem = (
          item: ConnectionListItem,
          userInitiated = false,
          draft?: LaunchPathDraft,
        ): void => {
          if (userInitiated) {
            deferredFocusAgent = null;
            openMobileDetail();
          }
          if (draft && moreKeys.has(item.key) && !moreOpen) {
            moreOpen = true;
            scheduleRender();
          }
          if (draft && disabledKeys.has(item.key) && !disabledOpen) {
            disabledOpen = true;
            lastAutoExpandedDisabledKey = item.key;
            scheduleRender();
          }
          selectedItemKey = item.key;
          for (const [key, view] of currentHostRows) {
            view.setSelected(key === item.key);
          }
          syncSelectedInspector(selectedHost.hostId, item);
          launchControls?.controls?.updateGuide(
            item,
            items,
            (target, path) => selectItem(target, true, path),
            draft,
          );
        };

        const ensureRowView = (key: string, groupable: boolean): ConnectionRowView => {
          let view = hostRows.get(key);
          if (!view || view.groupable !== groupable) {
            view = createConnectionRowView(document, messages, groupable);
            hostRows.set(key, view);
          }
          return view;
        };

        const activeKeys = new Set<string>();
        const nextRowChildren: HTMLElement[] = [];

        for (const pinnedItem of pinnedItems) {
          activeKeys.add(pinnedItem.key);
          const view = ensureRowView(pinnedItem.key, false);
          view.update(
            pinnedItem,
            pinnedItem.key === selectedItemKey,
            () => selectItem(pinnedItem, true),
            null,
          );
          nextRowChildren.push(view.element);
        }

        const nextInSection = (
          section: AgentGroupSection,
          agent: RendererAgent,
        ): RendererAgent | null => {
          const sectionEntries = section === "main" ? currentMainEntries : currentMoreEntries;
          const index = sectionEntries.findIndex((entry) => entry.agent === agent);
          return index >= 0 ? (sectionEntries[index + 1]?.agent ?? null) : null;
        };

        const dropTargetSection = (
          agent: RendererAgent,
          event: DragEvent,
        ): { before: boolean; beforeAgent: RendererAgent | null } => {
          const row = currentHostRows.get(agent)?.element;
          const rect =
            row && typeof row.getBoundingClientRect === "function"
              ? row.getBoundingClientRect()
              : null;
          const before = rect ? event.clientY - rect.top < rect.height / 2 : true;
          const section = (row?.dataset.connectionGroupSection ?? "main") as AgentGroupSection;
          return { before, beforeAgent: before ? agent : nextInSection(section, agent) };
        };

        const createGroupController = (
          agent: RendererAgent,
          section: AgentGroupSection,
        ): ConnectionRowGroupController => ({
          disabled: groupDisabled,
          section,
          moveLabel:
            section === "main"
              ? messages.connectionGroupMoveToMore
              : messages.connectionGroupMoveToMain,
          dragHandleTitle: messages.connectionGroupDragHandle,
          toggleSection() {
            groupPreference().moveAgent(
              agent,
              section === "main" ? "more" : "main",
              null,
              currentCatalog,
            );
          },
          onDragStart(event) {
            if (groupDisabled) {
              event.preventDefault();
              return;
            }
            setDraggingState(agent);
            event.dataTransfer?.setData("text/plain", agent);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
            const row = currentHostRows.get(agent)?.element;
            if (row) row.dataset.connectionDragging = "true";
          },
          onDragOver(event) {
            if (!draggingAgent) return;
            if (draggingAgent === agent) {
              event.stopPropagation?.();
              return;
            }
            event.preventDefault();
            event.stopPropagation?.();
            const row = currentHostRows.get(agent)?.element;
            if (!row) return;
            const { before } = dropTargetSection(agent, event);
            clearDropIndicators();
            row.dataset.connectionDropIndicator = before ? "before" : "after";
          },
          onDragLeave() {
            const row = currentHostRows.get(agent)?.element;
            if (row) row.dataset.connectionDropIndicator = "";
          },
          onDrop(event) {
            event.preventDefault();
            event.stopPropagation?.();
            if (groupDisabled || !draggingAgent) return;
            const { beforeAgent } = dropTargetSection(agent, event);
            const movedAgent = draggingAgent;
            setDraggingState(null);
            const movedRow = currentHostRows.get(movedAgent)?.element;
            if (movedRow) movedRow.dataset.connectionDragging = "false";
            clearDropIndicators();
            groupPreference().moveAgent(movedAgent, section, beforeAgent, currentCatalog);
          },
          onDragEnd() {
            setDraggingState(null);
            const row = currentHostRows.get(agent)?.element;
            if (row) row.dataset.connectionDragging = "false";
            clearDropIndicators();
            scheduleRender();
          },
        });

        for (const item of mainItems) {
          activeKeys.add(item.key);
          const view = ensureRowView(item.key, true);
          view.update(
            item,
            item.key === selectedItemKey,
            () => selectItem(item, true),
            createGroupController(item.key, "main"),
          );
          nextRowChildren.push(view.element);
        }

        if (agentByKey.size > 0) {
          const dividerText = `${messages.connectionGroupMoreLabel} (${currentMoreEntries.length})`;
          if (currentMoreEntries.length === 0) {
            if (emptyGroupDivider.textContent !== dividerText) {
              emptyGroupDivider.textContent = dividerText;
            }
            nextRowChildren.push(emptyGroupDivider);
          } else {
            groupDisclosure.update(moreOpen, dividerText);
            nextRowChildren.push(groupDisclosure.element);
          }

          const nextMoreChildren: HTMLElement[] = [];
          if (currentMoreEntries.length === 0) {
            nextMoreChildren.push(moreHint);
          } else {
            for (const item of moreItems) {
              activeKeys.add(item.key);
              const view = ensureRowView(item.key, true);
              view.update(
                item,
                item.key === selectedItemKey,
                () => selectItem(item, true),
                createGroupController(item.key, "more"),
              );
              nextMoreChildren.push(view.element);
            }
          }
          if (!draggingAgent || renderedHostId !== selectedHost.hostId) {
            reconcileElementChildren(moreZone, nextMoreChildren);
          }
          moreZone.dataset.connectionEmpty = String(currentMoreEntries.length === 0);
          moreZone.hidden = currentMoreEntries.length > 0 ? !moreOpen : draggingAgent === null;
          nextRowChildren.push(moreZone);

          resetButton.disabled = groupDisabled;
          nextRowChildren.push(resetButton);
        }

        if (disabledItems.length > 0) {
          disabledDisclosure.update(
            disabledOpen,
            `${messages.connectionStatusDisabled} (${disabledItems.length})`,
          );
          nextRowChildren.push(disabledDisclosure.element);
          const nextDisabledChildren: HTMLElement[] = [];
          for (const item of disabledItems) {
            activeKeys.add(item.key);
            const view = ensureRowView(item.key, false);
            view.update(item, item.key === selectedItemKey, () => selectItem(item, true), null);
            nextDisabledChildren.push(view.element);
          }
          if (!draggingAgent || renderedHostId !== selectedHost.hostId) {
            reconcileElementChildren(disabledZone, nextDisabledChildren);
          }
          disabledZone.hidden = !disabledOpen;
          nextRowChildren.push(disabledZone);
        }
        for (const key of hostRows.keys()) {
          if (!activeKeys.has(key)) hostRows.delete(key);
        }
        if (!draggingAgent || renderedHostId !== selectedHost.hostId) {
          reconcileElementChildren(rows, nextRowChildren);
        }

        const selectedItem = items.find((item) => item.key === selectedItemKey) ?? items[0];
        if (selectedItem) selectItem(selectedItem);

        updateControls.update(
          selectedHost.hostId,
          items.flatMap((item) => (item.version ? [item.version] : [])),
        );

        if (layoutFirstMount || tabsChanged) {
          hostScroller.update();
        }
        if (renderedHostId !== selectedHost.hostId) {
          renderedHostId = selectedHost.hostId;
          // Only move the horizontal Host strip when the selected Host changes;
          // scrollIntoView also scrolls ancestor containers and pulls the page to the top.
          const selectedTab = hostTabElements.get(selectedHost.hostId);
          if (selectedTab) {
            const left = selectedTab.offsetLeft;
            const right = left + selectedTab.offsetWidth;
            if (left < tabs.scrollLeft) tabs.scrollLeft = left;
            else if (right > tabs.scrollLeft + tabs.clientWidth) {
              tabs.scrollLeft = right - tabs.clientWidth;
            }
          }
        }
      };

      render(diagnostics?.snapshot() ?? null);
      void getRemoteConnections()
        ?.ssh.list(context.signal)
        .then(
          (connections) => {
            if (context.signal.aborted) return;
            for (const connection of connections) {
              hostNames.set(connection.hostId, connection.displayName.trim());
            }
            render(diagnostics?.snapshot() ?? null);
          },
          () => {
            /* Keep the Host ID fallback when native connection names are unavailable. */
          },
        );
      pendingFocusListeners.add(scheduleRender);
      if (!diagnostics) {
        refresh.disabled = true;
        return () => {
          disposeAuthPanel();
          pendingFocusListeners.delete(scheduleRender);
          cancelRender();
          hostScroller.dispose();
          unsubscribeGroup();
        };
      }
      refresh.addEventListener("click", runRefresh);
      const unsubscribe = diagnostics.subscribe(scheduleRender);
      const unsubscribeInstalls = installs?.subscribe(scheduleRender);
      return () => {
        disposeAuthPanel();
        pendingFocusListeners.delete(scheduleRender);
        cancelRender();
        hostScroller.dispose();
        unsubscribeInstalls?.();
        unsubscribe();
        unsubscribeGroup();
      };
    },
  });
}

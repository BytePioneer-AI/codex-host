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
  connectionStatusLabel,
  connectionStatusTone,
  createConnectionIdentityIcon,
  createConnectionRowView,
  reconcileElementChildren,
  type ConnectionListItem,
  type ConnectionRowGroupController,
  type ConnectionRowView,
} from "./connection-row.js";
import {
  CODEX_OFFICIAL_WEBSITE_URL,
  createCodexEngineVersions,
  renderCodexInspectorBody,
  type CodexEngineVersionPanel,
} from "./codex-engine-panel.js";
import { createConnectionUpdates } from "./connection-updates.js";
import { createConnectionVersions } from "./connection-versions.js";
import { clearAccountsPageSnapshot } from "./accounts-cache.js";
import * as connectionsCache from "./connections-cache.js";
import type { CliInstallationCache } from "./cli-installation-cache.js";
import type { RendererSettingsPageDefinition, RendererSettingsPageMountContext } from "./core.js";
import { invalidateDelegationCatalogCache } from "./delegation-page.js";
import { harnessInstallStore } from "./harness-install-store.js";
import { harnessHasInstallCommands } from "./harness-installation-guides.js";
import { createHarnessInstallationPanel } from "./harness-installation-panel.js";
import {
  appendHarnessLaunchControls,
  type HarnessLaunchControls,
  type LaunchPathDraft,
} from "./harness-launch-controls.js";
import { mountHarnessAuthPanel, type HarnessAuthPanelHandle } from "./harness-auth.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export const CODEXHOST_GITHUB_ISSUES_NEW_URL =
  "https://github.com/BytePioneer-AI/codex-host/issues/new";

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

function diagnosticText(
  hostId: string,
  item: Pick<ConnectionListItem, "name" | "availability" | "error">,
): string {
  const error = item.error;
  return [
    "codexhost connection diagnostics",
    `host: ${hostId}`,
    `agent: ${item.name}`,
    `status: ${item.availability}`,
    ...(error
      ? [
          `error.code: ${error.code}`,
          `error.message: ${error.message}`,
          `retryable: ${error.retryable}`,
          ...(error.stage ? [`stage: ${error.stage}`] : []),
          ...(error.durationMs !== undefined ? [`durationMs: ${error.durationMs}`] : []),
          ...(error.diagnostic ? [`diagnostic: ${error.diagnostic}`] : []),
          ...(error.stderrTail ? [`stderr:\n${error.stderrTail}`] : []),
        ]
      : []),
  ].join("\n");
}

function setCopyButtonLabel(button: HTMLButtonElement, label: string): void {
  button.replaceChildren(createRendererSettingsIcon("copy", 16), label);
}

function showCopyButtonFeedback(
  button: HTMLButtonElement,
  label: string,
  restoreLabel: string,
): void {
  setCopyButtonLabel(button, label);
  button.ownerDocument.defaultView?.setTimeout(() => {
    setCopyButtonLabel(button, restoreLabel);
  }, 2_000);
}

function copyDiagnosticsToClipboard(
  document: Document,
  button: HTMLButtonElement,
  report: string,
  messages: RendererSettingsMessages,
  restoreLabel: string,
): void {
  const clipboard = document.defaultView?.navigator.clipboard;
  if (!clipboard) {
    showCopyButtonFeedback(button, messages.connectionCopyFailed, restoreLabel);
    return;
  }
  void clipboard.writeText(report).then(
    () => showCopyButtonFeedback(button, messages.connectionCopied, restoreLabel),
    () => showCopyButtonFeedback(button, messages.connectionCopyFailed, restoreLabel),
  );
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

function createInspectorHeader(
  document: Document,
  item: ConnectionListItem,
  messages: RendererSettingsMessages,
): HTMLElement {
  const header = document.createElement("header");
  header.className = "settings-connection-inspector__header";
  const identity = document.createElement("div");
  identity.className = "settings-connection-inspector__identity";
  const title = document.createElement("strong");
  title.textContent = item.name;
  identity.append(createConnectionIdentityIcon(document, item, 20), title);
  const websiteUrl = item.codexSnapshot
    ? CODEX_OFFICIAL_WEBSITE_URL
    : (item.agentSnapshot?.plugin?.links?.website ??
      item.agentSnapshot?.plugin?.links?.documentation);
  if (websiteUrl) {
    const website = document.createElement("a");
    website.className = "settings-connection-website";
    website.href = websiteUrl;
    website.target = "_blank";
    website.rel = "noopener noreferrer";
    website.title = messages.connectionOfficialWebsite;
    website.setAttribute("aria-label", `${messages.connectionOfficialWebsite}: ${item.name}`);
    website.append(createRendererSettingsIcon("external-link", 13));
    website.addEventListener("click", (event) => event.stopPropagation());
    identity.append(website);
  }
  const status = document.createElement("span");
  status.className = "settings-connection-row__status";
  status.dataset.connectionTone = connectionStatusTone(item.availability, item.error !== null);
  status.textContent =
    item.codexSnapshot?.status?.status === "outdated"
      ? messages.codexEngine.statusOutdated.replace(
          "{minimum}",
          item.codexSnapshot.status.minimumVersion,
        )
      : item.error?.code === "authenticationRequired"
        ? messages.connectionLoginRequired
        : item.error?.code === "configurationRequired"
          ? messages.connectionConfigurationRequired
          : (item.agentSnapshot || item.codexSnapshot) &&
              item.availability === "ready" &&
              !item.error
            ? item.codexSnapshot
              ? messages.codexEngine.statusReady
              : messages.connectionStatusConnected
            : connectionStatusLabel(item.availability, messages, item.error !== null);
  header.append(identity, status);
  return header;
}

function inspectorRenderSignature(
  hostId: string,
  item: ConnectionListItem,
  messages: RendererSettingsMessages,
  diagnostics: RendererConnectionDiagnostics | null,
  codexVersionPanel?: CodexEngineVersionPanel,
): string {
  if (item.codexSnapshot) {
    return JSON.stringify([
      hostId,
      item.key,
      item.name,
      item.availability,
      item.codexSnapshot,
      codexVersionPanel?.codexState ?? null,
      codexVersionPanel?.statusKind ?? null,
      codexVersionPanel?.actionError ?? null,
      Boolean(item.install),
    ]);
  }
  const plugin = item.agentSnapshot?.plugin as
    | (HarnessPluginDescriptor & { icon?: unknown; iconStyle?: unknown; installation?: unknown })
    | undefined;
  const notice = plugin?.notice ? (plugin.notice[messages.locale] ?? plugin.notice.en) : "";
  const websiteUrl = plugin?.links?.website ?? plugin?.links?.documentation ?? "";
  const hasLaunchControls =
    hostId === "local" &&
    Boolean(item.agentSnapshot?.agent) &&
    Boolean(plugin?.launchCommand) &&
    Boolean(diagnostics?.getLaunchSettings && diagnostics?.setLaunchSettings);
  const hasAuthPanel = shouldMountHarnessAuthPanel(item, diagnostics);
  return JSON.stringify([
    hostId,
    item.key,
    item.name,
    item.availability,
    item.agentSnapshot?.availability ?? null,
    String(plugin?.icon ?? ""),
    String(plugin?.iconStyle ?? ""),
    websiteUrl,
    notice,
    item.installError ?? "",
    Boolean(item.install),
    plugin?.installation ?? null,
    Boolean(item.openWebUi),
    hasLaunchControls,
    hasAuthPanel,
    item.error ? diagnosticText(hostId, item) : "",
    Boolean(item.enablement),
    item.restartToRelease,
    item.enablementReadOnly,
    item.enablementError,
    item.agentSnapshot?.plugin?.version,
    item.agentSnapshot?.plugin?.links,
  ]);
}

function shouldMountHarnessAuthPanel(
  item: ConnectionListItem,
  diagnostics: RendererConnectionDiagnostics | null,
): boolean {
  if (!item.agentSnapshot || !diagnostics?.harnessAuth) return false;
  if (item.availability === "disabled") return false;
  if (item.agentSnapshot.availability === "notInstalled") return false;
  if (item.error) {
    return (
      item.error.code === "authenticationRequired" ||
      item.error.code === "configurationRequired" ||
      item.error.code === "credentialAccessRequired"
    );
  }
  return item.agentSnapshot.availability === "ready";
}

function renderConnectionInspector(
  document: Document,
  inspector: HTMLElement,
  item: ConnectionListItem,
  hostId: string,
  messages: RendererSettingsMessages,
  diagnostics: RendererConnectionDiagnostics | null,
  existingLaunchControls: HarnessLaunchControls | null,
  authPanelElement: HTMLElement | null,
  refresh: () => void,
  codexVersionPanel?: CodexEngineVersionPanel,
  refreshCodex?: () => void,
  enablementElement?: HTMLElement,
): HarnessLaunchControls | null {
  const header = createInspectorHeader(document, item, messages);
  inspector.replaceChildren(header);
  const body = document.createElement("div");
  body.className = "settings-connection-inspector__body";
  if (enablementElement) body.append(enablementElement);
  if (item.codexSnapshot) {
    renderCodexInspectorBody({
      document,
      body,
      hostId,
      codex: item.codexSnapshot,
      ...(codexVersionPanel ? { versionPanel: codexVersionPanel } : {}),
      messages,
      copy: (button, command, label) =>
        copyDiagnosticsToClipboard(document, button, command, messages, label),
      onRecheck: refreshCodex ?? refresh,
      ...(item.install ? { onInstall: item.install } : {}),
    });
    inspector.append(body);
    return null;
  }
  const hint =
    item.enablementError ??
    (item.restartToRelease
      ? messages.connectionEnablementRestart
      : item.enablementReadOnly
        ? messages.connectionEnablementReadOnly
        : undefined);
  if (hint) {
    const note = document.createElement("p");
    note.className = "text-xs text-settings-muted";
    note.textContent = hint;
    body.append(note);
  }
  if (item.availability === "disabled") {
    inspector.append(body);
    return null;
  }
  if (item.installError) {
    const error = document.createElement("div");
    error.className = "settings-connection-error-summary";
    error.setAttribute("role", "alert");
    error.textContent = item.installError;
    body.append(error);
  }
  const notice = item.agentSnapshot?.plugin?.notice;
  const compatibility = notice && document.createElement("p");
  if (notice && compatibility) {
    compatibility.className = "settings-connection-compatibility";
    compatibility.textContent = notice[messages.locale] ?? notice.en;
    body.append(compatibility);
  }

  if (item.agentSnapshot?.availability === "notInstalled") {
    const zh = messages.locale === "zh-CN";
    const busy = item.availability === "installing" || item.availability === "checking";
    const note = (text: string): void => {
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      body.append(paragraph);
    };
    if (busy) note(messages.connectionInstallRunning);
    body.append(
      createHarnessInstallationPanel(
        document,
        item.agentSnapshot.plugin,
        hostId,
        messages,
        (button, command, label) =>
          copyDiagnosticsToClipboard(document, button, command, messages, label),
        item.install
          ? {
              run: item.install,
              status: busy ? (item.availability as "installing" | "checking") : "idle",
            }
          : undefined,
      ),
    );
    const check = document.createElement("button");
    check.type = "button";
    check.className = "settings-command-button";
    check.dataset.connectionAction = "check-install";
    check.textContent = zh ? "重新检测" : "Check again";
    check.disabled = busy;
    check.addEventListener("click", () => {
      check.disabled = true;
      check.textContent = messages.connectionRefreshing;
      refresh();
    });
    body.append(check);
  } else if (item.error) {
    const summary = document.createElement("div");
    summary.className = "settings-connection-error-summary";
    const title = document.createElement("strong");
    const needsLogin = item.error.code === "authenticationRequired";
    const needsConfiguration = item.error.code === "configurationRequired";
    title.textContent = needsLogin
      ? messages.connectionLoginRequired
      : needsConfiguration
        ? messages.connectionConfigurationRequired
        : messages.connectionErrorTitle;
    const description = document.createElement("p");
    description.textContent = needsLogin
      ? messages.connectionLoginDescription
      : needsConfiguration
        ? messages.connectionConfigurationDescription
        : item.error.message;
    summary.append(title, description);

    const logHeader = document.createElement("div");
    logHeader.className = "settings-connection-error-log-header";
    const logTitle = document.createElement("strong");
    logTitle.textContent = messages.connectionErrorLog;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "settings-command-button settings-command-button--secondary";
    setCopyButtonLabel(copy, messages.connectionCopyDetails);
    const report = diagnosticText(hostId, item);
    copy.addEventListener("click", () => {
      copyDiagnosticsToClipboard(document, copy, report, messages, messages.connectionCopyDetails);
    });
    logHeader.append(logTitle, copy);
    const log = document.createElement("pre");
    log.className = "settings-connection-stderr";
    log.textContent = report;

    const actions = document.createElement("div");
    actions.className = "settings-connection-error-actions";
    const issue = document.createElement("a");
    issue.className = "settings-command-button settings-command-button--secondary";
    issue.href = CODEXHOST_GITHUB_ISSUES_NEW_URL;
    issue.target = "_blank";
    issue.rel = "noopener noreferrer";
    issue.append(messages.connectionOpenIssue, createRendererSettingsIcon("external-link", 14));
    actions.append(issue);
    const issueNote = document.createElement("p");
    issueNote.className = "settings-connection-issue-note";
    issueNote.textContent = messages.connectionIssueDescription;
    body.append(summary);
    if (
      authPanelElement &&
      (needsLogin || needsConfiguration || item.error.code === "credentialAccessRequired")
    ) {
      body.append(authPanelElement);
    }
    body.append(logHeader, log, actions, issueNote);
  } else {
    const status = document.createElement("div");
    status.className = "settings-connection-state-summary";
    const title = document.createElement("strong");
    title.textContent = connectionStatusLabel(item.availability, messages);
    const description = document.createElement("p");
    description.textContent =
      item.availability === "updating"
        ? messages.harnessVersionUpdating
        : item.availability === "ready"
          ? messages.connectionReadyDescription
          : messages.connectionUnavailableDescription;
    status.append(title, description);
    if (!item.agentSnapshot || item.availability !== "ready") body.append(status);
    if (authPanelElement && item.agentSnapshot?.availability === "ready") {
      body.append(authPanelElement);
    }
    if (item.openWebUi) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "settings-command-button settings-command-button--secondary";
      open.dataset.connectionAction = "open-web-ui";
      open.append(
        messages.connectionOpenHarnessWeb,
        createRendererSettingsIcon("external-link", 14),
      );
      open.addEventListener("click", () => {
        if (open.disabled) return;
        open.disabled = true;
        void item
          .openWebUi?.()
          .catch(() => undefined)
          .finally(() => {
            open.disabled = false;
          });
      });
      body.append(open);
      if (item.agentSnapshot?.agent === "deepseek-harness") {
        const hint = document.createElement("p");
        hint.className = "settings-connection-compatibility";
        hint.textContent = messages.dshWebProviderHint;
        body.append(hint);
      }
    }
  }

  const launchControls = appendHarnessLaunchControls(
    body,
    messages,
    item,
    hostId,
    diagnostics,
    existingLaunchControls,
    compatibility ?? null,
  );
  inspector.append(body);
  return launchControls;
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

// Lets another surface ask Connections to focus an Agent row on next mount.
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
      let renderedInspector: { signature: string; versionElement: HTMLElement | null } | null =
        null;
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
        connectionsCache.boundConnectionsProbeDiagnostics(diagnostics),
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

      const tableHeader = document.createElement("div");
      tableHeader.className = "settings-connection-table-header";
      tableHeader.setAttribute("role", "row");
      const componentHeading = document.createElement("span");
      componentHeading.textContent = messages.connectionComponent;
      componentHeading.setAttribute("role", "columnheader");
      const statusHeading = document.createElement("span");
      statusHeading.textContent = messages.connectionStatus;
      statusHeading.setAttribute("role", "columnheader");
      const actionHeading = document.createElement("span");
      actionHeading.setAttribute("aria-hidden", "true");
      tableHeader.append(componentHeading, statusHeading, actionHeading);

      const rows = document.createElement("div");
      rows.className = "settings-connection-rows";
      rows.id = panelId;
      rows.setAttribute("role", "rowgroup");
      list.append(hostHeader, updateControls.result, tableHeader, rows);

      const inspector = document.createElement("aside");
      inspector.className = "settings-connection-inspector";
      inspector.setAttribute("aria-live", "polite");
      layout.append(list, inspector);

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
      let deferredFocusAgent: string | null = null;
      const seenMoreErrorKeys = new Set<string>();
      const emptyGroupDivider = createGroupDivider(document);
      const groupDisclosure = createGroupDisclosureToggle(document, morePanelId, () => {
        moreOpen = !moreOpen;
        render(latestSnapshot);
      });
      const moreHint = createGroupMoreHint(document, messages);
      const moreZone = document.createElement("div");
      moreZone.className = "settings-connection-group-more";
      moreZone.id = morePanelId;
      moreZone.setAttribute("role", "presentation");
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
          draggingAgent = null;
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
        invalidateDelegationCatalogCache(document);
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
            invalidateDelegationCatalogCache(document);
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
        const restoreSwitchFocus =
          inspectorSwitchKey === key && root?.activeElement === inspectorSwitch?.input;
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
                  onAuthChanged: () => {
                    clearAccountsPageSnapshot(document);
                    invalidateDelegationCatalogCache(document, parsedHarnessId.data);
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
        inspectorSwitch = item.enablement
          ? ((inspectorSwitchKey === key ? inspectorSwitch : null) ??
            createConnectionEnablementSwitch(document, messages, context.signal))
          : null;
        inspectorSwitchKey = key;
        if (inspectorSwitch && item.enablement) inspectorSwitch.update(item.name, item.enablement);
        const controls = renderConnectionInspector(
          document,
          inspector,
          item,
          hostId,
          messages,
          currentDiagnostics,
          existing,
          authPanelElement,
          runRefresh,
          codexVersionPanel,
          () => {
            if (currentDiagnostics?.refreshCodex) {
              codexVersionPanel?.invalidate();
              invalidateDelegationCatalogCache(document, "codex");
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
        if (restoreSwitchFocus) inspectorSwitch?.input.focus();
        if (versionElement) inspector.append(versionElement);
        renderedInspector = { signature, versionElement };
      };

      const render = (input: RendererConnectionSnapshot | null): void => {
        const snapshot = connectionsCache.resolveConnectionsSnapshot(document, input);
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
          draggingAgent = null;
        }
        const syncStatus = groupPreference().syncStatus();
        const groupUnsupported = selectedHost.directoryUnsupported === true;
        groupDisabled = groupUnsupported || syncStatus === "loading" || syncStatus === "saving";
        if (groupDisabled && draggingAgent) {
          draggingAgent = null;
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
          if (userInitiated) deferredFocusAgent = null;
          if (draft && moreKeys.has(item.key) && !moreOpen) {
            moreOpen = true;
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
            draggingAgent = agent;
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
            draggingAgent = null;
            const movedRow = currentHostRows.get(movedAgent)?.element;
            if (movedRow) movedRow.dataset.connectionDragging = "false";
            clearDropIndicators();
            groupPreference().moveAgent(movedAgent, section, beforeAgent, currentCatalog);
          },
          onDragEnd() {
            draggingAgent = null;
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
          moreZone.hidden = currentMoreEntries.length > 0 && !moreOpen;
          nextRowChildren.push(moreZone);

          resetButton.disabled = groupDisabled;
          nextRowChildren.push(resetButton);
        }

        for (const item of items.filter(({ availability }) => availability === "disabled")) {
          activeKeys.add(item.key);
          const view = ensureRowView(item.key, false);
          view.update(item, item.key === selectedItemKey, () => selectItem(item, true), null);
          nextRowChildren.push(view.element);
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

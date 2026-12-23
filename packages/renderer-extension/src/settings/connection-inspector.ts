import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";

import {
  connectionStatusLabel,
  connectionStatusTone,
  createConnectionIdentityIcon,
  type ConnectionListItem,
} from "./connection-row.js";
import {
  CODEX_OFFICIAL_WEBSITE_URL,
  renderCodexInspectorBody,
  type CodexEngineVersionPanel,
} from "./codex-engine-panel.js";
import type { RendererConnectionDiagnostics } from "./connections-page.js";
import { createHarnessInstallationPanel } from "./harness-installation-panel.js";
import {
  createHarnessLaunchControls,
  type HarnessLaunchControls,
} from "./harness-launch-controls.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export const CODEXHOST_GITHUB_ISSUES_NEW_URL =
  "https://github.com/BytePioneer-AI/codex-host/issues/new";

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

export function copyDiagnosticsToClipboard(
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

function resolveInspectorVersion(item: ConnectionListItem): string | null {
  const raw = (
    item.codexSnapshot?.status?.version ??
    item.version?.state?.currentVersion ??
    ""
  ).trim();
  if (!raw || raw === "—") return null;
  return /^\d/.test(raw) ? `v${raw}` : raw;
}

export function updateInspectorVersionBadge(
  badge: HTMLElement | null | undefined,
  item: ConnectionListItem,
): void {
  if (!badge) return;
  const versionText = resolveInspectorVersion(item);
  badge.hidden = versionText === null;
  const nextText = versionText ?? "";
  if (badge.textContent !== nextText) {
    badge.textContent = nextText;
  }
}

function parentAcrossShadow(element: HTMLElement): HTMLElement | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode?.();
  if (root && typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
    return root.host instanceof HTMLElement ? root.host : null;
  }
  const host = (root as { host?: unknown } | undefined)?.host;
  return host && typeof (host as HTMLElement).scrollTop === "number" ? (host as HTMLElement) : null;
}

/** Captures the active scrollable ancestor (crossing Shadow DOM boundaries) to restore mobile list scroll. */
export function captureListScrollPosition(list: HTMLElement): {
  element: HTMLElement;
  scrollTop: number;
} {
  let firstScrollable: HTMLElement | null = null;
  let current: HTMLElement | null = list;
  const visited = new Set<HTMLElement>();
  while (current && !visited.has(current)) {
    visited.add(current);
    if (typeof current.scrollTop === "number" && current.scrollTop > 0) {
      return { element: current, scrollTop: current.scrollTop };
    }
    if (
      !firstScrollable &&
      typeof current.scrollHeight === "number" &&
      typeof current.clientHeight === "number" &&
      current.scrollHeight > current.clientHeight + 1
    ) {
      const view = current.ownerDocument?.defaultView;
      const overflowY =
        typeof view?.getComputedStyle === "function"
          ? view.getComputedStyle(current).overflowY
          : "";
      if (!overflowY || overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        firstScrollable = current;
      }
    }
    current = parentAcrossShadow(current);
  }
  const scrollingElement = (
    list.ownerDocument as Document & { scrollingElement?: HTMLElement | null }
  )?.scrollingElement;
  if (scrollingElement && !visited.has(scrollingElement)) {
    if (typeof scrollingElement.scrollTop === "number" && scrollingElement.scrollTop > 0) {
      return { element: scrollingElement, scrollTop: scrollingElement.scrollTop };
    }
    if (!firstScrollable && scrollingElement.scrollHeight > scrollingElement.clientHeight + 1) {
      firstScrollable = scrollingElement;
    }
  }
  const target = firstScrollable ?? list;
  return {
    element: target,
    scrollTop: typeof target.scrollTop === "number" ? target.scrollTop : 0,
  };
}

function createInspectorHeader(
  document: Document,
  item: ConnectionListItem,
  messages: RendererSettingsMessages,
): { header: HTMLElement; versionBadge: HTMLElement } {
  const header = document.createElement("header");
  header.className = "settings-connection-inspector__header";
  const identity = document.createElement("div");
  identity.className = "settings-connection-inspector__identity";
  const title = document.createElement("strong");
  title.textContent = item.name;
  const versionBadge = document.createElement("span");
  versionBadge.className = "settings-connection-inspector__version";
  versionBadge.dataset.connectionInspectorVersion = "true";
  updateInspectorVersionBadge(versionBadge, item);
  identity.append(createConnectionIdentityIcon(document, item, 20), title, versionBadge);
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
  return { header, versionBadge };
}

export function shouldMountHarnessAuthPanel(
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

export function inspectorRenderSignature(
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

export function renderConnectionInspector(
  document: Document,
  inspector: HTMLElement,
  item: ConnectionListItem,
  hostId: string,
  messages: RendererSettingsMessages,
  diagnostics: RendererConnectionDiagnostics | null,
  existingLaunchControls: HarnessLaunchControls | null,
  authPanelElement: HTMLElement | null,
  refresh: () => void,
  mobileBackButton: HTMLButtonElement,
  codexVersionPanel?: CodexEngineVersionPanel,
  refreshCodex?: () => void,
  enablementElement?: HTMLElement,
): { launchControls: HarnessLaunchControls | null; versionBadge: HTMLElement } {
  const { header, versionBadge } = createInspectorHeader(document, item, messages);
  inspector.replaceChildren(mobileBackButton, header);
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
    return { launchControls: null, versionBadge };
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
    return { launchControls: null, versionBadge };
  }
  if (item.installError) {
    const error = document.createElement("div");
    error.className = "settings-connection-error-summary";
    error.setAttribute("role", "alert");
    error.textContent = item.installError;
    body.append(error);
  }
  const notice = item.agentSnapshot?.plugin?.notice;
  if (notice) {
    const compatibility = document.createElement("p");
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
    }
  }

  let launchControls: HarnessLaunchControls | null = null;
  const agent = item.agentSnapshot?.agent;
  const getLaunchSettings = diagnostics?.getLaunchSettings?.bind(diagnostics);
  const setLaunchSettings = diagnostics?.setLaunchSettings?.bind(diagnostics);
  if (
    hostId === "local" &&
    agent &&
    item.agentSnapshot?.plugin?.launchCommand &&
    getLaunchSettings &&
    setLaunchSettings
  ) {
    launchControls =
      existingLaunchControls ??
      createHarnessLaunchControls(document, messages, agent, {
        get: (id = agent) => getLaunchSettings(hostId, id),
        set: (path) => setLaunchSettings(hostId, agent, path),
      });
    body.append(launchControls.element);
  }
  inspector.append(body);
  return { launchControls, versionBadge };
}

import type {
  CodexEngineInstallChannel,
  CodexEngineSource,
  CodexInstallationReasonCode,
  CodexInstallationState,
  CodexStatusResult,
  HarnessInstallationState,
} from "@codexhost/shared-contracts";
import {
  CLI_INSTALLATION_CACHE_TTL_MS,
  type CachedCodexInstallation,
} from "./cli-installation-cache.js";
import type {
  RendererConnectionCodexSnapshot,
  RendererConnectionDiagnostics,
} from "./connections-page.js";
import type { HarnessVersionPanel } from "./harness-version-panel.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export const CODEX_OFFICIAL_WEBSITE_URL = "https://developers.openai.com/codex";

export type CodexEngineSessionStatus =
  "checking" | "installing" | "updating" | "idle" | "updated" | "failed" | "unsupported";

export interface CodexEngineVersionPanel extends HarnessVersionPanel {
  readonly codexState: CodexInstallationState | undefined;
  readonly statusKind: CodexEngineSessionStatus;
  readonly installing: boolean;
  readonly actionError: string | null;
  check(options?: { readonly force?: boolean }): Promise<void>;
  invalidate(): void;
  install(): Promise<boolean>;
}

interface CodexEngineSession {
  readonly codexState: CodexInstallationState | undefined;
  readonly statusKind: CodexEngineSessionStatus;
  readonly updating: boolean;
  readonly installing: boolean;
  readonly actionError: string | null;
  readonly actionErrorDetail: string | null;
  prepareMount(): boolean;
  invalidate(): void;
  check(options?: { readonly force?: boolean }): Promise<void>;
  install(): Promise<boolean>;
  update(): Promise<boolean>;
  subscribe(listener: (pageChange: boolean) => void): () => void;
}

interface CodexEngineSessionOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly readCached?: () => CachedCodexInstallation | undefined;
  readonly onStateChange?: (state: CodexInstallationState, checkedAt: number) => void;
  readonly onInvalidate?: () => void;
}

function isUnsupportedCodexError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === -32601 || error.code === -32078)
  );
}

function codexSourceLabel(
  source: CodexEngineSource,
  installChannel: CodexEngineInstallChannel,
  messages: RendererSettingsMessages,
): string {
  if (source === "desktop") return messages.codexEngine.sourceDesktop;
  if (source === "cli") {
    if (installChannel === "npm") return messages.codexEngine.sourceCliNpm;
    if (installChannel === "homebrew") return messages.codexEngine.sourceCliHomebrew;
    return messages.codexEngine.sourceCliOther;
  }
  return messages.codexEngine.sourceNone;
}

function localizedCodexReason(
  reasonCode: CodexInstallationReasonCode | undefined,
  fallback: string | undefined,
  messages: RendererSettingsMessages,
  errorReason?: CodexInstallationState["errorReason"],
): string | null {
  if (!reasonCode || reasonCode === "ok") return null;
  if (reasonCode === "activeWork") return messages.codexEngine.activeWorkBlocked;
  if (reasonCode === "desktopBundled") return messages.codexEngine.desktopManagedNote;
  if (reasonCode === "npmUnavailable") return messages.codexEngine.npmUnavailable;
  if (reasonCode === "manualChannel") return messages.codexEngine.otherManualNote;
  if (reasonCode === "failed") {
    return errorReason === "timeout"
      ? messages.harnessVersionErrorTimeout
      : errorReason === "command_failed"
        ? messages.harnessVersionErrorCommandFailed
        : errorReason === "not_installed"
          ? messages.harnessVersionErrorNotInstalled
          : errorReason === "version_unconfirmed"
            ? messages.harnessVersionErrorVersionUnconfirmed
            : (fallback ?? messages.harnessVersionFailed);
  }
  return fallback ?? null;
}

function toHarnessInstallationState(
  state: CodexInstallationState | undefined,
): HarnessInstallationState | undefined {
  if (!state || state.status.status === "notInstalled") return undefined;
  const autoUpdatable = state.source === "cli" && state.installChannel === "npm" && state.canUpdate;
  return {
    currentVersion: state.currentVersion ?? "—",
    latestVersion: state.latestVersion,
    ...(state.latestVersionKind ? { latestVersionKind: state.latestVersionKind } : {}),
    updateAvailable: state.updateAvailable,
    canUpdate: autoUpdatable,
    versionKind: state.source === "desktop" ? "application" : "cli",
  };
}

function createCodexEngineSession(
  client: {
    run(action: "check" | "install" | "update"): Promise<CodexInstallationState>;
  },
  messages: RendererSettingsMessages,
  options?: CodexEngineSessionOptions,
): CodexEngineSession {
  let codexState: CodexInstallationState | undefined;
  let checkedAt: number | null = null;
  let statusKind: CodexEngineSessionStatus = "checking";
  let actionError: string | null = null;
  let actionErrorDetail: string | null = null;
  let checkPromise: Promise<void> | null = null;
  let mutationPromise: Promise<boolean> | null = null;
  let checkGeneration = 0;
  const listeners = new Set<(pageChange: boolean) => void>();
  const ttlMs = options?.ttlMs ?? CLI_INSTALLATION_CACHE_TTL_MS;
  const now = options?.now ?? (() => Date.now());

  const notify = (pageChange: boolean): void => {
    for (const listener of [...listeners]) listener(pageChange);
  };

  const invalidate = (): void => {
    checkGeneration += 1;
    checkedAt = null;
    checkPromise = null;
    options?.onInvalidate?.();
  };

  const check = (checkOptions?: { readonly force?: boolean }): Promise<void> => {
    if (mutationPromise) return Promise.resolve();
    const force = checkOptions?.force === true;
    if (checkPromise && !force) return checkPromise;
    if (force) {
      checkGeneration += 1;
      checkedAt = null;
      checkPromise = null;
      options?.onInvalidate?.();
    }
    const generation = checkGeneration;
    statusKind = "checking";
    notify(false);
    let settled = false;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const result = await client.run("check");
        if (mutationPromise || generation !== checkGeneration) return;
        codexState = result;
        checkedAt = now();
        statusKind = "idle";
        actionError = null;
        actionErrorDetail = null;
        options?.onStateChange?.(result, checkedAt);
      } catch (error) {
        if (mutationPromise || generation !== checkGeneration) return;
        checkedAt = null;
        statusKind = isUnsupportedCodexError(error) ? "unsupported" : "failed";
        if (codexState) codexState = { ...codexState, canUpdate: false };
      } finally {
        settled = true;
        if (checkPromise === run) checkPromise = null;
        if (!mutationPromise && generation === checkGeneration) notify(true);
      }
    })();
    if (!settled) checkPromise = run;
    return run;
  };

  const install = (): Promise<boolean> => {
    if (mutationPromise) return mutationPromise;
    mutationPromise = (async () => {
      actionError = null;
      actionErrorDetail = null;
      statusKind = "installing";
      notify(true);
      try {
        const result = await client.run("install");
        codexState = result;
        checkedAt = now();
        options?.onStateChange?.(result, checkedAt);
        if (result.reasonCode && result.reasonCode !== "ok") {
          actionError = localizedCodexReason(
            result.reasonCode,
            result.message,
            messages,
            result.errorReason,
          );
          actionErrorDetail = result.reasonCode === "failed" ? (result.errorDetail ?? null) : null;
          statusKind = "failed";
          return false;
        }
        statusKind = "idle";
        return result.status.executablePath !== null;
      } catch (error) {
        checkedAt = null;
        options?.onInvalidate?.();
        statusKind = isUnsupportedCodexError(error) ? "unsupported" : "failed";
        actionError =
          error instanceof Error && error.message.trim()
            ? error.message
            : messages.harnessVersionFailed;
        actionErrorDetail = null;
        return false;
      } finally {
        mutationPromise = null;
        notify(true);
      }
    })();
    return mutationPromise;
  };

  const update = (): Promise<boolean> => {
    if (mutationPromise) return mutationPromise;
    mutationPromise = (async () => {
      if (checkPromise) await checkPromise;
      const projected = toHarnessInstallationState(codexState);
      if (statusKind === "unsupported" || !projected?.canUpdate || !projected.updateAvailable) {
        return false;
      }
      actionError = null;
      actionErrorDetail = null;
      statusKind = "updating";
      notify(true);
      try {
        const result = await client.run("update");
        codexState = result;
        checkedAt = now();
        options?.onStateChange?.(result, checkedAt);
        if (result.reasonCode && result.reasonCode !== "ok") {
          actionError = localizedCodexReason(
            result.reasonCode,
            result.message,
            messages,
            result.errorReason,
          );
          actionErrorDetail = result.reasonCode === "failed" ? (result.errorDetail ?? null) : null;
          statusKind = "failed";
          return false;
        }
        statusKind = result.updateAvailable ? "failed" : "updated";
        return !result.updateAvailable;
      } catch (error) {
        checkedAt = null;
        options?.onInvalidate?.();
        statusKind = isUnsupportedCodexError(error) ? "unsupported" : "failed";
        actionError =
          error instanceof Error && error.message.trim()
            ? error.message
            : messages.harnessVersionFailed;
        actionErrorDetail = null;
        if (codexState) codexState = { ...codexState, canUpdate: false };
        return false;
      } finally {
        mutationPromise = null;
        notify(true);
      }
    })();
    return mutationPromise;
  };

  return {
    get codexState() {
      return codexState;
    },
    get statusKind() {
      return statusKind;
    },
    get updating() {
      return statusKind === "updating";
    },
    get installing() {
      return statusKind === "installing";
    },
    get actionError() {
      return actionError;
    },
    get actionErrorDetail() {
      return actionErrorDetail;
    },
    prepareMount() {
      if (mutationPromise || checkPromise) return false;
      const current = now();
      const cached = options?.readCached?.();
      if (
        cached &&
        current - cached.checkedAt < ttlMs &&
        (checkedAt === null || cached.checkedAt > checkedAt || statusKind === "failed")
      ) {
        codexState = cached.state;
        checkedAt = cached.checkedAt;
        statusKind = "idle";
        actionError = null;
        actionErrorDetail = null;
        return false;
      }
      if (
        codexState !== undefined &&
        checkedAt !== null &&
        statusKind !== "failed" &&
        statusKind !== "unsupported" &&
        current - checkedAt < ttlMs
      ) {
        if (statusKind === "updated") statusKind = "idle";
        return false;
      }
      statusKind = "checking";
      return true;
    },
    invalidate,
    check,
    install,
    update,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createCopyableCommandBlock(
  document: Document,
  terminal: string,
  command: string,
  messages: RendererSettingsMessages,
  copy: (button: HTMLButtonElement, command: string, label: string) => void,
  primaryAction?: HTMLButtonElement,
): HTMLElement {
  const block = document.createElement("div");
  block.className = "settings-harness-installation-command";
  const label = document.createElement("strong");
  label.textContent = terminal;
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = command;
  pre.append(code);
  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "settings-command-button settings-command-button--secondary";
  copyButton.dataset.connectionAction = "copy-codex-command";
  const copyLabel = messages.codexEngine.copyCommand;
  copyButton.setAttribute("aria-label", `${copyLabel}: ${terminal}`);
  copyButton.append(createRendererSettingsIcon("copy", 16), copyLabel);
  copyButton.addEventListener("click", () => copy(copyButton, command, copyLabel));
  const actions = document.createElement("div");
  actions.className = "settings-harness-installation-actions";
  if (primaryAction) actions.append(primaryAction);
  actions.append(copyButton);
  block.append(label, pre, actions);
  return block;
}

const sessionStores = new WeakMap<RendererConnectionDiagnostics, Map<string, CodexEngineSession>>();

function getSessionStore(
  diagnostics: RendererConnectionDiagnostics,
): Map<string, CodexEngineSession> {
  let store = sessionStores.get(diagnostics);
  if (!store) {
    store = new Map();
    sessionStores.set(diagnostics, store);
  }
  return store;
}

export function createCodexEngineVersions(
  document: Document,
  messages: RendererSettingsMessages,
  signal: AbortSignal,
  diagnostics: RendererConnectionDiagnostics | null,
  onChange: () => void,
  copy: (button: HTMLButtonElement, command: string, label: string) => void,
): {
  get(hostId: string, codex: RendererConnectionCodexSnapshot): CodexEngineVersionPanel | undefined;
  isUpdating(hostId: string): boolean;
  isInstalling(hostId: string): boolean;
  invalidateAll(): void;
} {
  const panels = new Map<string, CodexEngineVersionPanel>();
  const needsRecheck = new Set<string>();
  const sessions = diagnostics ? getSessionStore(diagnostics) : null;
  const runCodexInstallation = diagnostics?.codexInstallation?.bind(diagnostics);
  const refreshCodex = diagnostics?.refreshCodex?.bind(diagnostics);

  return {
    isUpdating(hostId) {
      return Boolean(sessions?.get(hostId)?.updating);
    },
    isInstalling(hostId) {
      return Boolean(sessions?.get(hostId)?.installing);
    },
    invalidateAll() {
      if (!sessions) return;
      for (const session of sessions.values()) {
        session.invalidate();
      }
      for (const hostId of panels.keys()) {
        needsRecheck.add(hostId);
      }
    },
    get(hostId, codex) {
      if (!runCodexInstallation || codex.legacyFallback || signal.aborted) return undefined;
      let panel = panels.get(hostId);
      if (panel) {
        if (needsRecheck.delete(hostId)) {
          const session = sessions?.get(hostId);
          if (session) void session.check({ force: true });
        }
        return panel;
      }

      let session = sessions?.get(hostId);
      if (!session) {
        session = createCodexEngineSession(
          { run: (action) => runCodexInstallation(hostId, action) },
          messages,
          hostId === "local"
            ? {
                readCached: () => diagnostics?.installationCache?.getCodex(),
                onStateChange: (state, checkedAt) => {
                  diagnostics?.installationCache?.setCodex(state, { checkedAt });
                },
                onInvalidate: () => {
                  diagnostics?.installationCache?.invalidateCodex();
                },
              }
            : undefined,
        );
        sessions?.set(hostId, session);
      }
      const shouldScheduleCheck = session.prepareMount();

      const card = document.createElement("section");
      card.className = "settings-harness-version";
      card.dataset.harnessVersion = "codex";

      const heading = document.createElement("strong");
      const values = document.createElement("div");
      values.className = "settings-harness-version__values";
      const current = document.createElement("span");
      const latest = document.createElement("span");
      values.append(current, latest);

      const statusText = document.createElement("p");
      statusText.setAttribute("role", "status");

      const errorDetailText = document.createElement("p");
      errorDetailText.className = "settings-harness-version__error-detail";
      errorDetailText.hidden = true;

      const actions = document.createElement("div");
      actions.className = "settings-connection-error-actions";

      const updateButton = document.createElement("button");
      updateButton.type = "button";
      updateButton.className = "settings-command-button settings-command-button--secondary";
      updateButton.dataset.harnessVersionAction = "update";
      updateButton.addEventListener("click", () => {
        if (!updateButton.disabled) void session.update();
      });

      const recheckButton = document.createElement("button");
      recheckButton.type = "button";
      recheckButton.className = "settings-command-button settings-command-button--secondary";
      recheckButton.dataset.codexAction = "recheck";
      recheckButton.addEventListener("click", () => {
        if (recheckButton.disabled) return;
        recheckButton.disabled = true;
        recheckButton.textContent = messages.codexEngine.rechecking;
        session.invalidate();
        void (refreshCodex ? refreshCodex(hostId) : Promise.resolve())
          .catch(() => undefined)
          .then(() => session.check({ force: true }));
      });

      const manualContainer = document.createElement("div");
      manualContainer.className = "settings-harness-installation";

      const note = document.createElement("p");
      note.className = "settings-connection-issue-note";

      card.append(heading, values, statusText, errorDetailText, actions, manualContainer, note);

      const renderCard = (): void => {
        const state = session.codexState;
        const kind = session.statusKind;
        const busy = kind === "checking" || kind === "updating" || kind === "installing";
        const isNotInstalled = state?.status.status === "notInstalled";
        card.hidden = Boolean(isNotInstalled);
        if (card.hidden) return;

        const isDesktop = state?.source === "desktop";
        const isHomebrew = state?.source === "cli" && state.installChannel === "homebrew";
        const isNpmCli = state?.source === "cli" && state.installChannel === "npm";
        const latestLabel = !state
          ? "—"
          : state.latestVersionKind === "unknown" || state.latestVersion === "Unknown"
            ? messages.harnessVersion.unknown
            : state.latestVersion;

        heading.textContent = isDesktop
          ? messages.codexEngine.desktopVersionCardTitle
          : messages.codexEngine.versionCardTitle;
        current.textContent = `${messages.codexEngine.currentVersionLabel}: ${state?.currentVersion ?? "—"}`;
        latest.textContent = `${messages.codexEngine.latestVersionLabel}: ${latestLabel}`;

        if (kind === "checking") {
          statusText.textContent = messages.harnessVersionChecking;
        } else if (kind === "updating") {
          statusText.textContent = messages.codexEngine.updating;
        } else if (kind === "unsupported") {
          statusText.textContent = messages.harnessVersionUnsupported;
        } else if (kind === "failed") {
          statusText.textContent = session.actionError ?? messages.harnessVersionFailed;
        } else if (kind === "updated") {
          statusText.textContent = messages.codexEngine.updated;
        } else if (isHomebrew) {
          statusText.textContent = messages.codexEngine.homebrewManualNote;
        } else if (state && !state.canUpdate) {
          statusText.textContent = messages.codexEngine.otherManualNote;
        } else {
          statusText.textContent = "";
        }
        statusText.hidden = statusText.textContent.length === 0;
        if (kind === "failed" && session.actionErrorDetail) {
          errorDetailText.textContent = session.actionErrorDetail;
          errorDetailText.hidden = false;
        } else {
          errorDetailText.textContent = "";
          errorDetailText.hidden = true;
        }

        const nextActions: HTMLElement[] = [];
        if (isNpmCli && state?.canUpdate) {
          updateButton.disabled = busy || signal.aborted || !state.updateAvailable;
          updateButton.textContent =
            kind === "updating"
              ? messages.codexEngine.updating
              : state.latestVersion !== "Unknown" && !state.updateAvailable
                ? messages.codexEngine.upToDate
                : messages.codexEngine.updateAction;
          nextActions.push(updateButton);
        }
        recheckButton.disabled = busy || signal.aborted;
        recheckButton.textContent = busy
          ? messages.codexEngine.rechecking
          : messages.codexEngine.recheck;
        nextActions.push(recheckButton);
        actions.replaceChildren(...nextActions);

        const nextManual: HTMLElement[] = [];
        if (isHomebrew) {
          nextManual.push(
            createCopyableCommandBlock(
              document,
              messages.codexEngine.homebrewUpdateTerminal,
              "brew upgrade --cask codex",
              messages,
              copy,
            ),
          );
        } else if (isNpmCli && (state?.updateAvailable || kind === "failed")) {
          nextManual.push(
            createCopyableCommandBlock(
              document,
              messages.codexEngine.npmUpdateTerminal,
              state?.manualUpdateCommand ?? "npm install -g @openai/codex@latest",
              messages,
              copy,
            ),
          );
        } else if (state?.source === "cli" && state.installChannel === "other") {
          nextManual.push(
            createCopyableCommandBlock(
              document,
              messages.codexEngine.npmUpdateTerminal,
              "npm install -g @openai/codex@latest",
              messages,
              copy,
            ),
          );
        }
        manualContainer.replaceChildren(...nextManual);
        manualContainer.hidden = nextManual.length === 0;

        note.textContent = isDesktop
          ? messages.codexEngine.desktopManagedNote
          : messages.codexEngine.versionNote;
      };

      const unsubscribe = session.subscribe((pageChange) => {
        if (signal.aborted) return;
        renderCard();
        if (pageChange) onChange();
      });

      const owner = document.defaultView;
      let checkFrame: number | null = null;
      let checkTimer: number | null = null;
      signal.addEventListener(
        "abort",
        () => {
          unsubscribe();
          if (checkFrame !== null) owner?.cancelAnimationFrame(checkFrame);
          if (checkTimer !== null) owner?.clearTimeout(checkTimer);
          renderCard();
        },
        { once: true },
      );

      renderCard();

      if (shouldScheduleCheck && !signal.aborted) {
        if (owner?.requestAnimationFrame) {
          checkFrame = owner.requestAnimationFrame(() => {
            checkFrame = null;
            if (signal.aborted || session.statusKind !== "checking") return;
            checkTimer = owner.setTimeout(() => {
              checkTimer = null;
              if (!signal.aborted && session.statusKind === "checking") void session.check();
            }, 0);
          });
        } else {
          void session.check();
        }
      }

      panel = {
        element: card,
        get state() {
          return toHarnessInstallationState(session.codexState);
        },
        get codexState() {
          return session.codexState;
        },
        get statusKind() {
          return session.statusKind;
        },
        get updating() {
          return session.updating;
        },
        get installing() {
          return session.installing;
        },
        get actionError() {
          return session.actionError;
        },
        check: (checkOptions) => session.check(checkOptions),
        invalidate: () => session.invalidate(),
        install: () => session.install(),
        update: () => session.update(),
      };
      panels.set(hostId, panel);
      return panel;
    },
  };
}

export function renderCodexInspectorBody(input: {
  document: Document;
  body: HTMLElement;
  hostId: string;
  codex: RendererConnectionCodexSnapshot;
  versionPanel?: CodexEngineVersionPanel;
  messages: RendererSettingsMessages;
  copy: (button: HTMLButtonElement, command: string, label: string) => void;
  onRecheck: () => void;
  onInstall?: () => void;
}): void {
  const { document, body, hostId, codex, versionPanel, messages, copy, onRecheck, onInstall } =
    input;
  const status: CodexStatusResult | null = codex.status ?? versionPanel?.codexState?.status ?? null;
  const codexState = versionPanel?.codexState;
  const busy =
    codex.availability === "checking" ||
    Boolean(versionPanel?.installing) ||
    Boolean(versionPanel?.updating);

  if (versionPanel?.actionError) {
    const alert = document.createElement("div");
    alert.className = "settings-connection-error-summary";
    alert.setAttribute("role", "alert");
    alert.textContent = versionPanel.actionError;
    body.append(alert);
  }

  if (codex.legacyFallback) {
    const note = document.createElement("p");
    note.className = "settings-connection-compatibility";
    note.textContent = messages.codexEngine.legacyReadOnlyNote;
    body.append(note);
  }

  if (status) {
    const meta = document.createElement("dl");
    meta.className = "settings-codex-meta";
    const addRow = (termText: string, valueText: string, mono = false): void => {
      const row = document.createElement("div");
      row.className = "settings-codex-meta__row";
      const dt = document.createElement("dt");
      dt.textContent = termText;
      const dd = document.createElement("dd");
      if (mono) {
        const code = document.createElement("code");
        code.textContent = valueText;
        dd.append(code);
      } else {
        dd.textContent = valueText;
      }
      row.append(dt, dd);
      meta.append(row);
    };

    addRow(
      messages.codexEngine.sourceLabel,
      codexSourceLabel(status.source, status.installChannel, messages),
    );
    const executableDisplay =
      status.executablePath ?? status.rejectedCandidate?.executablePath ?? "—";
    addRow(messages.codexEngine.executableLabel, executableDisplay, executableDisplay !== "—");
    const versionCardVisible =
      Boolean(versionPanel) && !codex.legacyFallback && status.status !== "notInstalled";
    if (!versionCardVisible) {
      const currentVersionDisplay = status.version ?? status.rejectedCandidate?.version ?? "—";
      addRow(messages.codexEngine.currentVersionLabel, currentVersionDisplay, false);
      if (codexState) {
        const latestDisplay =
          codexState.latestVersionKind === "unknown" || codexState.latestVersion === "Unknown"
            ? messages.harnessVersion.unknown
            : codexState.latestVersion;
        addRow(messages.codexEngine.latestVersionLabel, latestDisplay, false);
      }
    }
    body.append(meta);
  }

  if (status?.status === "outdated") {
    const summary = document.createElement("div");
    summary.className = "settings-connection-error-summary";
    const title = document.createElement("strong");
    title.textContent = messages.codexEngine.outdatedTitle;
    const desc = document.createElement("p");
    const detected = status.rejectedCandidate?.version ?? status.version ?? "—";
    desc.textContent = messages.codexEngine.outdatedDescription
      .replace("{version}", detected)
      .replace("{minimum}", status.minimumVersion);
    summary.append(title, desc);
    body.append(summary);
  } else if (
    status?.status === "authenticationRequired" ||
    codex.error?.code === "authenticationRequired"
  ) {
    const summary = document.createElement("div");
    summary.className = "settings-connection-error-summary";
    const title = document.createElement("strong");
    title.textContent = messages.codexEngine.authRequiredTitle;
    const desc = document.createElement("p");
    desc.textContent = messages.codexEngine.authRequiredDescription;
    summary.append(title, desc);
    body.append(
      summary,
      createCopyableCommandBlock(
        document,
        messages.codexEngine.loginTerminal,
        "codex login",
        messages,
        copy,
      ),
    );
  } else if (status?.status === "notInstalled" || codex.availability === "notInstalled") {
    const installSection = document.createElement("div");
    installSection.className = "settings-harness-installation";

    const intro = document.createElement("p");
    intro.textContent = messages.codexEngine.notInstalledDescription;
    installSection.append(intro);

    if (hostId !== "local") {
      const remoteNote = document.createElement("p");
      remoteNote.textContent =
        messages.locale === "zh-CN"
          ? "将在当前选中的远程 Host 上执行安装与检测。"
          : "Installs and checks on the selected remote Host.";
      installSection.append(remoteNote);
    }

    const canAutoInstall =
      !codex.legacyFallback && Boolean(onInstall) && (codexState ? codexState.canInstall : true);

    const actionRow = document.createElement("div");
    actionRow.className = "settings-harness-installation-actions";
    if (!codex.legacyFallback && onInstall) {
      const installButton = document.createElement("button");
      installButton.type = "button";
      installButton.className = "settings-command-button";
      installButton.dataset.codexAction = "install";
      installButton.disabled = busy || !canAutoInstall;
      installButton.textContent = versionPanel?.installing
        ? messages.codexEngine.installing
        : messages.codexEngine.installAction;
      installButton.addEventListener("click", () => {
        if (!installButton.disabled) onInstall();
      });
      actionRow.append(installButton);
    }

    const recheckButton = document.createElement("button");
    recheckButton.type = "button";
    recheckButton.className = "settings-command-button settings-command-button--secondary";
    recheckButton.dataset.codexAction = "recheck";
    recheckButton.disabled = busy;
    recheckButton.textContent = busy
      ? messages.codexEngine.rechecking
      : messages.codexEngine.recheck;
    recheckButton.addEventListener("click", () => {
      if (recheckButton.disabled) return;
      recheckButton.disabled = true;
      recheckButton.textContent = messages.codexEngine.rechecking;
      onRecheck();
    });
    actionRow.append(recheckButton);
    installSection.append(actionRow);

    if (codexState?.reasonCode === "npmUnavailable") {
      const npmNote = document.createElement("p");
      npmNote.className = "settings-connection-issue-note";
      npmNote.textContent = messages.codexEngine.npmUnavailable;
      installSection.append(npmNote);
    }

    installSection.append(
      createCopyableCommandBlock(
        document,
        messages.codexEngine.npmInstallTerminal,
        "npm install -g @openai/codex",
        messages,
        copy,
      ),
      createCopyableCommandBlock(
        document,
        messages.codexEngine.homebrewInstallTerminal,
        "brew install --cask codex",
        messages,
        copy,
      ),
    );
    body.append(installSection);
  } else if (status?.status === "error" || codex.error) {
    const summary = document.createElement("div");
    summary.className = "settings-connection-error-summary";
    const title = document.createElement("strong");
    title.textContent = messages.connectionErrorTitle;
    const desc = document.createElement("p");
    desc.textContent =
      status?.errorMessage ?? codex.error?.message ?? messages.connectionUnavailableDescription;
    summary.append(title, desc);
    body.append(summary);
  }

  // Legacy fallback or cases without a version card still need a Recheck button.
  if (
    status?.status !== "notInstalled" &&
    codex.availability !== "notInstalled" &&
    (!versionPanel || codex.legacyFallback)
  ) {
    const recheckButton = document.createElement("button");
    recheckButton.type = "button";
    recheckButton.className = "settings-command-button settings-command-button--secondary";
    recheckButton.dataset.codexAction = "recheck";
    recheckButton.disabled = busy;
    recheckButton.textContent = busy
      ? messages.codexEngine.rechecking
      : messages.codexEngine.recheck;
    recheckButton.addEventListener("click", () => {
      if (recheckButton.disabled) return;
      recheckButton.disabled = true;
      recheckButton.textContent = messages.codexEngine.rechecking;
      onRecheck();
    });
    body.append(recheckButton);
  }
}

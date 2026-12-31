import type {
  HarnessInstallationErrorDetails,
  HarnessInstallationErrorKind,
  HarnessInstallationState,
} from "@codexhost/shared-contracts";

import type { ExternalRendererAgent } from "../agent-selection-state.js";
import {
  CLI_INSTALLATION_CACHE_TTL_MS,
  type CachedHarnessInstallation,
} from "./cli-installation-cache.js";
import { harnessVersionLabel, harnessVersionNote } from "./harness-version-messages.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

export interface HarnessVersionPanel {
  readonly element: HTMLElement;
  readonly state: HarnessInstallationState | undefined;
  readonly updating: boolean;
  update(): Promise<boolean | "skipped">;
}

export type HarnessVersionStatusKind =
  "checking" | "updating" | "idle" | "updated" | "failed" | "unsupported";

/** An update returns version state instead of a verdict when preflight requires confirmation. */
type HarnessVersionUpdateOutcome = boolean | HarnessInstallationState;

export interface HarnessVersionSession {
  readonly state: HarnessInstallationState | undefined;
  readonly statusKind: HarnessVersionStatusKind;
  readonly updating: boolean;
  readonly lastError: HarnessInstallationErrorDetails | null;
  /** Prepares state for a newly mounted panel; returns true when a fresh check should be scheduled. */
  prepareMount(): boolean;
  invalidate(): void;
  check(options?: { readonly force?: boolean }): Promise<void>;
  update(confirmedVersion?: string): Promise<HarnessVersionUpdateOutcome>;
  subscribe(listener: (pageChange: boolean) => void): () => void;
}

export interface HarnessVersionSessionOptions {
  readonly signal?: AbortSignal;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly readCached?: () => CachedHarnessInstallation | undefined;
  readonly onStateChange?: (state: HarnessInstallationState, checkedAt: number) => void;
  readonly onInvalidate?: () => void;
}

function isUnsupportedInstallationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === -32601 || error.code === -32078)
  );
}

function isHarnessErrorKind(value: unknown): value is HarnessInstallationErrorKind {
  return (
    value === "timeout" ||
    value === "command_failed" ||
    value === "not_installed" ||
    value === "version_unconfirmed"
  );
}

function extractInstallationErrorDetails(error: unknown): HarnessInstallationErrorDetails | null {
  if (typeof error !== "object" || error === null) return null;
  const source =
    "data" in error && typeof error.data === "object" && error.data !== null
      ? (error.data as Record<string, unknown>)
      : (error as Record<string, unknown>);
  const reason = isHarnessErrorKind(source.reason) ? source.reason : undefined;
  const detail =
    typeof source.detail === "string" && source.detail.trim().length > 0
      ? source.detail.trim().slice(0, 1024)
      : undefined;
  const manualUpdateCommand =
    typeof source.manualUpdateCommand === "string" &&
    source.manualUpdateCommand.trim().length > 0 &&
    !/[\r\n]/u.test(source.manualUpdateCommand)
      ? source.manualUpdateCommand.trim().slice(0, 512)
      : undefined;
  if (!reason && !detail && !manualUpdateCommand) return null;
  return {
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {}),
    ...(manualUpdateCommand ? { manualUpdateCommand } : {}),
  };
}

function localizedHarnessFailureMessage(
  reason: HarnessInstallationErrorKind | undefined,
  messages: RendererSettingsMessages,
): string {
  switch (reason) {
    case "timeout":
      return messages.harnessVersionErrorTimeout;
    case "command_failed":
      return messages.harnessVersionErrorCommandFailed;
    case "not_installed":
      return messages.harnessVersionErrorNotInstalled;
    case "version_unconfirmed":
      return messages.harnessVersionErrorVersionUnconfirmed;
    default:
      return messages.harnessVersionFailed;
  }
}

export function createHarnessVersionSession(
  client: {
    run(action: "check" | "update", confirmedVersion?: string): Promise<HarnessInstallationState>;
  },
  options?: HarnessVersionSessionOptions,
): HarnessVersionSession {
  let state: HarnessInstallationState | undefined;
  let checkedAt: number | null = null;
  let statusKind: HarnessVersionStatusKind = "checking";
  let lastError: HarnessInstallationErrorDetails | null = null;
  let checkPromise: Promise<void> | null = null;
  let updatePromise: Promise<HarnessVersionUpdateOutcome> | null = null;
  let checkGeneration = 0;
  const listeners = new Set<(pageChange: boolean) => void>();
  const signal = options?.signal;
  const ttlMs = options?.ttlMs ?? CLI_INSTALLATION_CACHE_TTL_MS;
  const now = options?.now ?? (() => Date.now());

  const notify = (pageChange: boolean): void => {
    if (signal?.aborted) return;
    for (const listener of [...listeners]) listener(pageChange);
  };

  const invalidate = (): void => {
    checkGeneration += 1;
    checkedAt = null;
    checkPromise = null;
    options?.onInvalidate?.();
  };

  const check = (checkOptions?: { readonly force?: boolean }): Promise<void> => {
    if (signal?.aborted || updatePromise) return Promise.resolve();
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
        if (signal?.aborted || updatePromise || generation !== checkGeneration) return;
        state = result;
        checkedAt = now();
        statusKind = "idle";
        lastError = null;
        options?.onStateChange?.(result, checkedAt);
      } catch (error) {
        if (signal?.aborted || updatePromise || generation !== checkGeneration) return;
        checkedAt = null;
        statusKind = isUnsupportedInstallationError(error) ? "unsupported" : "failed";
        lastError = extractInstallationErrorDetails(error);
        if (state) state = { ...state, canUpdate: false };
      } finally {
        settled = true;
        if (checkPromise === run) checkPromise = null;
        if (!signal?.aborted && !updatePromise && generation === checkGeneration) {
          notify(true);
        }
      }
    })();
    if (!settled) checkPromise = run;
    return run;
  };

  const update = (confirmedVersion?: string): Promise<HarnessVersionUpdateOutcome> => {
    if (updatePromise) return updatePromise;
    updatePromise = (async () => {
      if (signal?.aborted) return false;
      if (checkPromise) await checkPromise;
      if (
        signal?.aborted ||
        statusKind === "unsupported" ||
        !state?.canUpdate ||
        !state.updateAvailable
      ) {
        return false;
      }
      lastError = null;
      statusKind = "updating";
      notify(true);
      try {
        const result = await (confirmedVersion === undefined
          ? client.run("update")
          : client.run("update", confirmedVersion));
        if (signal?.aborted) return false;
        state = result;
        checkedAt = now();
        options?.onStateChange?.(result, checkedAt);
        if (result.confirmationRequired) {
          statusKind = "idle";
          return result;
        }
        statusKind = !result.canUpdate ? "updated" : result.updateAvailable ? "failed" : "updated";
        return result.canUpdate && !result.updateAvailable;
      } catch (error) {
        if (signal?.aborted) return false;
        checkedAt = null;
        options?.onInvalidate?.();
        statusKind = isUnsupportedInstallationError(error) ? "unsupported" : "failed";
        lastError = extractInstallationErrorDetails(error);
        if (state) state = { ...state, canUpdate: false };
        return false;
      } finally {
        updatePromise = null;
        if (!signal?.aborted) {
          notify(true);
        }
      }
    })();
    return updatePromise;
  };

  return {
    get state() {
      return state;
    },
    get statusKind() {
      return statusKind;
    },
    get updating() {
      return statusKind === "updating";
    },
    get lastError() {
      return lastError;
    },
    prepareMount() {
      if (updatePromise || checkPromise) return false;
      const current = now();
      const cached = options?.readCached?.();
      if (
        cached &&
        current - cached.checkedAt < ttlMs &&
        (checkedAt === null || cached.checkedAt > checkedAt || statusKind === "failed")
      ) {
        state = cached.state;
        checkedAt = cached.checkedAt;
        statusKind = "idle";
        return false;
      }
      if (
        state !== undefined &&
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
    update,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** View for one Harness CLI version card; may bind to a connection-owned session across mounts. */
export function createHarnessVersionPanel(
  document: Document,
  messages: RendererSettingsMessages,
  signal: AbortSignal,
  agent: ExternalRendererAgent,
  client: {
    run(action: "check" | "update", confirmedVersion?: string): Promise<HarnessInstallationState>;
  },
  onChange: () => void = () => undefined,
  sharedSession?: HarnessVersionSession,
  confirmUpdate?: (target: string, verified?: string) => Promise<boolean>,
): HarnessVersionPanel {
  const session = sharedSession ?? createHarnessVersionSession(client, { signal });
  const shouldScheduleCheck = session.prepareMount();

  const panel = document.createElement("section");
  panel.className = "settings-harness-version";
  panel.dataset.harnessVersion = agent;
  const heading = document.createElement("strong");
  heading.textContent = messages.harnessVersionTitle;
  const versions = document.createElement("div");
  versions.className = "settings-harness-version__values";
  const current = document.createElement("span");
  const latest = document.createElement("span");
  versions.append(current, latest);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const errorDetail = document.createElement("p");
  errorDetail.className = "settings-harness-version__error-detail";
  errorDetail.hidden = true;
  const manualBlock = document.createElement("div");
  manualBlock.className = "settings-harness-version__manual";
  manualBlock.hidden = true;
  const actions = document.createElement("div");
  actions.className = "settings-connection-error-actions";
  const update = document.createElement("button");
  update.type = "button";
  update.className = "settings-command-button settings-command-button--secondary";
  update.dataset.harnessVersionAction = "update";
  const note = document.createElement("p");
  const dsh = agent === "deepseek-harness";
  note.className = dsh
    ? "whitespace-pre-line text-xs leading-relaxed text-settings-muted"
    : "settings-connection-issue-note";
  note.textContent = messages.harnessVersionNote;
  actions.append(update);
  panel.append(heading, versions, status, errorDetail, manualBlock, actions, note);

  let copyResetTimer: number | null = null;
  const renderManualCommand = (command: string | undefined): void => {
    manualBlock.replaceChildren();
    if (!command) {
      manualBlock.hidden = true;
      return;
    }
    manualBlock.hidden = false;
    const hint = document.createElement("p");
    hint.className = "settings-harness-version__manual-hint";
    hint.textContent = messages.harnessVersionManualUpdateHint;
    const commandRow = document.createElement("div");
    commandRow.className = "settings-harness-version__command-bar";
    const code = document.createElement("code");
    code.textContent = command;
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "settings-command-button settings-command-button--secondary";
    copyButton.dataset.harnessVersionAction = "copy-manual-command";
    copyButton.append(
      createRendererSettingsIcon("copy", 14),
      document.createTextNode(messages.harnessVersionCopyCommand),
    );
    copyButton.addEventListener("click", () => {
      const clipboard = document.defaultView?.navigator?.clipboard;
      if (!clipboard?.writeText) return;
      void clipboard.writeText(command).then(
        () => {
          copyButton.replaceChildren(
            createRendererSettingsIcon("copy", 14),
            document.createTextNode(messages.harnessVersionCommandCopied),
          );
          if (copyResetTimer !== null) document.defaultView?.clearTimeout(copyResetTimer);
          copyResetTimer =
            document.defaultView?.setTimeout(() => {
              copyResetTimer = null;
              copyButton.replaceChildren(
                createRendererSettingsIcon("copy", 14),
                document.createTextNode(messages.harnessVersionCopyCommand),
              );
            }, 1_800) ?? null;
        },
        () => undefined,
      );
    });
    commandRow.append(code, copyButton);
    manualBlock.append(hint, commandRow);
  };

  const render = (): void => {
    const state = session.state;
    const statusKind = session.statusKind;
    const lastError = session.lastError;
    const busy = statusKind === "checking" || statusKind === "updating";
    const desktopDsh =
      dsh &&
      state?.versionKind === "application" &&
      !state.canUpdate &&
      state.latestVersionKind === "unknown" &&
      !state.manualUpdateUrl;
    latest.hidden = desktopDsh;
    actions.hidden = desktopDsh;
    heading.textContent =
      state?.versionKind === "application"
        ? messages.harnessVersionApplicationTitle
        : messages.harnessVersionTitle;
    current.textContent = `${messages.harnessVersionCurrent}: ${state?.currentVersion ?? "—"}`;
    latest.textContent = `${messages.harnessVersionLatest}: ${harnessVersionLabel(state, messages.harnessVersion)}`;
    const detail = harnessVersionNote(state, messages.harnessVersion);
    status.textContent =
      statusKind === "checking"
        ? messages.harnessVersionChecking
        : statusKind === "updating"
          ? messages.harnessVersionUpdating
          : statusKind === "unsupported"
            ? messages.harnessVersionUnsupported
            : statusKind === "failed"
              ? localizedHarnessFailureMessage(lastError?.reason, messages)
              : statusKind === "updated"
                ? !state?.canUpdate
                  ? messages.harnessVersionManual
                  : messages.harnessVersionUpdated
                : state && !state.canUpdate && !(dsh && detail)
                  ? messages.harnessVersionManual
                  : "";
    if (statusKind === "failed" && lastError?.detail) {
      errorDetail.textContent = lastError.detail;
      errorDetail.hidden = false;
    } else {
      errorDetail.textContent = "";
      errorDetail.hidden = true;
    }
    renderManualCommand(statusKind === "failed" ? lastError?.manualUpdateCommand : undefined);
    update.disabled = busy || signal.aborted || !state?.canUpdate || !state.updateAvailable;
    const manualUrl =
      !state?.canUpdate && state?.updateAvailable ? state.manualUpdateUrl : undefined;
    actions.replaceChildren(update);
    update.hidden = !busy && !signal.aborted && Boolean(manualUrl);
    if (update.hidden && manualUrl) {
      const download = document.createElement("a");
      download.className = "settings-command-button settings-command-button--secondary";
      download.dataset.harnessVersionAction = "download-update";
      download.textContent = messages.harnessVersionDownloadUpdate;
      download.href = manualUrl;
      download.target = "_blank";
      download.rel = "noopener noreferrer";
      actions.append(download);
    }
    update.textContent =
      state?.canUpdate && state.latestVersion !== "Unknown" && !state.updateAvailable
        ? messages.harnessVersionUpToDate
        : messages.harnessVersionUpdate;
    status.hidden = dsh && !status.textContent;
    note.textContent = detail
      ? !state?.canUpdate
        ? detail
        : `${detail} ${messages.harnessVersionNote}`
      : messages.harnessVersionNote;
  };

  let pendingUpdate: Promise<boolean | "skipped"> | undefined;
  const requestUpdate = (): Promise<boolean | "skipped"> => {
    return (pendingUpdate ??= (async () => {
      let target = session.state;
      while (!signal.aborted) {
        let confirmedVersion: string | undefined;
        if (target?.latestVerifiedVersion || target?.confirmationRequired) {
          const proceed = await confirmUpdate?.(target.latestVersion, target.latestVerifiedVersion);
          if (!proceed || signal.aborted) return "skipped";
          confirmedVersion = target.latestVersion;
        }
        const outcome = await session.update(confirmedVersion);
        if (typeof outcome === "boolean") return outcome;
        target = outcome;
      }
      return "skipped";
    })().finally(() => {
      pendingUpdate = undefined;
    }));
  };
  update.addEventListener("click", () => {
    if (!update.disabled) void requestUpdate();
  });

  const unsubscribe = session.subscribe((pageChange) => {
    if (signal.aborted) return;
    render();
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
      if (copyResetTimer !== null) owner?.clearTimeout(copyResetTimer);
      render();
    },
    { once: true },
  );

  render();

  // Resolving a native Host can synchronously walk React fibers. Let the
  // Connections page paint before doing that work, even when the RPC itself
  // is async. A microtask or work inside the first frame would still block it.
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

  return {
    element: panel,
    get state() {
      return session.state;
    },
    get updating() {
      return session.updating;
    },
    update: requestUpdate,
  };
}

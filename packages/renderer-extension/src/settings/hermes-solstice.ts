import type {
  HarnessId,
  HarnessInstallationParams,
  HarnessInstallationState,
  HarnessPluginDescriptor,
  HermesSolsticeParams,
  HermesSolsticeStatus,
} from "@codexhost/shared-contracts";

import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import { accountDisplayText } from "./account-privacy.js";
import type { HermesSolsticeMessages } from "./hermes-solstice-messages.js";
import { createRendererSettingsIcon } from "./icons.js";
import { createHelpTooltip } from "./preference-ui.js";

export interface RendererHermesSolsticeClient {
  hermesSolstice?(params: HermesSolsticeParams): Promise<HermesSolsticeStatus>;
  installation?(input: HarnessInstallationParams): Promise<HarnessInstallationState>;
}

const INSTALL_HERMES_CMD =
  "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --non-interactive --no-gateway-service --skip-browser --skip-computer-use";
const UPGRADE_HERMES_CMD = "hermes update --yes --no-gateway-restart";
const LOGIN_POLL_MS = 1_500;

const PRIMARY_BUTTON_CLASS =
  "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-transparent bg-settings-primary px-3 text-xs font-medium text-settings-primary-text transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const SECONDARY_BUTTON_CLASS =
  "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-settings-border bg-settings-surface px-3 text-xs font-medium text-settings-text transition-colors hover:bg-settings-hover disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const ICON_BUTTON_CLASS =
  "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-settings-muted transition-colors hover:bg-settings-hover hover:text-settings-text disabled:cursor-default disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

interface HermesCliInstallState {
  action: "install" | "update";
  status: "running" | "error";
  error?: string;
}

interface HermesCliInstallStore {
  state: HermesCliInstallState | null;
  lastStatus: HermesSolsticeStatus | null;
  subscribe(listener: () => void): () => void;
  setLastStatus(next: HermesSolsticeStatus): void;
  clearError(): void;
  start(
    client: RendererHermesSolsticeClient,
    action: "install" | "update",
    fallbackError: string,
  ): Promise<void>;
}

// Document-owned so switching settings pages or closing/reopening the settings modal
// preserves in-flight Hermes CLI installation progress and its eventual outcome.
const cliInstallStores = new WeakMap<Document, HermesCliInstallStore>();

function getHermesCliInstallStore(document: Document): HermesCliInstallStore {
  const existing = cliInstallStores.get(document);
  if (existing) return existing;
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const store: HermesCliInstallStore = {
    state: null,
    lastStatus: null,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setLastStatus(next) {
      store.lastStatus = next;
    },
    clearError() {
      if (store.state?.status === "error") {
        store.state = null;
        notify();
      }
    },
    async start(client, action, fallbackError) {
      if (!client.installation || store.state?.status === "running") return;
      store.state = { action, status: "running" };
      notify();
      let failure: string | undefined;
      try {
        await client.installation({ harnessId: "hermes" as HarnessId, action });
      } catch (error) {
        failure = error instanceof Error && error.message ? error.message : fallbackError;
      }
      try {
        const next = await client.hermesSolstice?.({ action: "status", refresh: true });
        if (next) {
          store.lastStatus = next;
          if (
            action === "install" &&
            next.phase !== "hermes-not-installed" &&
            next.phase !== "unavailable"
          ) {
            failure = undefined;
          }
          if (!failure && next.error) failure = next.error;
        }
      } catch {
        // Keep install outcome even if status readback fails transiently.
      }
      store.state = failure ? { action, status: "error", error: failure } : null;
      notify();
    },
  };
  cliInstallStores.set(document, store);
  return store;
}

export function mountHermesSolsticeCard(
  root: HTMLElement,
  signal: AbortSignal,
  getClient: () => RendererHermesSolsticeClient | null,
  messages: HermesSolsticeMessages,
  options: {
    pluginFor?: (id: string) => HarnessPluginDescriptor | undefined;
    onNavigateToHermes?: () => void;
  } = {},
) {
  const document = root.ownerDocument;
  const cliInstallStore = getHermesCliInstallStore(document);
  let status: HermesSolsticeStatus | null = cliInstallStore.lastStatus;
  let loading = false;
  let busyAction: "installPlugin" | "login" | "submit" | "cancel" | "logout" | null = null;
  let transientError: string | null = null;
  let hideEmails = false;
  let copiedText: string | null = null;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let callbackExpanded = false;
  let callbackDraft = "";
  let autoContinueLogin = false;

  const activeCliInstallAction = (): "install" | "update" | null => {
    if (cliInstallStore.state?.status === "running") return cliInstallStore.state.action;
    return status?.activeInstallation ?? null;
  };

  const visibleError = (): string | null =>
    transientError ??
    (cliInstallStore.state?.status === "error" ? (cliInstallStore.state.error ?? null) : null);

  const section = document.createElement("section");
  section.className = "mt-6";
  section.hidden = true;
  section.setAttribute("aria-label", messages.sectionTitle);

  const header = document.createElement("div");
  header.className = "mb-2 flex flex-wrap items-center gap-2 px-1";

  const titleWrap = document.createElement("div");
  titleWrap.className = "flex min-w-0 items-center gap-2";

  const iconSlot = document.createElement("span");
  iconSlot.className = "inline-flex shrink-0 items-center";
  iconSlot.setAttribute("aria-hidden", "true");

  const heading = document.createElement("h2");
  heading.className = "m-0 text-[13px] leading-5 font-semibold text-settings-text";
  heading.textContent = messages.sectionTitle;

  const statusPill = document.createElement("span");
  statusPill.className =
    "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";

  const help = createHelpTooltip(document, messages.helpLabel, messages.helpLines);

  const headerActions = document.createElement("div");
  headerActions.className = "ml-auto flex items-center gap-1.5";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = ICON_BUTTON_CLASS;
  refreshBtn.title = messages.refresh;
  refreshBtn.setAttribute("aria-label", messages.refresh);
  refreshBtn.append(createRendererSettingsIcon("refresh", 14));

  titleWrap.append(iconSlot, heading, statusPill, help);
  headerActions.append(refreshBtn);
  header.append(titleWrap, headerActions);

  const card = document.createElement("div");
  card.className =
    "rounded-[11px] border border-settings-border bg-settings-panel px-4 py-3.5 text-xs text-settings-text";
  card.setAttribute("aria-live", "polite");

  section.append(header, card);

  const stopPolling = (): void => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const schedulePollIfNeeded = (): void => {
    stopPolling();
    if (signal.aborted) return;
    const activeState = status?.activeLogin?.state;
    const loginPending = activeState === "starting" || activeState === "waiting";
    const installPending = activeCliInstallAction() !== null;
    if (!loginPending && !installPending) return;
    pollTimer = setTimeout(() => {
      void pollStatus();
    }, LOGIN_POLL_MS);
  };

  const pollStatus = async (): Promise<void> => {
    const client = getClient();
    if (!client?.hermesSolstice || busyAction !== null || signal.aborted) {
      schedulePollIfNeeded();
      return;
    }
    try {
      const next = await client.hermesSolstice({ action: "status" });
      if (signal.aborted) return;
      status = next;
      cliInstallStore.setLastStatus(next);
      if (next.error) transientError = next.error;
      if (!next.activeLogin) {
        callbackExpanded = false;
        callbackDraft = "";
      }
      render();
      schedulePollIfNeeded();
    } catch {
      schedulePollIfNeeded();
    }
  };

  const copyText = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      copiedText = text;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copiedText = null;
        if (!signal.aborted) render();
      }, 1_800);
      render();
    } catch {
      // Clipboard unavailable.
    }
  };

  const makeCopyCommandButton = (command: string, label: string): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = SECONDARY_BUTTON_CLASS;
    btn.title = command;
    const isCopied = copiedText === command;
    btn.append(
      createRendererSettingsIcon(isCopied ? "check-mark" : "copy", 13),
      isCopied ? messages.copied : label,
    );
    btn.addEventListener("click", () => {
      void copyText(command);
    });
    return btn;
  };

  const runHermesCliInstall = async (action: "install" | "update"): Promise<void> => {
    const client = getClient();
    if (!client?.installation || busyAction !== null || activeCliInstallAction() !== null) return;
    stopPolling();
    transientError = null;
    await cliInstallStore.start(client, action, messages.errorFallback);
  };

  const runAction = async (
    params: HermesSolsticeParams,
    actionKey: "installPlugin" | "login" | "submit" | "cancel" | "logout",
  ): Promise<void> => {
    const client = getClient();
    if (!client?.hermesSolstice || busyAction !== null || signal.aborted) return;
    stopPolling();
    busyAction = actionKey;
    transientError = null;
    render();
    try {
      const next = await client.hermesSolstice(params);
      if (signal.aborted) return;
      status = next;
      cliInstallStore.setLastStatus(next);
      transientError = next.error ?? null;
      if (
        actionKey === "cancel" ||
        actionKey === "logout" ||
        next.error ||
        next.phase === "ready"
      ) {
        autoContinueLogin = false;
      }
      if (!next.activeLogin) {
        callbackExpanded = false;
        callbackDraft = "";
      }
    } catch (error) {
      if (signal.aborted) return;
      autoContinueLogin = false;
      transientError =
        error instanceof Error && error.message ? error.message : messages.errorFallback;
    } finally {
      busyAction = null;
      if (!signal.aborted) {
        render();
        if (autoContinueLogin && status?.phase === "login-required" && !transientError) {
          autoContinueLogin = false;
          void runAction({ action: "login" }, "login");
        } else {
          schedulePollIfNeeded();
        }
      }
    }
  };

  const refresh = async (force = false): Promise<void> => {
    const client = getClient();
    if (!client?.hermesSolstice) {
      section.hidden = true;
      return;
    }
    if (loading || busyAction !== null || signal.aborted) return;
    loading = true;
    transientError = null;
    if (force) cliInstallStore.clearError();
    render();
    try {
      const next = await client.hermesSolstice({
        action: "status",
        ...(force ? { refresh: true } : {}),
      });
      if (signal.aborted) return;
      status = next;
      cliInstallStore.setLastStatus(next);
      transientError = next.error ?? null;
    } catch (error) {
      if (signal.aborted) return;
      transientError =
        error instanceof Error && error.message ? error.message : messages.errorFallback;
    } finally {
      loading = false;
      if (!signal.aborted) {
        render();
        schedulePollIfNeeded();
      }
    }
  };

  refreshBtn.addEventListener("click", () => {
    void refresh(true);
  });

  const INSTALL_STEPS: readonly NonNullable<
    NonNullable<HermesSolsticeStatus["installProgress"]>["stage"]
  >[] = ["checking", "cloning", "installing", "finalizing"];
  const UPDATE_STEPS: readonly NonNullable<
    NonNullable<HermesSolsticeStatus["installProgress"]>["stage"]
  >[] = ["checking", "installing", "finalizing"];

  const installStageLabel = (
    action: "install" | "update",
    stage?: NonNullable<HermesSolsticeStatus["installProgress"]>["stage"],
  ): string => {
    if (stage === "checking") return messages.installStageChecking;
    if (stage === "cloning") return messages.installStageCloning;
    if (stage === "installing") return messages.installStageInstalling;
    if (stage === "finalizing") return messages.installStageFinalizing;
    return action === "install" ? messages.statusInstalling : messages.statusUpgrading;
  };

  const renderStatusPill = (): void => {
    statusPill.replaceChildren();
    const activeCli = activeCliInstallAction();
    if (activeCli) {
      statusPill.className =
        "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium tabular-nums text-settings-text";
      const dot = document.createElement("span");
      dot.className = "size-1.5 animate-pulse rounded-full bg-settings-focus";
      const steps = activeCli === "install" ? INSTALL_STEPS : UPDATE_STEPS;
      const stage = status?.installProgress?.stage;
      const idx = stage ? steps.indexOf(stage) : -1;
      const label =
        idx >= 0
          ? `${idx + 1}/${steps.length} ${installStageLabel(activeCli, stage)}`
          : installStageLabel(activeCli);
      statusPill.append(dot, label);
      return;
    }
    if (loading && !status) {
      statusPill.className =
        "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";
      statusPill.textContent = messages.statusLoading;
      return;
    }
    const phase = status?.phase;
    if (phase === "ready") {
      statusPill.className =
        "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-text";
      const dot = document.createElement("span");
      dot.className = "size-1.5 rounded-full bg-settings-success";
      statusPill.append(dot, messages.statusReady);
      return;
    }
    if (phase === "hermes-not-installed") {
      statusPill.className =
        "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";
      statusPill.textContent = messages.statusNotInstalled;
      return;
    }
    if (phase === "hermes-upgrade-required") {
      statusPill.className =
        "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-warning";
      statusPill.textContent = messages.statusUpgradeRequired;
      return;
    }
    statusPill.className =
      "inline-flex items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";
    statusPill.textContent = messages.statusPending;
  };

  const renderModelPills = (models: HermesSolsticeStatus["models"]): HTMLElement => {
    const modelsRow = document.createElement("div");
    modelsRow.className = "mt-3 flex flex-wrap items-center gap-1.5";
    const modelsLabel = document.createElement("span");
    modelsLabel.className = "mr-1 text-[11px] text-settings-muted";
    modelsLabel.textContent = messages.modelsLabel;
    modelsRow.append(modelsLabel);
    for (const model of models) {
      const pill = document.createElement("span");
      pill.className =
        "rounded-md border border-settings-border bg-settings-inset px-2 py-0.5 text-[11px] font-medium text-settings-text";
      pill.textContent = model.label;
      modelsRow.append(pill);
    }
    return modelsRow;
  };

  const renderActiveLoginPanel = (
    active: NonNullable<HermesSolsticeStatus["activeLogin"]>,
  ): HTMLElement => {
    const panel = document.createElement("div");
    panel.className = "mt-3 rounded-lg border border-settings-border bg-settings-inset px-3 py-2.5";

    const hint = document.createElement("p");
    hint.className = "m-0 text-xs leading-[18px] text-settings-text";
    hint.textContent = messages.waitingGoogleHint;
    panel.append(hint);

    const controls = document.createElement("div");
    controls.className = "mt-2.5 flex flex-wrap items-center gap-2";
    if (active.authUrl) {
      const link = document.createElement("a");
      link.href = active.authUrl;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      link.className = PRIMARY_BUTTON_CLASS;
      link.append(createRendererSettingsIcon("external-link", 13), messages.openAuthLink);
      controls.append(link);
    }
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = SECONDARY_BUTTON_CLASS;
    cancelBtn.disabled = busyAction !== null;
    cancelBtn.textContent = messages.cancelLogin;
    cancelBtn.addEventListener("click", () => {
      void runAction({ action: "loginCancel" }, "cancel");
    });
    controls.append(cancelBtn);
    panel.append(controls);

    if (active.canSubmitCallback) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className =
        "mt-2.5 inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-settings-muted transition-colors hover:text-settings-text";
      toggle.setAttribute("aria-expanded", String(callbackExpanded));
      toggle.append(
        createRendererSettingsIcon(callbackExpanded ? "chevron-down" : "chevron-right", 12),
        messages.callbackToggle,
      );
      toggle.addEventListener("click", () => {
        callbackExpanded = !callbackExpanded;
        render();
      });
      panel.append(toggle);

      if (callbackExpanded) {
        const form = document.createElement("form");
        form.className = "mt-2 flex flex-wrap items-center gap-2";
        const input = document.createElement("input");
        input.type = "url";
        input.value = callbackDraft;
        input.placeholder = messages.callbackPlaceholder;
        input.className =
          "h-8 min-w-[200px] flex-1 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs text-settings-text focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-settings-focus";
        input.addEventListener("input", () => {
          callbackDraft = input.value;
        });
        const submit = document.createElement("button");
        submit.type = "submit";
        submit.className = PRIMARY_BUTTON_CLASS;
        submit.disabled = busyAction !== null;
        submit.textContent =
          busyAction === "submit" ? messages.callbackSubmitting : messages.callbackSubmit;
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          const trimmed = callbackDraft.trim();
          if (!trimmed) return;
          void runAction({ action: "loginSubmit", callbackUrl: trimmed }, "submit");
        });
        form.append(input, submit);
        panel.append(form);
      }
    }

    return panel;
  };

  const render = (): void => {
    const client = getClient();
    if (!client?.hermesSolstice || status?.phase === "unavailable") {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    iconSlot.replaceChildren(
      createRendererAgentIcon("hermes", 18, document, options.pluginFor?.("hermes")),
    );
    refreshBtn.disabled = loading || busyAction !== null;
    renderStatusPill();
    card.replaceChildren();

    if (!status && loading) {
      const p = document.createElement("p");
      p.className = "m-0 text-xs text-settings-muted";
      p.textContent = messages.statusLoading;
      card.append(p);
      return;
    }

    if (!status) {
      const p = document.createElement("p");
      p.className = "m-0 text-xs text-settings-danger";
      p.textContent = visibleError() ?? messages.errorFallback;
      card.append(p);
      return;
    }

    const phase = status.phase;
    const active = status.activeLogin;
    const isLoggingIn = active?.state === "starting" || active?.state === "waiting";
    const activeCli = activeCliInstallAction();
    const isCliBusy = activeCli !== null;
    const currentError = visibleError();

    if (phase === "hermes-not-installed" || phase === "hermes-upgrade-required") {
      const isInstall = phase === "hermes-not-installed";
      const row = document.createElement("div");
      row.className = "flex flex-wrap items-center justify-between gap-3";
      const copy = document.createElement("div");
      copy.className = "min-w-0 flex-1 space-y-1.5";

      const badge = document.createElement("span");
      badge.className =
        "inline-flex items-center gap-1.5 rounded-md border border-settings-border bg-settings-inset px-2 py-0.5 text-[11px] font-medium text-settings-text";
      const sparkles = createRendererSettingsIcon("sparkles", 12);
      sparkles.classList.add("text-settings-success");
      badge.append(sparkles, messages.independentBadge);

      const desc = document.createElement("p");
      desc.className = "m-0 text-xs leading-[18px] text-settings-muted";
      desc.textContent = isInstall
        ? messages.hermesNotInstalledDesc
        : messages.hermesUpgradeDesc.replace("{version}", status.hermesVersion ?? "");
      copy.append(badge, desc);
      row.append(copy);

      const actions = document.createElement("div");
      actions.className = "flex flex-wrap items-center gap-2";
      const busyLabel =
        activeCli === "install" ? messages.installingHermes : messages.upgradingHermes;
      if (client.installation) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = PRIMARY_BUTTON_CLASS;
        btn.disabled = busyAction !== null || isCliBusy;
        btn.append(
          createRendererSettingsIcon(isInstall ? "download" : "arrow-up", 14),
          isCliBusy ? busyLabel : isInstall ? messages.installHermes : messages.upgradeHermes,
        );
        btn.addEventListener("click", () => {
          void runHermesCliInstall(isInstall ? "install" : "update");
        });
        actions.append(btn);
      } else if (options.onNavigateToHermes) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = PRIMARY_BUTTON_CLASS;
        btn.disabled = isCliBusy;
        btn.append(
          createRendererSettingsIcon(isInstall ? "download" : "arrow-up", 14),
          isCliBusy ? busyLabel : isInstall ? messages.installHermes : messages.upgradeHermes,
        );
        btn.addEventListener("click", () => options.onNavigateToHermes?.());
        actions.append(btn);
      }
      if (client.installation && options.onNavigateToHermes) {
        const manageBtn = document.createElement("button");
        manageBtn.type = "button";
        manageBtn.className = SECONDARY_BUTTON_CLASS;
        manageBtn.disabled = busyAction !== null || isCliBusy;
        manageBtn.textContent = messages.openConnectionsAction;
        manageBtn.addEventListener("click", () => options.onNavigateToHermes?.());
        actions.append(manageBtn);
      }
      const command = isInstall ? INSTALL_HERMES_CMD : UPGRADE_HERMES_CMD;
      actions.append(
        makeCopyCommandButton(
          command,
          isInstall ? messages.copyInstallCommand : messages.copyUpgradeCommand,
        ),
      );
      if (actions.childElementCount > 0) row.append(actions);
      card.append(row);

      if (isCliBusy) {
        const steps = activeCli === "install" ? INSTALL_STEPS : UPDATE_STEPS;
        const currentStage = status.installProgress?.stage ?? "checking";
        const currentIndex = Math.max(0, steps.indexOf(currentStage));
        const stepper = document.createElement("ol");
        stepper.className =
          steps.length === 4
            ? "mt-3 mb-0 grid list-none grid-cols-2 gap-2 p-0 sm:grid-cols-4"
            : "mt-3 mb-0 grid list-none grid-cols-3 gap-2 p-0";
        for (let i = 0; i < steps.length; i++) {
          const stepStage = steps[i];
          const done = i < currentIndex;
          const activeStep = i === currentIndex;
          const li = document.createElement("li");
          li.className = "min-w-0";
          if (activeStep) li.setAttribute("aria-current", "step");

          const bar = document.createElement("div");
          bar.className = done
            ? "h-[3px] w-full rounded-full bg-settings-success"
            : activeStep
              ? "h-[3px] w-full animate-pulse rounded-full bg-settings-focus"
              : "h-[3px] w-full rounded-full bg-settings-inset";

          const label = document.createElement("div");
          label.className = done
            ? "mt-1 truncate text-[11px] leading-4 text-settings-text"
            : activeStep
              ? "mt-1 truncate text-[11px] leading-4 font-medium text-settings-text"
              : "mt-1 truncate text-[11px] leading-4 text-settings-muted";
          label.textContent = `${i + 1}. ${installStageLabel(activeCli, stepStage)}`;

          li.append(bar, label);
          stepper.append(li);
        }
        card.append(stepper);
      }

      if (currentError) {
        const err = document.createElement("p");
        err.className = "mt-2.5 mb-0 text-[11px] leading-4 text-settings-danger";
        err.textContent = currentError;
        card.append(err);
      }
      return;
    }

    if (phase === "ready") {
      const top = document.createElement("div");
      top.className = "flex flex-wrap items-center justify-between gap-2.5";

      const meta = document.createElement("div");
      meta.className = "flex min-w-0 flex-wrap items-center gap-2";

      const badge = document.createElement("span");
      badge.className =
        "inline-flex items-center gap-1.5 rounded-md border border-settings-border bg-settings-inset px-2 py-0.5 text-[11px] font-medium text-settings-text";
      const sparkles = createRendererSettingsIcon("sparkles", 12);
      sparkles.classList.add("text-settings-success");
      badge.append(sparkles, messages.independentBadge);
      meta.append(badge);

      if (status.accountLabel) {
        const account = document.createElement("span");
        account.className = "truncate text-xs font-medium text-settings-text";
        account.textContent = accountDisplayText(status.accountLabel, hideEmails);
        meta.append(account);
      }

      const actions = document.createElement("div");
      actions.className = "flex flex-wrap items-center gap-2";

      const reloginBtn = document.createElement("button");
      reloginBtn.type = "button";
      reloginBtn.className = SECONDARY_BUTTON_CLASS;
      reloginBtn.disabled = busyAction !== null || isLoggingIn;
      reloginBtn.textContent =
        busyAction === "login" || isLoggingIn ? messages.loggingIn : messages.reloginAction;
      reloginBtn.addEventListener("click", () => {
        void runAction({ action: "login" }, "login");
      });

      const logoutBtn = document.createElement("button");
      logoutBtn.type = "button";
      logoutBtn.className = SECONDARY_BUTTON_CLASS;
      logoutBtn.disabled = busyAction !== null || isLoggingIn;
      logoutBtn.textContent = busyAction === "logout" ? messages.loggingOut : messages.logoutAction;
      logoutBtn.addEventListener("click", () => {
        void runAction({ action: "logout" }, "logout");
      });

      actions.append(reloginBtn, logoutBtn);
      top.append(meta, actions);
      card.append(top);

      if (status.models.length > 0) {
        card.append(renderModelPills(status.models));
      }

      if (active && isLoggingIn) {
        card.append(renderActiveLoginPanel(active));
      }
    } else {
      // Single-click sign-in flow: plugin-not-installed | login-required
      const top = document.createElement("div");
      top.className = "flex flex-wrap items-center justify-between gap-3";

      const copy = document.createElement("div");
      copy.className = "min-w-0 flex-1 space-y-1.5";
      const badge = document.createElement("span");
      badge.className =
        "inline-flex items-center gap-1.5 rounded-md border border-settings-border bg-settings-inset px-2 py-0.5 text-[11px] font-medium text-settings-text";
      const sparkles = createRendererSettingsIcon("sparkles", 12);
      sparkles.classList.add("text-settings-success");
      badge.append(sparkles, messages.independentBadge);

      const intro = document.createElement("p");
      intro.className = "m-0 text-xs leading-[18px] text-settings-muted";
      intro.textContent = messages.sectionHint;
      copy.append(badge, intro);
      top.append(copy);

      if (!active || !isLoggingIn) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = PRIMARY_BUTTON_CLASS;
        btn.disabled = busyAction !== null;
        btn.append(
          createRendererSettingsIcon("sparkles", 14),
          busyAction === "installPlugin"
            ? messages.installingPlugin
            : busyAction === "login"
              ? messages.loggingIn
              : messages.oneClickLoginAction,
        );
        btn.addEventListener("click", () => {
          if (phase === "plugin-not-installed") {
            autoContinueLogin = true;
            void runAction({ action: "installPlugin" }, "installPlugin");
          } else {
            void runAction({ action: "login" }, "login");
          }
        });
        top.append(btn);
      }

      card.append(top);

      if (status.models.length > 0 && (!active || !isLoggingIn)) {
        card.append(renderModelPills(status.models));
      }

      if (active && isLoggingIn) {
        card.append(renderActiveLoginPanel(active));
      }
    }

    if (currentError) {
      const err = document.createElement("p");
      err.className = "mt-2.5 mb-0 text-[11px] leading-4 text-settings-danger";
      err.textContent = currentError;
      card.append(err);
    }
  };

  const unsubscribeCliInstall = cliInstallStore.subscribe(() => {
    if (signal.aborted) return;
    if (cliInstallStore.lastStatus) {
      status = cliInstallStore.lastStatus;
    }
    render();
    schedulePollIfNeeded();
  });

  signal.addEventListener("abort", () => {
    unsubscribeCliInstall();
    stopPolling();
    if (copiedTimer) clearTimeout(copiedTimer);
  });

  return {
    section,
    refresh,
    setHideEmails(next: boolean): void {
      hideEmails = next;
      render();
    },
    render,
  };
}

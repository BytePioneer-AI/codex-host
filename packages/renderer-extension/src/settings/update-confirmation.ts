import type { UpdateRunningTask } from "@codexhost/shared-contracts";

import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { preferenceId } from "./preference-ui.js";

const ELAPSED_TICK_INTERVAL_MS = 1_000;
const TASK_POLL_INTERVAL_MS = 2_000;

export type UpdateConfirmAction = "cancel" | "when-idle" | "now";

export interface UpdateConfirmResult {
  readonly action: UpdateConfirmAction;
  readonly autoResume: boolean;
}

export interface UpdateConfirmTaskSnapshot {
  readonly runningTaskCount?: number | undefined;
  readonly runningTasks?: readonly UpdateRunningTask[] | undefined;
}

export interface UpdateConfirmDialogOptions {
  readonly runningTaskCount: number;
  readonly runningTasks?: readonly UpdateRunningTask[] | undefined;
  readonly targetVersion?: string | null | undefined;
  readonly supportsRestartWhenIdle?: boolean | undefined;
  readonly pollTasks?: (() => Promise<UpdateConfirmTaskSnapshot | null>) | undefined;
  readonly now?: (() => number) | undefined;
}

const KNOWN_HARNESS_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
  grok: "Grok",
  "kimi-code": "Kimi Code",
  "kiro-cli": "Kiro",
  "deepseek-harness": "DeepSeek",
  omp: "OMP",
  qoder: "Qoder",
  hermes: "Hermes",
};

export function formatUpdateTaskHarnessLabel(harnessId: string): string {
  const normalized = harnessId.trim().toLowerCase();
  if (!normalized) return "Agent";
  return KNOWN_HARNESS_LABELS[normalized] ?? harnessId.trim();
}

export function formatUpdateTaskElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function normalizeOptions(input: number | UpdateConfirmDialogOptions): UpdateConfirmDialogOptions {
  if (typeof input === "number") {
    return { runningTaskCount: input };
  }
  return input;
}

interface ElapsedBinding {
  readonly startedAtMs: number;
  readonly element: HTMLElement;
}

export function confirmUpdateWithRunningTasks(
  container: HTMLElement,
  messages: RendererSettingsMessages,
  signal: AbortSignal,
  runningOrOptions: number | UpdateConfirmDialogOptions,
): Promise<UpdateConfirmResult> {
  if (signal.aborted) {
    return Promise.resolve({ action: "cancel", autoResume: true });
  }

  const options = normalizeOptions(runningOrOptions);
  const now = options.now ?? (() => Date.now());
  const supportsRestartWhenIdle = options.supportsRestartWhenIdle !== false;
  const document = container.ownerDocument;
  const hostWindow = document.defaultView;

  let currentTasks: readonly UpdateRunningTask[] = options.runningTasks ?? [];
  let currentCount = Math.max(options.runningTaskCount, currentTasks.length);
  let elapsedBindings: ElapsedBinding[] = [];

  const dialog = document.createElement("dialog");
  dialog.className =
    "settings-account-dialog settings-credential-dialog settings-update-confirm-dialog";

  const header = document.createElement("div");
  header.className = "settings-update-confirm__header";

  const headerLead = document.createElement("div");
  headerLead.className = "settings-update-confirm__lead";

  const iconBadge = document.createElement("span");
  iconBadge.className = "settings-update-confirm__icon";
  iconBadge.setAttribute("aria-hidden", "true");

  const headingGroup = document.createElement("div");
  headingGroup.className = "settings-update-confirm__heading-group";

  const titleRow = document.createElement("div");
  titleRow.className = "settings-update-confirm__title-row";

  const heading = document.createElement("h2");
  heading.id = preferenceId("update-running-tasks-title");
  heading.className = "settings-update-confirm__title";
  dialog.setAttribute("aria-labelledby", heading.id);
  titleRow.append(heading);

  if (options.targetVersion) {
    const versionBadge = document.createElement("span");
    versionBadge.className = "settings-update-confirm__version";
    versionBadge.textContent = `v${options.targetVersion}`;
    titleRow.append(versionBadge);
  }

  const detail = document.createElement("p");
  detail.id = preferenceId("update-running-tasks-detail");
  detail.className = "settings-update-confirm__subtitle";
  dialog.setAttribute("aria-describedby", detail.id);

  headingGroup.append(titleRow, detail);
  headerLead.append(iconBadge, headingGroup);

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "settings-update-confirm__close";
  closeButton.setAttribute("aria-label", messages.updateConfirmCancel);
  closeButton.append(createRendererSettingsIcon("close", 15));

  header.append(headerLead, closeButton);

  const listWrap = document.createElement("div");
  listWrap.className = "settings-update-confirm__list-wrap";

  const backgroundNote = document.createElement("p");
  backgroundNote.className = "settings-update-confirm__note";
  backgroundNote.append(
    createRendererSettingsIcon("info", 14),
    messages.updateConfirmBackgroundNote,
  );

  const optionLabel = document.createElement("label");
  optionLabel.className = "settings-update-confirm__option";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "settings-update-confirm__checkbox";
  checkbox.checked = true;
  const optionCopy = document.createElement("span");
  optionCopy.className = "settings-update-confirm__option-copy";
  const optionTitle = document.createElement("span");
  optionTitle.className = "settings-update-confirm__option-title";
  optionTitle.textContent = messages.updateConfirmAutoResumeLabel;
  const optionHint = document.createElement("span");
  optionHint.className = "settings-update-confirm__option-hint";
  optionHint.textContent = messages.updateConfirmAutoResumeHint;
  optionCopy.append(optionTitle, optionHint);
  optionLabel.append(checkbox, optionCopy);

  const actions = document.createElement("div");
  actions.className = "settings-credential-dialog__actions settings-update-confirm__actions";

  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.className =
    "settings-command-button settings-command-button--secondary settings-update-confirm__cancel";
  cancelButton.textContent = messages.updateConfirmCancel;

  const restartNowButton = document.createElement("button");
  restartNowButton.type = "button";
  restartNowButton.dataset.confirmAction = "now";
  restartNowButton.textContent = messages.updateConfirmRestartNow;

  const waitIdleButton = document.createElement("button");
  waitIdleButton.type = "button";
  waitIdleButton.dataset.confirmAction = "when-idle";
  waitIdleButton.textContent = messages.updateConfirmRestartWhenIdle;

  actions.append(cancelButton, restartNowButton, waitIdleButton);
  dialog.append(header, listWrap, backgroundNote, optionLabel, actions);

  const refreshElapsedText = (): void => {
    const currentNow = now();
    for (const binding of elapsedBindings) {
      binding.element.textContent = formatUpdateTaskElapsed(currentNow - binding.startedAtMs);
    }
  };

  const renderState = (): void => {
    const allFinished = currentCount <= 0 && currentTasks.length === 0;
    const hasWaitableTask =
      !allFinished &&
      (currentTasks.length === 0 || currentTasks.some((task) => task.waitable !== false));
    const showWaitIdle = supportsRestartWhenIdle && !allFinished;
    const preferWaitIdlePrimary = showWaitIdle && hasWaitableTask;

    dialog.dataset.allFinished = allFinished ? "true" : "false";
    iconBadge.dataset.state = allFinished ? "done" : "running";
    iconBadge.replaceChildren(createRendererSettingsIcon(allFinished ? "check" : "updates", 18));

    heading.textContent = allFinished
      ? messages.updateConfirmAllFinishedTitle
      : messages.updateConfirmRunningTitle;
    detail.textContent = allFinished
      ? messages.updateConfirmAllFinishedDetail
      : messages.updateConfirmRunningDetail.replace("{count}", String(currentCount));

    elapsedBindings = [];
    listWrap.replaceChildren();
    if (allFinished) {
      const done = document.createElement("div");
      done.className = "settings-update-confirm__done";
      done.append(createRendererSettingsIcon("check", 15), messages.updateConfirmAllFinishedDetail);
      listWrap.append(done);
    } else if (currentTasks.length > 0) {
      const list = document.createElement("ul");
      list.className = "settings-update-confirm__list";
      list.setAttribute("role", "list");
      const currentNow = now();
      for (const task of currentTasks) {
        const item = document.createElement("li");
        item.className = "settings-update-confirm__item";
        item.dataset.threadId = task.threadId;
        item.dataset.waitable = task.waitable ? "true" : "false";
        if (task.kind === "subagent") {
          item.dataset.subagent = "true";
        }

        const itemMain = document.createElement("div");
        itemMain.className = "settings-update-confirm__item-main";

        const dot = document.createElement("span");
        dot.className = "settings-update-confirm__dot";
        dot.setAttribute("aria-hidden", "true");

        const titleWrap = document.createElement("div");
        titleWrap.className = "settings-update-confirm__item-copy";

        const titleEl = document.createElement("span");
        titleEl.className = "settings-update-confirm__item-title";
        const trimmedTitle = task.title.trim();
        titleEl.textContent = trimmedTitle || messages.updateConfirmUntitledSession;
        titleEl.title = trimmedTitle || messages.updateConfirmUntitledSession;

        const tags = document.createElement("div");
        tags.className = "settings-update-confirm__tags";

        const harnessBadge = document.createElement("span");
        harnessBadge.className =
          "settings-update-confirm__badge settings-update-confirm__badge--harness";
        harnessBadge.textContent = formatUpdateTaskHarnessLabel(task.harnessId);
        tags.append(harnessBadge);

        if (task.kind === "subagent" || task.parentThreadId) {
          const subagentBadge = document.createElement("span");
          subagentBadge.className =
            "settings-update-confirm__badge settings-update-confirm__badge--subagent";
          subagentBadge.textContent = messages.updateConfirmSubagentBadge;
          tags.append(subagentBadge);
        }

        if (!task.waitable) {
          const notWaitableBadge = document.createElement("span");
          notWaitableBadge.className =
            "settings-update-confirm__badge settings-update-confirm__badge--nonwaitable";
          notWaitableBadge.textContent = messages.updateConfirmNotWaitableBadge;
          tags.append(notWaitableBadge);
        }

        titleWrap.append(titleEl, tags);
        itemMain.append(dot, titleWrap);

        const elapsedEl = document.createElement("span");
        elapsedEl.className = "settings-update-confirm__elapsed";
        elapsedEl.textContent = formatUpdateTaskElapsed(currentNow - task.startedAtMs);
        elapsedBindings.push({ startedAtMs: task.startedAtMs, element: elapsedEl });

        item.append(itemMain, elapsedEl);
        list.append(item);
      }
      listWrap.append(list);
    } else {
      const fallback = document.createElement("div");
      fallback.className = "settings-update-confirm__fallback";
      const dot = document.createElement("span");
      dot.className = "settings-update-confirm__dot";
      dot.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.textContent = messages.updateConfirmFallbackCountRow.replace(
        "{count}",
        String(currentCount),
      );
      fallback.append(dot, label);
      listWrap.append(fallback);
    }

    backgroundNote.hidden = allFinished;
    optionLabel.hidden = allFinished;
    waitIdleButton.hidden = !showWaitIdle;

    if (preferWaitIdlePrimary) {
      waitIdleButton.className = "settings-command-button";
      restartNowButton.className = "settings-command-button settings-command-button--secondary";
    } else {
      waitIdleButton.className = "settings-command-button settings-command-button--secondary";
      restartNowButton.className = "settings-command-button";
    }
  };

  renderState();

  return new Promise((resolve) => {
    let chosenAction: UpdateConfirmAction = "cancel";
    let closed = false;
    let pollInFlight = false;
    let tickTimer: number | undefined;
    let pollTimer: number | undefined;

    const clearTimers = (): void => {
      if (tickTimer !== undefined) {
        hostWindow?.clearInterval(tickTimer);
        tickTimer = undefined;
      }
      if (pollTimer !== undefined) {
        hostWindow?.clearInterval(pollTimer);
        pollTimer = undefined;
      }
    };

    const closeWith = (action: UpdateConfirmAction): void => {
      if (closed) return;
      chosenAction = action;
      clearTimers();
      dialog.close();
    };

    const abort = (): void => closeWith("cancel");
    closeButton.addEventListener("click", () => closeWith("cancel"));
    cancelButton.addEventListener("click", () => closeWith("cancel"));
    restartNowButton.addEventListener("click", () => closeWith("now"));
    waitIdleButton.addEventListener("click", () => closeWith("when-idle"));
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation?.();
      closeWith("cancel");
    });

    const primaryButton =
      !waitIdleButton.hidden && waitIdleButton.className === "settings-command-button"
        ? waitIdleButton
        : restartNowButton;
    primaryButton.setAttribute("autofocus", "");

    if (hostWindow && typeof hostWindow.setInterval === "function") {
      tickTimer = hostWindow.setInterval(() => {
        if (!closed) refreshElapsedText();
      }, ELAPSED_TICK_INTERVAL_MS);

      if (options.pollTasks) {
        const pollTasks = options.pollTasks;
        pollTimer = hostWindow.setInterval(() => {
          if (closed || signal.aborted || pollInFlight) return;
          pollInFlight = true;
          void pollTasks()
            .then((snapshot) => {
              if (closed || signal.aborted || !snapshot) return;
              const nextTasks = snapshot.runningTasks ?? [];
              const nextCount = Math.max(snapshot.runningTaskCount ?? 0, nextTasks.length);
              currentTasks = nextTasks;
              currentCount = nextCount;
              renderState();
            })
            .catch(() => {
              // Keep displaying the last known task snapshot if polling fails transiently.
            })
            .finally(() => {
              pollInFlight = false;
            });
        }, TASK_POLL_INTERVAL_MS);
      }
    }

    dialog.addEventListener(
      "close",
      () => {
        closed = true;
        clearTimers();
        signal.removeEventListener("abort", abort);
        dialog.remove();
        resolve({
          action: signal.aborted ? "cancel" : chosenAction,
          autoResume: checkbox.checked,
        });
      },
      { once: true },
    );
    signal.addEventListener("abort", abort, { once: true });
    container.append(dialog);
    dialog.showModal();
    if (typeof primaryButton.focus === "function") {
      primaryButton.focus();
    }
  });
}

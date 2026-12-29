import type {
  UpdateRestartWhenIdleState,
  UpdateRunningTask,
  UpdateStatusResult,
} from "@codexhost/shared-contracts";

import type { RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";
import { formatUpdateTaskHarnessLabel } from "./update-confirmation.js";
import {
  RENDERER_UPDATE_REQUEST_TIMEOUT_MS,
  runBoundedRendererUpdateRequest,
} from "./update-request.js";

export const UPDATE_WAITING_POLL_INTERVAL_MS = 3_000;
export const UPDATE_WAITING_CHANGED_EVENT = "codexhost:update-waiting-changed";

export interface UpdateWaitingChangedDetail {
  readonly restartWhenIdle: UpdateRestartWhenIdleState | null;
  readonly version: string | null;
}

export function dispatchUpdateWaitingChanged(
  window: Window | null | undefined,
  detail: UpdateWaitingChangedDetail,
): void {
  if (!window || typeof window.dispatchEvent !== "function") return;
  const EventCtor = (window as Window & typeof globalThis).CustomEvent;
  if (typeof EventCtor !== "function") return;
  try {
    window.dispatchEvent(
      new EventCtor<UpdateWaitingChangedDetail>(UPDATE_WAITING_CHANGED_EVENT, { detail }),
    );
  } catch {
    // Ignore restricted event environments.
  }
}

export interface RenderUpdateWaitingPanelOptions {
  readonly waiting: UpdateRestartWhenIdleState;
  readonly targetVersion?: string | null | undefined;
  readonly runningTasks?: readonly UpdateRunningTask[] | undefined;
  readonly messages: RendererSettingsMessages;
  readonly busy?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly onRestartNow: () => void;
  readonly onCancelWaiting: () => void;
}

export function renderUpdateWaitingPanel(
  panel: HTMLElement,
  options: RenderUpdateWaitingPanelOptions,
): void {
  const { waiting, targetVersion, runningTasks, messages, busy = false, error } = options;
  const document = panel.ownerDocument;
  panel.dataset.updateState = "waiting-for-idle";
  delete panel.dataset.inline;
  panel.replaceChildren();

  const head = document.createElement("div");
  head.className = "settings-update-panel__head";
  const lead = document.createElement("div");
  lead.className = "settings-update-panel__lead settings-update-waiting__lead";

  const spinner = document.createElement("span");
  spinner.className = "settings-update-waiting__spinner";
  spinner.setAttribute("aria-hidden", "true");

  const title = document.createElement("strong");
  title.className = "settings-update-panel__title";
  title.textContent =
    waiting.waitingCount > 0
      ? messages.updateWaitingForIdleTitle.replace("{count}", String(waiting.waitingCount))
      : messages.updateWaitingForIdleZeroTitle;

  lead.append(spinner, title);
  head.append(lead);

  if (waiting.autoResume) {
    const autoResumeTag = document.createElement("span");
    autoResumeTag.className = "settings-update-waiting__pill";
    autoResumeTag.textContent = messages.updateWaitingAutoResumeOn;
    head.append(autoResumeTag);
  }

  panel.append(head);

  const summary = document.createElement("p");
  summary.className = "settings-update-summary";
  summary.textContent = targetVersion
    ? messages.updateWaitingForIdleDetailWithVersion.replace("{version}", targetVersion)
    : messages.updateWaitingForIdleDetail;
  panel.append(summary);

  const displayTasks = (runningTasks ?? [])
    .filter((task) => task.waitable !== false)
    .slice(0, waiting.waitingCount > 0 ? Math.min(4, waiting.waitingCount) : 4);
  if (displayTasks.length > 0) {
    const chipList = document.createElement("div");
    chipList.className = "settings-update-waiting__tasks";
    for (const task of displayTasks) {
      const chip = document.createElement("span");
      chip.className = "settings-update-waiting__task-chip";
      const dot = document.createElement("span");
      dot.className = "settings-update-confirm__dot";
      dot.setAttribute("aria-hidden", "true");
      const name = document.createElement("span");
      name.className = "settings-update-waiting__task-name";
      name.textContent = task.title.trim() || messages.updateConfirmUntitledSession;
      const harness = document.createElement("span");
      harness.className = "settings-update-waiting__task-harness";
      harness.textContent = formatUpdateTaskHarnessLabel(task.harnessId);
      chip.append(dot, name, harness);
      chipList.append(chip);
    }
    panel.append(chipList);
  }

  const actions = document.createElement("div");
  actions.className = "settings-update-actions";

  const restartNowBtn = document.createElement("button");
  restartNowBtn.type = "button";
  restartNowBtn.className = "settings-command-button";
  restartNowBtn.dataset.waitingAction = "restart-now";
  restartNowBtn.disabled = busy;
  restartNowBtn.textContent = messages.updateWaitingRestartNow;
  restartNowBtn.addEventListener("click", () => options.onRestartNow());

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "settings-command-button settings-command-button--secondary";
  cancelBtn.dataset.waitingAction = "cancel";
  cancelBtn.disabled = busy;
  cancelBtn.textContent = messages.updateWaitingCancel;
  cancelBtn.addEventListener("click", () => options.onCancelWaiting());

  actions.append(restartNowBtn, cancelBtn);
  panel.append(actions);

  if (error) {
    const errorEl = document.createElement("p");
    errorEl.className = "settings-update-error";
    errorEl.textContent = error;
    panel.append(errorEl);
  }
}

/** Polls update status every 3 seconds while waiting for active sessions to finish. */
export function createUpdateWaitingPoll(
  context: RendererSettingsPageMountContext,
  handlers: {
    onStatusResult(result: UpdateStatusResult): void;
  },
): {
  start(readStatus: () => Promise<UpdateStatusResult>): void;
  stop(): void;
  dispose(): void;
} {
  const window = context.content.ownerDocument.defaultView;
  let timer: number | undefined;
  let disposed = false;
  let activeRead: (() => Promise<UpdateStatusResult>) | null = null;
  let inFlight = false;
  let pendingReschedule = false;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      window?.clearTimeout(timer);
      timer = undefined;
    }
  };

  const schedule = (): void => {
    clearTimer();
    if (disposed || context.signal.aborted || !activeRead || !window) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (disposed || context.signal.aborted || !activeRead) return;
      if (inFlight) {
        pendingReschedule = true;
        return;
      }
      pendingReschedule = false;
      const readStatus = activeRead;
      inFlight = true;
      void runBoundedRendererUpdateRequest(
        readStatus,
        context.signal,
        RENDERER_UPDATE_REQUEST_TIMEOUT_MS,
      )
        .then((result) => {
          inFlight = false;
          if (disposed || context.signal.aborted || !activeRead) return;
          if (activeRead !== readStatus) {
            if (pendingReschedule || timer === undefined) {
              pendingReschedule = false;
              schedule();
            }
            return;
          }
          handlers.onStatusResult(result);
          if (activeRead === readStatus) schedule();
        })
        .catch(() => {
          inFlight = false;
          if (disposed || context.signal.aborted || !activeRead) return;
          if (activeRead !== readStatus) {
            if (pendingReschedule || timer === undefined) {
              pendingReschedule = false;
              schedule();
            }
            return;
          }
          schedule();
        });
    }, UPDATE_WAITING_POLL_INTERVAL_MS);
  };

  return {
    start(readStatus) {
      if (disposed || context.signal.aborted) return;
      activeRead = readStatus;
      pendingReschedule = false;
      schedule();
    },
    stop() {
      activeRead = null;
      pendingReschedule = false;
      clearTimer();
    },
    dispose() {
      disposed = true;
      activeRead = null;
      pendingReschedule = false;
      clearTimer();
    },
  };
}

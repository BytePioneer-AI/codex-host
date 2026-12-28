import type {
  UpdateRecoveryDismissResult,
  UpdateRecoverySnapshot,
  UpdateRecoveryThreadStatus,
} from "../renderer-update-client.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";
import { formatUpdateTaskHarnessLabel } from "./update-confirmation.js";

export const UPDATE_RECOVERY_POLL_INTERVAL_MS = 3_000;

export interface UpdateRecoveryBannerClient {
  readUpdateRecovery?(): Promise<UpdateRecoverySnapshot | null>;
  dismissUpdateRecovery?(): Promise<UpdateRecoveryDismissResult>;
}

function hasActiveRecovery(snapshot: UpdateRecoverySnapshot | null): boolean {
  return Boolean(
    snapshot &&
    !snapshot.dismissed &&
    snapshot.threads.some((thread) => thread.status === "pending" || thread.status === "resuming"),
  );
}

function recoveryStatusLabel(
  status: UpdateRecoveryThreadStatus,
  messages: RendererSettingsMessages,
): string {
  switch (status) {
    case "pending":
      return messages.updateRecoveryStatusPending;
    case "resuming":
      return messages.updateRecoveryStatusResuming;
    case "resumed":
      return messages.updateRecoveryStatusResumed;
    case "failed":
      return messages.updateRecoveryStatusFailed;
    case "manual":
      return messages.updateRecoveryStatusManual;
  }
}

function resolveRecoveryHeadline(
  snapshot: UpdateRecoverySnapshot,
  messages: RendererSettingsMessages,
): { readonly tone: "resuming" | "resumed" | "interrupted"; readonly text: string } {
  const count = String(snapshot.threads.length);
  const hasActiveResuming = snapshot.threads.some(
    (thread) => thread.status === "pending" || thread.status === "resuming",
  );
  const allResumed =
    snapshot.threads.length > 0 && snapshot.threads.every((thread) => thread.status === "resumed");
  if (snapshot.autoResume && hasActiveResuming) {
    return {
      tone: "resuming",
      text: messages.updateRecoveryResumingTitle
        .replace("{version}", snapshot.toVersion)
        .replace("{count}", count),
    };
  }
  if (snapshot.autoResume && allResumed) {
    return {
      tone: "resumed",
      text: messages.updateRecoveryResumedTitle
        .replace("{version}", snapshot.toVersion)
        .replace("{count}", count),
    };
  }
  return {
    tone: "interrupted",
    text: messages.updateRecoveryInterruptedTitle
      .replace("{version}", snapshot.toVersion)
      .replace("{count}", count),
  };
}

/**
 * Mounts a lightweight, dismissible post-restart recovery banner when the Host
 * reports interrupted or auto-resuming sessions from the last update restart.
 * Silently stays hidden if the backend does not expose the recovery endpoints.
 */
export function createUpdateRecoveryBanner(options: {
  readonly document: Document;
  readonly messages: RendererSettingsMessages;
  readonly signal: AbortSignal;
  readonly getClient: () => UpdateRecoveryBannerClient | null;
  readonly onOpenThread?: ((threadId: string) => void) | undefined;
}): { readonly element: HTMLElement; refresh(): void } {
  const { document, messages, signal, getClient, onOpenThread } = options;
  const section = document.createElement("section");
  section.className = "settings-update-recovery";
  section.setAttribute("role", "status");
  section.hidden = true;

  let expanded = false;
  let currentSnapshot: UpdateRecoverySnapshot | null = null;
  let pollTimer: number | undefined;
  let refreshToken = 0;

  const view = document.defaultView;

  const clearPoll = (): void => {
    if (pollTimer !== undefined) {
      view?.clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  if (signal.aborted) {
    clearPoll();
  } else {
    signal.addEventListener("abort", clearPoll, { once: true });
  }

  const schedulePollIfActive = (): void => {
    clearPoll();
    if (signal.aborted || !view || !hasActiveRecovery(currentSnapshot)) return;
    pollTimer = view.setTimeout(() => {
      pollTimer = undefined;
      refresh();
    }, UPDATE_RECOVERY_POLL_INTERVAL_MS);
  };

  const render = (): void => {
    section.replaceChildren();
    if (!currentSnapshot || currentSnapshot.dismissed || currentSnapshot.threads.length === 0) {
      section.hidden = true;
      return;
    }

    const snapshot = currentSnapshot;
    const headline = resolveRecoveryHeadline(snapshot, messages);
    section.hidden = false;
    section.dataset.tone = headline.tone;

    const top = document.createElement("div");
    top.className = "settings-update-recovery__top";

    const lead = document.createElement("div");
    lead.className = "settings-update-recovery__lead";
    if (headline.tone === "resuming") {
      const spinner = document.createElement("span");
      spinner.className = "settings-update-waiting__spinner";
      spinner.setAttribute("aria-hidden", "true");
      lead.append(spinner);
    } else {
      lead.append(createRendererSettingsIcon(headline.tone === "resumed" ? "check" : "info", 15));
    }
    const text = document.createElement("span");
    text.className = "settings-update-recovery__title";
    text.textContent = headline.text;
    lead.append(text);

    const controls = document.createElement("div");
    controls.className = "settings-update-recovery__actions";

    const toggleButton = document.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = "settings-update-recovery__toggle";
    toggleButton.setAttribute("aria-expanded", String(expanded));
    toggleButton.textContent = expanded
      ? messages.updateRecoveryHideDetails
      : messages.updateRecoveryShowDetails;
    toggleButton.addEventListener("click", () => {
      expanded = !expanded;
      render();
    });

    const dismissButton = document.createElement("button");
    dismissButton.type = "button";
    dismissButton.className = "settings-update-recovery__dismiss";
    dismissButton.setAttribute("aria-label", messages.updateRecoveryDismiss);
    dismissButton.title = messages.updateRecoveryDismiss;
    dismissButton.append(createRendererSettingsIcon("close", 14));
    dismissButton.addEventListener("click", () => {
      const previousSnapshot = currentSnapshot;
      refreshToken += 1;
      clearPoll();
      currentSnapshot = null;
      section.hidden = true;
      section.replaceChildren();
      const client = getClient();
      if (client?.dismissUpdateRecovery) {
        void client
          .dismissUpdateRecovery()
          .then((result) => {
            if (signal.aborted || result.dismissed) return;
            currentSnapshot = previousSnapshot;
            render();
            schedulePollIfActive();
          })
          .catch(() => {
            if (signal.aborted) return;
            currentSnapshot = previousSnapshot;
            render();
            schedulePollIfActive();
          });
      }
    });

    controls.append(toggleButton, dismissButton);
    top.append(lead, controls);
    section.append(top);

    if (expanded) {
      const list = document.createElement("ul");
      list.className = "settings-update-recovery__list";
      list.setAttribute("role", "list");
      for (const thread of snapshot.threads) {
        const item = document.createElement("li");
        item.className = "settings-update-recovery__item";
        item.dataset.status = thread.status;

        const info = document.createElement("div");
        info.className = "settings-update-recovery__item-info";

        const title = document.createElement("span");
        title.className = "settings-update-recovery__item-title";
        title.textContent = thread.title.trim() || messages.updateConfirmUntitledSession;

        const meta = document.createElement("div");
        meta.className = "settings-update-confirm__tags";

        const harnessTag = document.createElement("span");
        harnessTag.className =
          "settings-update-confirm__badge settings-update-confirm__badge--harness";
        harnessTag.textContent = formatUpdateTaskHarnessLabel(thread.harnessId);
        meta.append(harnessTag);

        const statusTag = document.createElement("span");
        statusTag.className = `settings-update-recovery__status settings-update-recovery__status--${thread.status}`;
        statusTag.textContent = recoveryStatusLabel(thread.status, messages);
        meta.append(statusTag);

        info.append(title, meta);
        if (thread.error) {
          const errorEl = document.createElement("p");
          errorEl.className = "settings-update-recovery__error";
          errorEl.textContent = thread.error;
          info.append(errorEl);
        }

        item.append(info);

        if (onOpenThread) {
          const openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = "settings-update-recovery__open";
          openBtn.textContent = messages.updateRecoveryOpenSession;
          openBtn.addEventListener("click", () => onOpenThread(thread.threadId));
          item.append(openBtn);
        } else {
          const link = document.createElement("a");
          link.className = "settings-update-recovery__open";
          link.href = `/?session=${encodeURIComponent(thread.threadId)}`;
          link.textContent = messages.updateRecoveryOpenSession;
          item.append(link);
        }

        list.append(item);
      }
      section.append(list);
    }
  };

  const refresh = (): void => {
    clearPoll();
    const client = getClient();
    if (!client?.readUpdateRecovery || signal.aborted) return;
    const token = ++refreshToken;
    void client
      .readUpdateRecovery()
      .then((snapshot) => {
        if (signal.aborted || token !== refreshToken) return;
        currentSnapshot = snapshot;
        render();
        schedulePollIfActive();
      })
      .catch(() => {
        if (signal.aborted || token !== refreshToken) return;
        currentSnapshot = null;
        render();
        clearPoll();
      });
  };

  return { element: section, refresh };
}

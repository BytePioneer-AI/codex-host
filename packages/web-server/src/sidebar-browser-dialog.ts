/**
 * First-class native JavaScript dialog (`alert`, `confirm`, `prompt`, `beforeunload`) manager
 * for one collaborative `SidebarBrowserTab` page.
 *
 * Binds a single Playwright `page.on("dialog", ...)` listener so dialogs are never silently
 * auto-dismissed, supports non-blocking action racing so triggers do not hang until timeout,
 * and builds non-blocking observations while the page JS thread is paused by a native modal.
 */

import type { Dialog, Page } from "playwright-core";
import type {
  SidebarBrowserActionObservation,
  SidebarBrowserDialogType,
  SidebarBrowserPendingDialog,
} from "@codexhost/shared-contracts";
import type {
  ActionDiagnosticsWindow,
  BrowserDiagnosticsLog,
} from "./sidebar-browser-diagnostics.ts";

const MAX_DIALOG_TEXT_CHARS = 4096;
const MAX_CLEAR_CHAIN = 8;
const CLEAR_DISMISS_TIMEOUT_MS = 2_000;

async function dismissDialogBounded(dialog: Dialog, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(() => dialog.dismiss())
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface ActivePendingDialog {
  readonly generation: number;
  readonly summary: SidebarBrowserPendingDialog;
  readonly dialog: Dialog;
  handled: boolean;
}

interface DialogWaiter {
  readonly sinceGeneration: number;
  readonly onDialog: (summary: SidebarBrowserPendingDialog) => void;
  readonly onCancel: (error: Error) => void;
}

export class DialogWaitCancelledError extends Error {
  constructor(message = "Native dialog wait was cancelled") {
    super(message);
    this.name = "DialogWaitCancelledError";
  }
}

export type DialogRaceOutcome<T> =
  | { readonly kind: "completed"; readonly value: T }
  | { readonly kind: "dialog"; readonly dialog: SidebarBrowserPendingDialog };

function normalizeDialogType(raw: string): SidebarBrowserDialogType {
  if (raw === "alert" || raw === "confirm" || raw === "prompt" || raw === "beforeunload") {
    return raw;
  }
  return "alert";
}

function clipDialogText(value: string): string {
  return value.length > MAX_DIALOG_TEXT_CHARS ? value.slice(0, MAX_DIALOG_TEXT_CHARS) : value;
}

/**
 * Manages the active native modal dialog lifecycle for a single Playwright `Page` instance.
 */
export class SidebarBrowserDialogManager {
  private active: ActivePendingDialog | undefined;
  private generationValue = 0;
  private disposed = false;
  private inFlightClear: Promise<void> | undefined;
  private readonly waiters = new Set<DialogWaiter>();
  private readonly nowFn: () => number;

  private readonly handleDialogEvent = (dialog: Dialog): void => {
    if (this.disposed || this.page.isClosed()) {
      void dialog.dismiss().catch(() => undefined);
      return;
    }
    const previous = this.active;
    if (previous !== undefined && !previous.handled) {
      previous.handled = true;
    }
    this.generationValue += 1;
    const summary: SidebarBrowserPendingDialog = {
      type: normalizeDialogType(dialog.type()),
      message: clipDialogText(dialog.message()),
      defaultValue: clipDialogText(dialog.defaultValue()),
      openedAt: this.nowFn(),
    };
    this.active = {
      generation: this.generationValue,
      summary,
      dialog,
      handled: false,
    };
    for (const waiter of [...this.waiters]) {
      if (this.generationValue > waiter.sinceGeneration) {
        this.waiters.delete(waiter);
        waiter.onDialog(summary);
      }
    }
  };

  constructor(
    private readonly page: Page,
    options: { readonly now?: () => number } = {},
  ) {
    this.nowFn = options.now ?? (() => Date.now());
    this.page.on("dialog", this.handleDialogEvent);
  }

  get generation(): number {
    return this.generationValue;
  }

  get pendingDialog(): SidebarBrowserPendingDialog | undefined {
    const current = this.active;
    if (current === undefined || current.handled) return undefined;
    if (this.disposed || this.page.isClosed()) {
      current.handled = true;
      this.active = undefined;
      return undefined;
    }
    return current.summary;
  }

  get hasPendingDialog(): boolean {
    return this.pendingDialog !== undefined;
  }

  /** Wait for a dialog opened after `sinceGeneration` (resolves immediately if already open). */
  waitForDialogSince(
    sinceGeneration: number,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<SidebarBrowserPendingDialog | undefined> {
    const current = this.active;
    if (
      current !== undefined &&
      !current.handled &&
      current.generation > sinceGeneration &&
      !this.disposed &&
      !this.page.isClosed()
    ) {
      return Promise.resolve(current.summary);
    }
    if (this.disposed || this.page.isClosed()) {
      return Promise.resolve(undefined);
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new DialogWaitCancelledError("Aborted"),
      );
    }

    return new Promise<SidebarBrowserPendingDialog | undefined>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new DialogWaitCancelledError("Aborted"),
        );
      };

      const waiter: DialogWaiter = {
        sinceGeneration,
        onDialog: (summary) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(summary);
        },
        onCancel: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };

      this.waiters.add(waiter);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(
          () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(undefined);
          },
          Math.max(0, options.timeoutMs),
        );
      }
    });
  }

  /**
   * Race an action that may trigger a synchronous native JS dialog against the dialog-open signal.
   * When a dialog opens before the action completes, aborts `actionSignal` immediately, returns
   * the dialog summary without waiting for the paused action, and suppresses late rejections.
   */
  async raceWithDialog<T>(
    sinceGeneration: number,
    startAction: (actionSignal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<DialogRaceOutcome<T>> {
    const existing = this.active;
    if (
      existing !== undefined &&
      !existing.handled &&
      existing.generation > sinceGeneration &&
      !this.disposed &&
      !this.page.isClosed()
    ) {
      return { kind: "dialog", dialog: existing.summary };
    }

    const actionController = new AbortController();
    const onExternalAbort = () => {
      if (!actionController.signal.aborted) {
        actionController.abort(signal?.reason);
      }
    };
    if (signal?.aborted) {
      onExternalAbort();
    } else {
      signal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    const actionPromise = startAction(actionController.signal);
    return await new Promise<DialogRaceOutcome<T>>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        signal?.removeEventListener("abort", onExternalAbort);
        this.waiters.delete(waiter);
      };

      const abortForDialog = () => {
        if (!actionController.signal.aborted) {
          actionController.abort(new DialogWaitCancelledError("Native dialog opened"));
        }
      };

      const waiter: DialogWaiter = {
        sinceGeneration,
        onDialog: (summary) => {
          if (settled) return;
          settled = true;
          cleanup();
          abortForDialog();
          // The underlying Playwright action remains pending until the dialog is dismissed/accepted.
          void actionPromise.catch(() => undefined);
          resolve({ kind: "dialog", dialog: summary });
        },
        onCancel: () => {
          // Wait cancellation (takeover/close) lets the underlying action reject with its real cause.
        },
      };

      this.waiters.add(waiter);

      actionPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          const opened = this.active;
          if (
            opened !== undefined &&
            !opened.handled &&
            opened.generation > sinceGeneration &&
            !this.disposed &&
            !this.page.isClosed()
          ) {
            abortForDialog();
            resolve({ kind: "dialog", dialog: opened.summary });
            return;
          }
          resolve({ kind: "completed", value });
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          const opened = this.active;
          if (
            !signal?.aborted &&
            opened !== undefined &&
            !opened.handled &&
            opened.generation > sinceGeneration &&
            !this.disposed &&
            !this.page.isClosed()
          ) {
            abortForDialog();
            resolve({ kind: "dialog", dialog: opened.summary });
            return;
          }
          reject(error);
        },
      );
    });
  }

  /**
   * Accept or dismiss the currently pending native dialog.
   * Returns the handled dialog summary, or `undefined` when no dialog is pending (or wait timed out).
   */
  async respond(options: {
    readonly decision: "accept" | "dismiss";
    readonly promptText?: string | undefined;
    readonly waitTimeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<SidebarBrowserPendingDialog | undefined> {
    if (!this.hasPendingDialog) {
      if (options.waitTimeoutMs !== undefined && options.waitTimeoutMs > 0) {
        const awaited = await this.waitForDialogSince(this.generationValue, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          timeoutMs: options.waitTimeoutMs,
        });
        if (awaited === undefined) return undefined;
      } else {
        return undefined;
      }
    }

    const current = this.active;
    if (current === undefined || current.handled || this.disposed || this.page.isClosed()) {
      this.active = undefined;
      return undefined;
    }

    current.handled = true;
    this.active = undefined;

    if (options.decision === "accept") {
      await (options.promptText === undefined
        ? current.dialog.accept()
        : current.dialog.accept(options.promptText));
    } else {
      await current.dialog.dismiss();
    }
    return current.summary;
  }

  /** Safely dismiss any residual pending dialog (e.g. on takeover or navigation) without detaching listener. */
  async clear(reason = "Dialog cleared"): Promise<void> {
    const cancelError = new DialogWaitCancelledError(reason);
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter.onCancel(cancelError);
    }
    if (this.inFlightClear !== undefined) {
      await this.inFlightClear;
      return;
    }
    const clearing = (async () => {
      for (let attempt = 0; attempt < MAX_CLEAR_CHAIN; attempt += 1) {
        const current = this.active;
        if (current === undefined || current.handled) {
          this.active = undefined;
          break;
        }
        current.handled = true;
        this.active = undefined;
        if (this.page.isClosed()) break;
        try {
          await dismissDialogBounded(current.dialog, CLEAR_DISMISS_TIMEOUT_MS);
        } catch {
          // Underlying page or dialog may already be detached; never block cleanup.
        }
      }
      if (this.active !== undefined && (this.active.handled || this.page.isClosed())) {
        this.active = undefined;
      }
    })();
    this.inFlightClear = clearing;
    try {
      await clearing;
    } finally {
      if (this.inFlightClear === clearing) {
        this.inFlightClear = undefined;
      }
    }
  }

  /** Permanently detach the page listener and dismiss any residual pending dialog. */
  async dispose(reason = "Dialog manager disposed"): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.page.off("dialog", this.handleDialogEvent);
    await this.clear(reason);
  }
}

export function formatPendingDialogSnapshotText(dialog: SidebarBrowserPendingDialog): string {
  const defaultPart =
    dialog.type === "prompt" && dialog.defaultValue.length > 0
      ? ` default=${JSON.stringify(dialog.defaultValue)}`
      : "";
  return [
    `[native-dialog type=${dialog.type}${defaultPart}]`,
    `message: ${JSON.stringify(dialog.message)}`,
    `action required: run 'codexhost browser dialog accept [text]' or 'codexhost browser dialog dismiss'`,
  ].join("\n");
}

export function buildPendingDialogObservation(input: {
  readonly dialog: SidebarBrowserPendingDialog;
  readonly rev: string;
  readonly previousRev?: string | undefined;
  readonly diagnostics?: BrowserDiagnosticsLog | undefined;
  readonly actionWindow?: ActionDiagnosticsWindow | undefined;
}): SidebarBrowserActionObservation {
  const errors =
    input.diagnostics && input.actionWindow
      ? input.diagnostics.peekWindowErrors(input.actionWindow)
      : { failedRequests: [], pageErrors: [], consoleErrors: [] };
  if (input.diagnostics && input.actionWindow) {
    input.diagnostics.endActionWindow(input.actionWindow);
  }
  return {
    rev: input.rev,
    ...(input.previousRev === undefined ? {} : { previousRev: input.previousRev }),
    settled: false,
    hasErrors:
      errors.failedRequests.length > 0 ||
      errors.pageErrors.length > 0 ||
      errors.consoleErrors.length > 0,
    modalScoped: true,
    pendingDialog: input.dialog,
    failedRequests: errors.failedRequests,
    pendingRequests: [],
    pageErrors: errors.pageErrors,
    consoleErrors: errors.consoleErrors,
    snapshot: {
      mode: "full",
      text: formatPendingDialogSnapshotText(input.dialog),
      truncated: false,
      modalScoped: true,
    },
  };
}

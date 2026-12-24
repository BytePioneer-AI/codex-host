import { RECOVERY_MAX_RELOADS, RECOVERY_WINDOW_MS } from "../../shared/contracts.js";
import { classifyNavigation } from "./security.js";
import type { ShellPage, ShellStatus } from "./types.js";

export const CRASH_LOOP_ERROR_MESSAGE =
  "The WebView renderer process terminated repeatedly. Click Retry to reload.";

export const CRASH_LOOP_ERROR_MESSAGE_ZH = "渲染进程反复异常退出，请点击「重试」重新加载。";

export const OOM_CRASH_LOOP_ERROR_MESSAGE =
  "The renderer process ran out of memory and terminated repeatedly. Close unused tabs or windows, then click Retry to reload.";

export const OOM_CRASH_LOOP_ERROR_MESSAGE_ZH =
  "渲染进程内存耗尽并反复退出。请关闭部分窗口或会话后，点击「重试」重新加载。";

export const CRASH_RETRY_SENTINEL_URL = "http://codexhost-retry.invalid/retry";
export const CRASH_CLOSE_SENTINEL_URL = "http://codexhost-retry.invalid/close";

export type ShellWindowKind = "main" | "session" | "preview" | "extension";

export interface RenderProcessGoneInfo {
  readonly reason: string;
  readonly exitCode: number;
  readonly pid: number | null;
}

export interface ChildProcessGoneInfo {
  readonly type: string;
  readonly reason: string;
  readonly exitCode: number;
  readonly serviceName: string | null;
}

export interface RecoveryDecisionOptions {
  readonly reason?: string | null;
  readonly locale?: string | null;
}

export type CircuitBreakerDecision =
  | { readonly type: "recover"; readonly attemptsInWindow: number }
  | { readonly type: "trip"; readonly attemptsInWindow: number; readonly message: string }
  | { readonly type: "ignore" };

export type RecoveryAction =
  | { type: "ignore" }
  | { type: "reload_current_web" }
  | { type: "navigate_web_login"; url: string }
  | { type: "restart_web" }
  | { type: "reload_loading"; status: ShellStatus }
  | { type: "reload_onboarding" }
  | { type: "trip_circuit_breaker"; message: string };

const ABORTED_MESSAGE_PREFIX = /^\s*ERR_ABORTED(?:\s*\(-3\))?(?:\s|$)/u;

export function isAbortedLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as { code?: unknown; errno?: unknown; message?: unknown };
  if (record.code === "ERR_ABORTED" || record.errno === -3) {
    return true;
  }
  return typeof record.message === "string" && ABORTED_MESSAGE_PREFIX.test(record.message);
}

export function isOomTerminationReason(reason: string | null | undefined): boolean {
  return reason === "oom" || reason === "memory-eviction";
}

export function safeGetOsProcessId(
  webContents: { getOSProcessId?: () => number; isDestroyed?: () => boolean } | null | undefined,
): number | null {
  if (!webContents || typeof webContents.getOSProcessId !== "function") {
    return null;
  }
  try {
    if (typeof webContents.isDestroyed === "function" && webContents.isDestroyed()) {
      return null;
    }
    const pid = webContents.getOSProcessId();
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function normalizeRenderProcessGoneDetails(
  details: { reason?: unknown; exitCode?: unknown } | null | undefined,
  pid: number | null,
): RenderProcessGoneInfo {
  const reason =
    typeof details?.reason === "string" && details.reason.trim().length > 0
      ? details.reason.trim()
      : "unknown";
  const exitCode =
    typeof details?.exitCode === "number" && Number.isFinite(details.exitCode)
      ? Math.trunc(details.exitCode)
      : -1;
  return { reason, exitCode, pid };
}

export function formatCrashLoopErrorMessage(
  reason?: string | null,
  locale?: string | null,
): string {
  const zh = typeof locale === "string" && locale.trim().toLowerCase().startsWith("zh");
  if (isOomTerminationReason(reason)) {
    return zh ? OOM_CRASH_LOOP_ERROR_MESSAGE_ZH : OOM_CRASH_LOOP_ERROR_MESSAGE;
  }
  return zh ? CRASH_LOOP_ERROR_MESSAGE_ZH : CRASH_LOOP_ERROR_MESSAGE;
}

/**
 * Per-window 60-second sliding-window circuit breaker for renderer process crashes.
 * Allows up to `maxRecoveries` automatic recoveries within `windowMs`, then trips
 * until explicitly reset (for example, by a user-triggered Retry action).
 */
export class CrashCircuitBreaker {
  private readonly recentTerminations: number[] = [];
  private circuitTripped = false;

  constructor(
    private readonly windowMs = RECOVERY_WINDOW_MS,
    private readonly maxRecoveries = RECOVERY_MAX_RELOADS,
  ) {}

  isTripped(): boolean {
    return this.circuitTripped;
  }

  reset(): void {
    this.recentTerminations.length = 0;
    this.circuitTripped = false;
  }

  clearTripped(): void {
    this.circuitTripped = false;
  }

  recordCrash(nowMs = Date.now(), options: RecoveryDecisionOptions = {}): CircuitBreakerDecision {
    if (this.circuitTripped) {
      return { type: "ignore" };
    }

    while (
      this.recentTerminations.length > 0 &&
      nowMs - this.recentTerminations[0] >= this.windowMs
    ) {
      this.recentTerminations.shift();
    }

    if (this.recentTerminations.length >= this.maxRecoveries) {
      this.circuitTripped = true;
      return {
        type: "trip",
        attemptsInWindow: this.recentTerminations.length,
        message: formatCrashLoopErrorMessage(options.reason, options.locale),
      };
    }

    this.recentTerminations.push(nowMs);
    return {
      type: "recover",
      attemptsInWindow: this.recentTerminations.length,
    };
  }
}

/**
 * 60-second sliding-window circuit breaker for main-window renderer crashes (`render-process-gone`).
 * Allows up to 3 automatic recoveries within 60 seconds; ignores hibernated/dormant pages.
 */
export class WebContentRecovery {
  private readonly breaker: CrashCircuitBreaker;

  constructor(windowMs = RECOVERY_WINDOW_MS, maxRecoveries = RECOVERY_MAX_RELOADS) {
    this.breaker = new CrashCircuitBreaker(windowMs, maxRecoveries);
  }

  isTripped(): boolean {
    return this.breaker.isTripped();
  }

  reset(): void {
    this.breaker.reset();
  }

  clearTripped(): void {
    this.breaker.clearTripped();
  }

  decide(
    page: ShellPage,
    homeLogin: string | null,
    activeOrigin: string | null,
    currentUrl: string | null,
    nowMs = Date.now(),
    options: RecoveryDecisionOptions = {},
  ): RecoveryAction {
    if (page.kind === "dormant" || page.kind === "hibernated") {
      return { type: "ignore" };
    }

    const decision = this.breaker.recordCrash(nowMs, options);
    if (decision.type === "ignore") {
      return { type: "ignore" };
    }
    if (decision.type === "trip") {
      return {
        type: "trip_circuit_breaker",
        message: decision.message,
      };
    }

    if (page.kind === "web") {
      if (currentUrl && classifyNavigation(currentUrl, homeLogin, activeOrigin) === "web") {
        return { type: "reload_current_web" };
      }
      if (homeLogin) {
        return { type: "navigate_web_login", url: homeLogin };
      }
      return { type: "restart_web" };
    }

    if (page.kind === "loading") {
      return { type: "reload_loading", status: page.status };
    }

    return { type: "reload_onboarding" };
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export interface CrashRecoveryPageOptions {
  readonly windowKind: Exclude<ShellWindowKind, "main">;
  readonly reason?: string | null;
  readonly locale?: string | null;
  readonly allowRetry?: boolean;
  readonly allowClose?: boolean;
  readonly compact?: boolean;
}

/**
 * Builds a self-contained static HTML `data:` URL for secondary windows after their
 * crash circuit breaker trips. Uses zero JavaScript (compatible with `javascript: false`
 * preview windows) and emits no tokens or private paths.
 */
export function buildCrashRecoveryHtmlDataUrl(options: CrashRecoveryPageOptions): string {
  const zh =
    typeof options.locale === "string" && options.locale.trim().toLowerCase().startsWith("zh");
  const isOom = isOomTerminationReason(options.reason);
  const allowRetry = options.allowRetry !== false;
  const allowClose = options.allowClose === true;
  const compact = options.compact === true;

  const title = isOom
    ? zh
      ? "渲染进程内存耗尽"
      : "Renderer out of memory"
    : zh
      ? "页面渲染进程已停止"
      : "Page renderer stopped";

  const description = allowRetry
    ? formatCrashLoopErrorMessage(options.reason, options.locale)
    : zh
      ? "当前页面地址已失效或无法安全恢复，请关闭此窗口后重新打开。"
      : "This window cannot be safely reloaded. Close the window and open it again.";

  const retryLabel = zh ? "重试" : "Retry";
  const closeLabel = zh ? "关闭" : "Close";

  const actionsHtml = [
    allowRetry
      ? `<a class="btn primary" href="${CRASH_RETRY_SENTINEL_URL}">${escapeHtml(retryLabel)}</a>`
      : "",
    allowClose
      ? `<a class="btn secondary" href="${CRASH_CLOSE_SENTINEL_URL}">${escapeHtml(closeLabel)}</a>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  const html = `<!doctype html><html lang="${zh ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>:root{color-scheme:light dark;--bg:#f7f7f8;--card:#ffffff;--fg:#18181b;--muted:#52525b;--border:rgba(24,24,27,.12);--btn:#18181b;--btn-fg:#ffffff;--btn2:#f4f4f5;--btn2-fg:#18181b}@media(prefers-color-scheme:dark){:root{--bg:#151517;--card:#1e1f23;--fg:#f4f4f5;--muted:#a1a1aa;--border:rgba(255,255,255,.14);--btn:#f4f4f5;--btn-fg:#151517;--btn2:#27272a;--btn2-fg:#f4f4f5}}*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;background:var(--bg);color:var(--fg)}body{display:flex;align-items:center;justify-content:center;padding:${compact ? "10px" : "24px"}}.card{width:100%;max-width:${compact ? "280px" : "420px"};padding:${compact ? "14px" : "24px"};border-radius:${compact ? "12px" : "14px"};background:var(--card);border:1px solid var(--border);box-shadow:0 8px 24px rgba(0,0,0,.14)}h1{margin:0 0 8px;font-size:${compact ? "14px" : "17px"};font-weight:600;line-height:1.35}p{margin:0 0 ${compact ? "12px" : "18px"};font-size:${compact ? "12px" : "13px"};line-height:1.5;color:var(--muted)}.actions{display:flex;gap:8px;flex-wrap:wrap}.btn{display:inline-flex;align-items:center;justify-content:center;padding:${compact ? "6px 12px" : "8px 16px"};border-radius:8px;font-size:${compact ? "12px" : "13px"};font-weight:500;text-decoration:none;border:1px solid transparent}.primary{background:var(--btn);color:var(--btn-fg)}.secondary{background:var(--btn2);color:var(--btn2-fg);border-color:var(--border)}</style></head><body><main class="card" role="alert"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p>${actionsHtml ? `<div class="actions">${actionsHtml}</div>` : ""}</main></body></html>`;

  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

import type { FeaturedAcpRegistryAgent } from "@codexhost/shared-contracts";
import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import { createRendererSettingsIcon, type RendererSettingsIconName } from "./icons.js";

export const ACP_BTN_TINTED =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent bg-settings-tinted-fill px-3 text-xs leading-4 font-medium text-settings-tinted-label transition-colors hover:bg-settings-tinted-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_TINTED_COMPACT =
  "inline-flex min-h-7 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border border-transparent bg-settings-tinted-fill px-2.5 text-xs leading-4 font-medium text-settings-tinted-label transition-colors hover:bg-settings-tinted-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_PRIMARY =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent bg-settings-primary px-3 text-xs leading-4 font-medium text-settings-primary-text transition-colors hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_SECONDARY =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs leading-4 font-medium text-settings-text transition-colors hover:bg-settings-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_GHOST =
  "inline-flex min-h-7 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border-0 bg-transparent px-2 text-xs leading-4 font-medium text-settings-muted transition-colors hover:bg-settings-surface-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_DANGER_GHOST =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs leading-4 font-medium text-settings-danger transition-colors hover:bg-settings-danger/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_DANGER_SOLID =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent bg-settings-danger px-2.5 text-xs leading-4 font-medium text-white transition-colors hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_BTN_ICON =
  "inline-flex size-8 pointer-coarse:size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-transparent bg-transparent text-settings-muted transition-colors hover:bg-settings-surface-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus disabled:cursor-not-allowed disabled:opacity-50";

export const ACP_INPUT_CLASS =
  "w-full min-w-0 rounded-lg border-0 bg-settings-control-fill px-3 py-1.5 text-[13px] max-sm:text-base pointer-coarse:text-base leading-5 text-settings-text shadow-settings-control outline-none transition-shadow placeholder:text-settings-subtle hover:shadow-settings-control-hover focus-visible:ring-2 focus-visible:ring-settings-focus disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-settings-danger";

export const ACP_TEXTAREA_CLASS =
  "w-full min-w-0 resize-y rounded-lg border-0 bg-settings-control-fill px-3 py-2 font-mono [font-variant-ligatures:none] text-xs max-sm:text-base pointer-coarse:text-base leading-5 text-settings-text shadow-settings-control outline-none transition-shadow placeholder:text-settings-subtle hover:shadow-settings-control-hover focus-visible:ring-2 focus-visible:ring-settings-focus disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-settings-danger";

export const ACP_BADGE_NEUTRAL =
  "inline-flex shrink-0 items-center rounded-full bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted ring-1 ring-settings-border ring-inset";

export const ACP_BADGE_SUCCESS =
  "inline-flex shrink-0 items-center rounded-full bg-settings-success/15 px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-success";

export const ACP_BADGE_WARNING =
  "inline-flex shrink-0 items-center rounded-full bg-settings-warning/15 px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-warning";

export const ACP_BADGE_DANGER =
  "inline-flex shrink-0 items-center rounded-full bg-settings-danger/15 px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-danger";

export const ACP_NOTICE_CLASSES = {
  info: "flex items-start gap-2 rounded-lg border border-settings-border bg-settings-subpanel-fill px-3 py-2 text-xs leading-[18px] text-settings-muted",
  success:
    "flex items-start gap-2 rounded-lg border border-settings-success/30 bg-settings-success/10 px-3 py-2 text-xs leading-[18px] text-settings-success",
  warning:
    "flex items-start gap-2 rounded-lg border border-settings-warning/30 bg-settings-warning/10 px-3 py-2 text-xs leading-[18px] text-settings-warning",
  error:
    "flex items-start gap-2 rounded-lg border border-settings-danger/30 bg-settings-danger/10 px-3 py-2 text-xs leading-[18px] text-settings-danger",
} as const;

export type AcpNoticeTone = keyof typeof ACP_NOTICE_CLASSES;

export interface AcpNoticePayload {
  readonly tone: AcpNoticeTone;
  readonly text: string;
}

export function createFeaturedAcpAgentIcon(
  document: Document,
  featured: FeaturedAcpRegistryAgent,
  size = 18,
): Element {
  return createRendererAgentIcon(featured.harnessId, size, document, {
    id: featured.harnessId,
    name: featured.name,
    version: "0.0.0",
    iconStyle: featured.iconStyle,
  });
}

export function createAcpButton(
  document: Document,
  label: string,
  className: string,
  icon?: RendererSettingsIconName,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  if (icon) button.append(createRendererSettingsIcon(icon, 14));
  const span = document.createElement("span");
  span.textContent = label;
  button.append(span);
  return button;
}

export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function parseSafeHttpsUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  return fallback;
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "AbortError";
  }
  return false;
}

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

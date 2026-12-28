import {
  CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthField,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessId,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import { createRendererAgentIcon } from "../renderer-agent-icon.js";
import { activeCodexAccountScope, scopedStorageKey } from "../renderer-codex-isolation-client.js";
import { RendererMethodUnavailableError } from "../renderer-request-sender.js";
import { accountDisplayText } from "./account-privacy.js";
import type { HarnessAuthMessages } from "./harness-auth-messages.js";
import { createRendererSettingsIcon } from "./icons.js";

export interface RendererHarnessAuthClient {
  harnessAuth?(params: HarnessAuthParams): Promise<HarnessAuthStatus>;
}

export interface HarnessAuthPanelOptions {
  readonly hostId?: string;
  readonly harnessId: HarnessId;
  readonly harnessName?: string;
  readonly plugin?: HarnessPluginDescriptor;
  readonly compact?: boolean;
  readonly embedded?: boolean;
  readonly initialAddingAccount?: boolean;
  readonly initialAddAsNewSlot?: boolean;
  readonly hideAccountsList?: boolean;
  readonly hideEmails?: boolean;
  readonly onAuthChanged?: (status: HarnessAuthStatus) => void;
  readonly onLoginSuccess?: (status: HarnessAuthStatus) => void;
  readonly onClose?: () => void;
}

export interface HarnessAuthPanelHandle {
  readonly element: HTMLElement;
  readonly harnessId: HarnessId;
  refresh(force?: boolean): Promise<void>;
  setHideEmails(hide: boolean): void;
  render(): void;
  dispose(): void;
}

export interface HarnessAuthCandidate {
  readonly id: HarnessId;
  readonly name: string;
  readonly plugin?: HarnessPluginDescriptor;
}

const LOGIN_POLL_MS = 1_500;
const COPIED_RESET_MS = 1_800;

const PRIMARY_BUTTON_CLASS =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent bg-settings-primary px-3 text-xs font-medium text-settings-primary-text no-underline transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const SECONDARY_BUTTON_CLASS =
  "inline-flex min-h-8 pointer-coarse:min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-settings-border bg-settings-surface px-3 text-xs font-medium text-settings-text no-underline transition-colors hover:bg-settings-hover disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const COMPACT_BUTTON_CLASS =
  "inline-flex min-h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md border border-settings-border bg-settings-surface px-2.5 text-[11px] leading-4 font-medium text-settings-text transition-colors hover:bg-settings-hover disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const DANGER_BUTTON_CLASS =
  "inline-flex min-h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md border border-settings-danger bg-settings-surface px-2.5 text-[11px] leading-4 font-medium text-settings-danger transition-colors hover:bg-settings-hover disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const ICON_BUTTON_CLASS =
  "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-settings-muted transition-colors hover:bg-settings-hover hover:text-settings-text disabled:cursor-default disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

const INPUT_CLASS =
  "h-8 w-full min-w-0 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs max-sm:text-base pointer-coarse:text-base text-settings-text placeholder:text-settings-subtle focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-settings-focus disabled:opacity-50";

const SELECT_CLASS =
  "h-8 w-full min-w-0 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs max-sm:text-base pointer-coarse:text-base text-settings-text focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-settings-focus disabled:opacity-50";

const WAITING_BANNER_BASE_CLASS =
  "flex min-w-0 items-center gap-2 rounded-lg border border-settings-border bg-settings-panel px-2.5 py-2 text-xs leading-[18px] text-settings-muted";

const WAITING_BANNER_ACTIVE_CLASS =
  "flex min-w-0 items-center gap-2 rounded-lg border border-settings-focus/40 bg-settings-panel px-2.5 py-2 text-xs leading-[18px] font-medium text-settings-text";

const SVG_NS = "http://www.w3.org/2000/svg";

function createWaitingSpinner(document: Document): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "size-3.5 shrink-0 text-settings-focus motion-safe:animate-spin");

  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("cx", "8");
  track.setAttribute("cy", "8");
  track.setAttribute("r", "6");
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", "currentColor");
  track.setAttribute("stroke-width", "1.75");
  track.setAttribute("opacity", "0.22");

  const arc = document.createElementNS(SVG_NS, "path");
  arc.setAttribute("d", "M 8 2 A 6 6 0 0 1 14 8");
  arc.setAttribute("fill", "none");
  arc.setAttribute("stroke", "currentColor");
  arc.setAttribute("stroke-width", "1.75");
  arc.setAttribute("stroke-linecap", "round");

  svg.append(track, arc);
  return svg;
}

interface HarnessAuthCacheEntry {
  status: HarnessAuthStatus | null;
  unavailable: boolean;
  activeLoginId: string | null;
  openedLoginId: string | null;
  submittedLoginId: string | null;
  selectedMethodId: string | null;
  addingAccount: boolean;
  addAsNewSlot: boolean;
}

// Document-owned cache preserves recent status and in-flight loginId when switching settings pages.
// Secret form drafts are deliberately never stored here.
const documentAuthCaches = new WeakMap<Document, Map<string, HarnessAuthCacheEntry>>();

function getAuthCacheEntry(
  document: Document,
  hostId: string,
  harnessId: HarnessId,
): HarnessAuthCacheEntry {
  let byKey = documentAuthCaches.get(document);
  if (!byKey) documentAuthCaches.set(document, (byKey = new Map()));
  const scope = harnessId === "codex" ? activeCodexAccountScope() : "shared";
  const key = scope && scopedStorageKey(`${hostId}::${harnessId}`, scope);
  let entry = key ? byKey.get(key) : undefined;
  if (!entry) {
    entry = {
      status: null,
      unavailable: false,
      activeLoginId: null,
      openedLoginId: null,
      submittedLoginId: null,
      selectedMethodId: null,
      addingAccount: false,
      addAsNewSlot: false,
    };
    if (key) byKey.set(key, entry);
  }
  return entry;
}

export function isHarnessAuthUnavailableError(error: unknown): boolean {
  if (error instanceof RendererMethodUnavailableError) return true;
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; jsonRpcCode?: unknown; error?: unknown };
  const code = record.code ?? record.jsonRpcCode;
  if (code === -32078 || code === -32601) return true;
  if (typeof record.error === "object" && record.error !== null && "code" in record.error) {
    const nested = (record.error as { code?: unknown }).code;
    if (nested === -32078 || nested === -32601) return true;
  }
  return false;
}

export function isHarnessAuthExternalConflictError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; jsonRpcCode?: unknown; error?: unknown };
  const code = record.code ?? record.jsonRpcCode;
  if (code === HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE) return true;
  if (typeof record.error === "object" && record.error !== null && "code" in record.error) {
    return (record.error as { code?: unknown }).code === HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE;
  }
  return false;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Localizes well-known Codex multi-account guard messages while preserving other sanitized errors. */
export function resolveCachedQuotaSummary(
  summary: string | null | undefined,
  messages: HarnessAuthMessages,
): { readonly text: string; readonly expired: boolean } | null {
  if (!summary) return null;
  if (summary === CODEX_STANDBY_AUTH_EXPIRED_SUMMARY) {
    return { text: messages.codexStandbyAuthExpired, expired: true };
  }
  return { text: summary, expired: false };
}

export function formatHarnessAuthError(
  rawError: string,
  messages: HarnessAuthMessages,
  harnessId?: HarnessId,
): string {
  if (harnessId !== "codex") return rawError;
  const storeMatch = /Codex credential storage is configured as "([^"]+)" in config\.toml/iu.exec(
    rawError,
  );
  if (storeMatch?.[1]) {
    return messages.codexStoreModeUnsupported.replace("{mode}", storeMatch[1]);
  }
  const envMatch = /environment variable override \(([^)]+)\)/iu.exec(rawError);
  if (envMatch?.[1]) {
    return messages.codexEnvOverrideNotice.replace("{vars}", envMatch[1]);
  }
  return rawError;
}

export function isHarnessAuthLoginPending(active: HarnessAuthActiveLogin | undefined): boolean {
  return active?.state === "starting" || active?.state === "waiting";
}

function isLoginPending(active: HarnessAuthActiveLogin | undefined): boolean {
  return isHarnessAuthLoginPending(active);
}

export function readHarnessAuthCachedStatus(
  document: Document,
  hostId: string,
  harnessId: HarnessId,
): HarnessAuthStatus | null {
  return getAuthCacheEntry(document, hostId, harnessId).status;
}

export function writeHarnessAuthCachedStatus(
  document: Document,
  hostId: string,
  harnessId: HarnessId,
  next: HarnessAuthStatus | null,
  unavailable = false,
): void {
  const entry = getAuthCacheEntry(document, hostId, harnessId);
  entry.status = next;
  entry.unavailable = unavailable;
  const nextActiveLoginId =
    next?.activeLogin && isLoginPending(next.activeLogin) ? next.activeLogin.loginId : null;
  entry.activeLoginId = nextActiveLoginId;
  if (entry.openedLoginId !== nextActiveLoginId) {
    entry.openedLoginId = null;
  }
  if (entry.submittedLoginId !== nextActiveLoginId) {
    entry.submittedLoginId = null;
  }
}

function authFingerprint(status: HarnessAuthStatus | null): string {
  if (!status) return "";
  return JSON.stringify([
    status.authenticated,
    status.activeAccountId ?? null,
    status.accounts.map((a) => [a.id, a.active, a.label, a.email ?? ""]),
  ]);
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function isSafeHttpUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isSafeQrDataUrl(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("data:image/png;base64,");
}

type CopyAction = "copy-code" | "copy-link";

function isCopyAction(value: string | undefined): value is CopyAction {
  return value === "copy-code" || value === "copy-link";
}

function deepActiveElement(document: Document): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

async function writeClipboardText(
  document: Document,
  text: string,
  container: Element | null,
): Promise<boolean> {
  const clipboard = document.defaultView?.navigator.clipboard ?? globalThis.navigator?.clipboard;
  if (clipboard) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // The Clipboard API can be unavailable or rejected in non-secure contexts.
    }
  }
  const target = container ?? document.body;
  if (!target?.isConnected || typeof document.execCommand !== "function") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  const previousFocus = deepActiveElement(document);
  target.append(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const root = textarea.getRootNode() as Document | ShadowRoot;
    if (root.activeElement !== textarea) return false;
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (
      previousFocus instanceof HTMLElement &&
      previousFocus.isConnected &&
      deepActiveElement(document) !== previousFocus
    ) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

export function mountHarnessAuthPanel(
  root: HTMLElement,
  signal: AbortSignal,
  getClient: () => RendererHarnessAuthClient | null,
  messages: HarnessAuthMessages,
  options: HarnessAuthPanelOptions,
): HarnessAuthPanelHandle {
  const document = root.ownerDocument;
  const hostId = options.hostId ?? "local";
  const isRemote = hostId !== "local";
  const harnessId = options.harnessId;
  const cache = getAuthCacheEntry(document, hostId, harnessId);
  const embedded = options.embedded === true;
  if (options.initialAddingAccount && !isLoginPending(cache.status?.activeLogin)) {
    cache.addingAccount = true;
    cache.addAsNewSlot = options.initialAddAsNewSlot === true;
  }

  let status: HarnessAuthStatus | null = cache.status;
  let hideEmails = options.hideEmails === true;
  let loading = false;
  let busyAction: string | null = null;
  let transientError: string | null = null;
  let pendingForceMutation: {
    readonly params: Extract<
      HarnessAuthParams,
      { action: "switchAccount" | "logout" | "loginStart" }
    >;
    readonly actionKey: string;
    readonly opts: { notifyOnComplete?: boolean; closeAddPanel?: boolean };
  } | null = null;
  let confirmRemoveAccountId: string | null = null;
  let callbackExpanded = false;
  let callbackDraft = "";
  let copyFeedback: { readonly text: string; readonly failed: boolean } | null = null;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let stateEpoch = 0;
  let activeRefreshEpoch = 0;
  let disposed = false;

  // Local to the mounted form; secret entries are wiped immediately on submit, cancel, or dispose.
  const fieldDrafts = new Map<string, string>();
  const secretFieldIds = new Set<string>();
  const secretInputElements = new Set<HTMLInputElement>();

  const clearSecrets = (): void => {
    for (const input of secretInputElements) {
      input.value = "";
    }
    secretInputElements.clear();
    for (const id of secretFieldIds) {
      fieldDrafts.delete(id);
    }
    secretFieldIds.clear();
  };

  const clearAllDrafts = (): void => {
    clearSecrets();
    fieldDrafts.clear();
  };

  const stopPolling = (): void => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const section = document.createElement("section");
  section.dataset.harnessAuthPanel = harnessId;
  section.className = embedded
    ? "min-w-0 text-xs text-settings-text"
    : options.compact
      ? "min-w-0 rounded-[10px] border border-settings-border bg-settings-panel px-3.5 py-3 text-xs text-settings-text"
      : "min-w-0 rounded-[11px] border border-settings-border bg-settings-panel px-4 py-3.5 text-xs text-settings-text";
  section.setAttribute("aria-live", "polite");
  section.hidden = cache.unavailable || !getClient()?.harnessAuth;

  const header = document.createElement("div");
  header.className = "flex min-w-0 flex-wrap items-center justify-between gap-2";
  header.hidden = embedded;

  const titleWrap = document.createElement("div");
  titleWrap.className = "flex min-w-0 items-center gap-2";

  const heading = document.createElement("h3");
  heading.className = "m-0 truncate text-[13px] leading-5 font-semibold text-settings-text";
  heading.textContent = messages.sectionTitle;

  const statusPill = document.createElement("span");
  statusPill.className =
    "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";

  titleWrap.append(heading, statusPill);

  const headerActions = document.createElement("div");
  headerActions.className = "flex shrink-0 flex-wrap items-center gap-1.5";

  header.append(titleWrap, headerActions);

  const body = document.createElement("div");
  body.className = embedded ? "min-w-0 space-y-3" : "mt-2.5 min-w-0 space-y-2.5";

  section.append(header, body);

  const isMethodDisabledOnHost = (method: HarnessAuthMethod): boolean =>
    isRemote && method.remoteSupported === false;

  const resolveSelectedMethod = (
    methods: readonly HarnessAuthMethod[],
  ): HarnessAuthMethod | null => {
    if (methods.length === 0) return null;
    if (cache.selectedMethodId) {
      const matched = methods.find((m) => m.id === cache.selectedMethodId);
      if (matched) return matched;
    }
    const runnable = methods.find((m) => !isMethodDisabledOnHost(m)) ?? methods[0] ?? null;
    cache.selectedMethodId = runnable?.id ?? null;
    return runnable;
  };

  const applyStatus = (next: HarnessAuthStatus): void => {
    status = next;
    cache.status = next;
    cache.unavailable = false;
    if (next.activeLogin && isLoginPending(next.activeLogin)) {
      cache.activeLoginId = next.activeLogin.loginId;
      if (cache.openedLoginId !== next.activeLogin.loginId) {
        cache.openedLoginId = null;
      }
      if (cache.submittedLoginId !== next.activeLogin.loginId) {
        cache.submittedLoginId = null;
      }
      cache.addingAccount = false;
    } else {
      cache.activeLoginId = null;
      cache.openedLoginId = null;
      cache.submittedLoginId = null;
      callbackExpanded = false;
      callbackDraft = "";
      if (next.activeLogin?.state === "succeeded") {
        cache.addingAccount = false;
        cache.addAsNewSlot = false;
      }
    }
  };

  const markUnavailable = (): void => {
    stopPolling();
    clearAllDrafts();
    cache.unavailable = true;
    cache.status = null;
    cache.activeLoginId = null;
    cache.openedLoginId = null;
    cache.submittedLoginId = null;
    cache.addingAccount = false;
    cache.addAsNewSlot = false;
    status = null;
    transientError = null;
    pendingForceMutation = null;
    section.hidden = true;
  };

  const schedulePollIfNeeded = (): void => {
    stopPolling();
    if (disposed || signal.aborted) return;
    const active = status?.activeLogin;
    if (!active || !isLoginPending(active)) return;
    const loginId = active.loginId;
    pollTimer = setTimeout(() => {
      void pollLoginStatus(loginId);
    }, LOGIN_POLL_MS);
  };

  const extractStatusError = (next: HarnessAuthStatus): string | null => {
    if (next.activeLogin?.state === "failed") {
      const raw = next.activeLogin.error ?? next.error;
      return raw ? formatHarnessAuthError(raw, messages, harnessId) : messages.loginFailedFallback;
    }
    return next.error ? formatHarnessAuthError(next.error, messages, harnessId) : null;
  };

  const isLoginCompleted = (next: HarnessAuthStatus, prevFingerprint: string): boolean =>
    next.activeLogin?.state === "succeeded" ||
    (!next.activeLogin &&
      (authFingerprint(next) !== prevFingerprint ||
        (next.authenticated && prevFingerprint === "")));

  const statusRenderFingerprint = (current: HarnessAuthStatus | null): string => {
    if (!current) return "";
    return JSON.stringify({
      mode: current.mode,
      authenticated: current.authenticated,
      activeAccountId: current.activeAccountId ?? null,
      externalAppName: current.externalAppName ?? null,
      error: current.error ?? null,
      accounts: current.accounts,
      methods: current.methods,
      activeLogin: current.activeLogin ?? null,
    });
  };

  const hasActiveSecretFormInput = (): boolean => {
    const form = body.querySelector<HTMLFormElement>("form[data-harness-auth-method]");
    if (!form) return false;
    for (const input of secretInputElements) {
      if (form.contains(input) && input.value.length > 0) return true;
    }
    const rootNode = section.getRootNode() as Document | ShadowRoot;
    const activeEl = rootNode.activeElement;
    return Boolean(activeEl && form.contains(activeEl as Node));
  };

  const renderChrome = (): boolean => {
    const client = getClient();
    if (!client?.harnessAuth || cache.unavailable) {
      section.hidden = true;
      return false;
    }
    section.hidden = false;
    if (status) section.dataset.harnessAuthMode = status.mode;
    else delete section.dataset.harnessAuthMode;
    renderStatusPill();
    renderHeaderActions();
    return true;
  };

  const pollLoginStatus = async (loginId: string): Promise<void> => {
    if (disposed || signal.aborted) return;
    const client = getClient();
    if (!client?.harnessAuth || busyAction !== null) {
      schedulePollIfNeeded();
      return;
    }
    const epoch = stateEpoch;
    const prevFingerprint = authFingerprint(status);
    const wasPending = isLoginPending(status?.activeLogin);
    try {
      const next = await client.harnessAuth({
        harnessId,
        action: "loginStatus",
        loginId,
      });
      if (disposed || signal.aborted || epoch !== stateEpoch) return;
      applyStatus(next);
      transientError = extractStatusError(next);
      const completed = isLoginCompleted(next, prevFingerprint);
      const pendingSettled = wasPending && !isLoginPending(next.activeLogin);
      if (completed) {
        cache.addingAccount = false;
        cache.addAsNewSlot = false;
      }
      render();
      if (completed || pendingSettled) {
        options.onAuthChanged?.(next);
      }
      if (completed && next.authenticated && !disposed && !signal.aborted) {
        options.onLoginSuccess?.(next);
      }
      schedulePollIfNeeded();
    } catch (error) {
      if (disposed || signal.aborted || epoch !== stateEpoch) return;
      if (isHarnessAuthUnavailableError(error)) {
        markUnavailable();
        return;
      }
      schedulePollIfNeeded();
    }
  };

  const runMutation = async (
    params: HarnessAuthParams,
    actionKey: string,
    opts: { notifyOnComplete?: boolean; closeAddPanel?: boolean } = {},
  ): Promise<void> => {
    const client = getClient();
    if (!client?.harnessAuth || busyAction !== null || disposed || signal.aborted) return;
    stopPolling();
    const epoch = ++stateEpoch;
    activeRefreshEpoch = 0;
    loading = false;
    busyAction = actionKey;
    transientError = null;
    pendingForceMutation = null;
    confirmRemoveAccountId = null;
    const prevFingerprint = authFingerprint(status);
    const wasPending = isLoginPending(status?.activeLogin);
    render();
    try {
      const next = await client.harnessAuth(params);
      if (disposed || signal.aborted || epoch !== stateEpoch) return;
      applyStatus(next);
      transientError = extractStatusError(next);
      if (params.action === "loginCancel") {
        cache.openedLoginId = null;
        cache.submittedLoginId = null;
      } else if (params.action === "loginSubmit" && !transientError) {
        callbackDraft = "";
        if (next.activeLogin && isLoginPending(next.activeLogin)) {
          cache.submittedLoginId = next.activeLogin.loginId;
        }
      }
      if (opts.closeAddPanel && !isLoginPending(next.activeLogin) && !transientError) {
        cache.addingAccount = false;
        cache.addAsNewSlot = false;
        clearAllDrafts();
      }
      const changed =
        opts.notifyOnComplete === true ||
        next.activeLogin?.state === "succeeded" ||
        (wasPending && !isLoginPending(next.activeLogin)) ||
        authFingerprint(next) !== prevFingerprint;
      if (changed && !isLoginPending(next.activeLogin)) {
        options.onAuthChanged?.(next);
        if (params.action === "loginStart" || params.action === "loginSubmit") {
          if (!transientError && next.authenticated && !disposed && !signal.aborted) {
            options.onLoginSuccess?.(next);
          }
        }
      }
    } catch (error) {
      if (disposed || signal.aborted || epoch !== stateEpoch) return;
      if (isHarnessAuthUnavailableError(error)) {
        markUnavailable();
        return;
      }
      if (
        isHarnessAuthExternalConflictError(error) &&
        (params.action === "switchAccount" ||
          params.action === "logout" ||
          params.action === "loginStart") &&
        !params.force
      ) {
        pendingForceMutation = { params, actionKey, opts };
      } else {
        transientError = formatHarnessAuthError(
          errorMessage(error, messages.errorFallback),
          messages,
          harnessId,
        );
      }
    } finally {
      if (epoch === stateEpoch) {
        busyAction = null;
        if (!disposed && !signal.aborted) {
          render();
          schedulePollIfNeeded();
        }
      }
    }
  };

  const refresh = async (force = false): Promise<void> => {
    const client = getClient();
    if (!client?.harnessAuth) {
      section.hidden = true;
      return;
    }
    if (!force && cache.unavailable) {
      section.hidden = true;
      return;
    }
    if (loading || busyAction !== null || disposed || signal.aborted) return;
    stopPolling();
    const epoch = ++stateEpoch;
    activeRefreshEpoch = epoch;
    loading = true;
    const prevError = transientError;
    const hadPendingForceMutation = pendingForceMutation !== null;
    const prevFingerprint = authFingerprint(status);
    const prevStatusFingerprint = statusRenderFingerprint(status);
    const wasPending = isLoginPending(status?.activeLogin);
    const preserveFormOnStart =
      status !== null &&
      prevError === null &&
      !hadPendingForceMutation &&
      hasActiveSecretFormInput();
    transientError = null;
    pendingForceMutation = null;
    if (preserveFormOnStart) {
      renderChrome();
    } else {
      render();
    }
    let unchanged = false;
    let notifyAuthChanged: HarnessAuthStatus | null = null;
    let notifyLoginSuccess: HarnessAuthStatus | null = null;
    try {
      const activeLoginId =
        !force && wasPending ? (cache.activeLoginId ?? status?.activeLogin?.loginId ?? null) : null;
      const next = activeLoginId
        ? await client.harnessAuth({ harnessId, action: "loginStatus", loginId: activeLoginId })
        : await client.harnessAuth({
            harnessId,
            action: "status",
            ...(force ? { refresh: true } : {}),
          });
      if (disposed || signal.aborted || epoch !== stateEpoch) return;
      applyStatus(next);
      transientError = extractStatusError(next);
      const completed = Boolean(activeLoginId) && isLoginCompleted(next, prevFingerprint);
      const pendingSettled = wasPending && !isLoginPending(next.activeLogin);
      if (completed) {
        cache.addingAccount = false;
        cache.addAsNewSlot = false;
      }
      unchanged =
        prevStatusFingerprint !== "" &&
        statusRenderFingerprint(next) === prevStatusFingerprint &&
        transientError === null &&
        prevError === null &&
        !hadPendingForceMutation;
      if (completed) {
        notifyAuthChanged = next;
        if (next.authenticated) notifyLoginSuccess = next;
      } else if (
        pendingSettled ||
        (force && (next.mode === "external-app" || authFingerprint(next) !== prevFingerprint))
      ) {
        notifyAuthChanged = next;
      }
    } catch (error) {
      if (disposed || signal.aborted || epoch !== stateEpoch) return;
      if (isHarnessAuthUnavailableError(error)) {
        markUnavailable();
        return;
      }
      transientError = errorMessage(error, messages.errorFallback);
    } finally {
      if (activeRefreshEpoch === epoch) {
        loading = false;
        activeRefreshEpoch = 0;
      }
      if (!disposed && !signal.aborted && epoch === stateEpoch) {
        if (unchanged && hasActiveSecretFormInput()) {
          renderChrome();
        } else {
          render();
        }
        if (notifyAuthChanged) options.onAuthChanged?.(notifyAuthChanged);
        if (notifyLoginSuccess && !disposed && !signal.aborted) {
          options.onLoginSuccess?.(notifyLoginSuccess);
        }
        schedulePollIfNeeded();
      }
    }
  };

  const renderCopyButtonContent = (
    button: HTMLButtonElement,
    action: CopyAction,
    value: string,
  ): void => {
    const feedback = copyFeedback?.text === value ? copyFeedback : null;
    const isCopied = feedback !== null && !feedback.failed;
    button.replaceChildren(
      createRendererSettingsIcon(
        isCopied ? "check-mark" : "copy",
        action === "copy-link" ? 13 : 12,
      ),
      isCopied
        ? messages.copied
        : feedback?.failed
          ? messages.copyFailed
          : action === "copy-link"
            ? messages.copyLink
            : messages.copyCode,
    );
  };

  const refreshCopyButtons = (): void => {
    for (const button of body.querySelectorAll<HTMLButtonElement>(
      '[data-harness-auth-action="copy-code"], [data-harness-auth-action="copy-link"]',
    )) {
      const action = button.dataset.harnessAuthAction;
      const value = button.dataset.harnessAuthCopyValue;
      if (!isCopyAction(action) || value === undefined) continue;
      renderCopyButtonContent(button, action, value);
    }
  };

  const copyToClipboard = async (text: string, sourceButton: HTMLButtonElement): Promise<void> => {
    const container = sourceButton.closest("dialog") ?? document.body;
    const copied = await writeClipboardText(document, text, container);
    if (disposed || signal.aborted) return;
    copyFeedback = { text, failed: !copied };
    if (copyFeedbackTimer !== undefined) clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = setTimeout(() => {
      copyFeedback = null;
      if (!disposed && !signal.aborted) refreshCopyButtons();
    }, COPIED_RESET_MS);
    refreshCopyButtons();
  };

  const startMethodLogin = (method: HarnessAuthMethod, addAsNewSlot: boolean): void => {
    if (isMethodDisabledOnHost(method)) return;
    cache.addAsNewSlot = addAsNewSlot;
    void runMutation(
      {
        harnessId,
        action: "loginStart",
        methodId: method.id,
        ...(addAsNewSlot ? { addAsNewSlot: true } : {}),
      },
      `login:${method.id}`,
      { closeAddPanel: true },
    );
  };

  const openAddAccountFlow = (current: HarnessAuthStatus): void => {
    const addAsNewSlot = current.mode === "single-slot";
    const methods = current.methods;
    if (methods.length === 0) return;
    pendingForceMutation = null;
    if (
      methods.length === 1 &&
      methods[0] &&
      methods[0].primitive !== "secret-form" &&
      !(methods[0].fields && methods[0].fields.length > 0)
    ) {
      startMethodLogin(methods[0], addAsNewSlot);
      return;
    }
    cache.addingAccount = true;
    cache.addAsNewSlot = addAsNewSlot;
    transientError = null;
    render();
  };

  const renderStatusPill = (): void => {
    statusPill.replaceChildren();
    if (loading && !status) {
      statusPill.className =
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";
      statusPill.textContent = messages.statusLoading;
      return;
    }
    if (isLoginPending(status?.activeLogin)) {
      statusPill.className =
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-text";
      const dot = document.createElement("span");
      dot.className = "size-1.5 animate-pulse rounded-full bg-settings-focus";
      statusPill.append(dot, messages.statusWaiting);
      return;
    }
    if (status?.authenticated) {
      statusPill.className =
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-text";
      const dot = document.createElement("span");
      dot.className = "size-1.5 rounded-full bg-settings-success";
      statusPill.append(dot, messages.statusSignedIn);
      return;
    }
    statusPill.className =
      "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-settings-border bg-settings-surface px-2 py-0.5 text-[11px] leading-4 font-medium text-settings-muted";
    statusPill.textContent = messages.statusSignedOut;
  };

  const renderHeaderActions = (): void => {
    headerActions.replaceChildren();
    if (!status) return;
    const activePending = isLoginPending(status.activeLogin);
    const hasRunnableMethod = status.methods.some((m) => !isMethodDisabledOnHost(m));

    if (
      (status.mode === "coexistence" || status.mode === "single-slot") &&
      status.accounts.length > 0 &&
      !activePending
    ) {
      if (hasRunnableMethod) {
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.dataset.harnessAuthAction = "add-account";
        addBtn.className = COMPACT_BUTTON_CLASS;
        addBtn.disabled = busyAction !== null || loading;
        addBtn.append(createRendererSettingsIcon("add", 12), messages.addAccount);
        addBtn.addEventListener("click", () => {
          if (status) openAddAccountFlow(status);
        });
        headerActions.append(addBtn);
      }

      if (status.mode === "single-slot" && status.authenticated) {
        const signOutBtn = document.createElement("button");
        signOutBtn.type = "button";
        signOutBtn.dataset.harnessAuthAction = "sign-out";
        signOutBtn.className = COMPACT_BUTTON_CLASS;
        signOutBtn.disabled = busyAction !== null || loading;
        signOutBtn.textContent =
          busyAction === "logout:current" ? messages.signingOut : messages.signOut;
        signOutBtn.addEventListener("click", () => {
          void runMutation({ harnessId, action: "logout" }, "logout:current", {
            notifyOnComplete: true,
          });
        });
        headerActions.append(signOutBtn);
      }
    }

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.dataset.harnessAuthAction = "refresh";
    refreshBtn.className = ICON_BUTTON_CLASS;
    refreshBtn.title = messages.refresh;
    refreshBtn.setAttribute("aria-label", messages.refresh);
    refreshBtn.disabled = loading || busyAction !== null;
    refreshBtn.append(createRendererSettingsIcon("refresh", 14));
    refreshBtn.addEventListener("click", () => {
      void refresh(true);
    });
    headerActions.append(refreshBtn);
  };

  const renderAccountRow = (
    account: HarnessAuthAccount,
    mode: HarnessAuthStatus["mode"],
  ): HTMLElement => {
    const row = document.createElement("div");
    row.dataset.harnessAuthAccount = account.id;
    row.className =
      "flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-settings-divider py-2 first:border-t-0 first:pt-0 last:pb-0";

    const info = document.createElement("div");
    info.className = "min-w-0 flex-1";

    const primaryLine = document.createElement("div");
    primaryLine.className = "flex min-w-0 flex-wrap items-center gap-1.5";

    const displayLabel = accountDisplayText(account.label, hideEmails);
    const displayEmail = account.email ? accountDisplayText(account.email, hideEmails) : null;

    const nameEl = document.createElement("span");
    nameEl.className = "truncate text-xs font-medium text-settings-text";
    nameEl.textContent = displayLabel;
    nameEl.title = displayLabel;
    primaryLine.append(nameEl);

    if (mode === "single-slot" && (account.active || account.id === status?.activeAccountId)) {
      const currentBadge = document.createElement("span");
      currentBadge.dataset.harnessAuthCurrent = "true";
      currentBadge.className =
        "inline-flex shrink-0 items-center gap-1 rounded-full border border-settings-border bg-settings-surface px-1.5 py-0.5 text-[10px] leading-3.5 font-medium text-settings-success";
      const dot = document.createElement("span");
      dot.className = "size-1.5 rounded-full bg-settings-success";
      currentBadge.append(dot, messages.currentBadge);
      primaryLine.append(currentBadge);
    }

    if (account.plan) {
      const planBadge = document.createElement("span");
      planBadge.className =
        "inline-flex shrink-0 items-center rounded-md border border-settings-border bg-settings-inset px-1.5 py-0.5 text-[10px] leading-3.5 font-medium text-settings-muted";
      planBadge.textContent = account.plan;
      primaryLine.append(planBadge);
    }

    info.append(primaryLine);

    const metaParts: string[] = [];
    if (displayEmail && displayEmail !== displayLabel) metaParts.push(displayEmail);
    if (account.provider) metaParts.push(account.provider);
    const resolvedQuotaSummary = resolveCachedQuotaSummary(account.cachedQuotaSummary, messages);
    if (resolvedQuotaSummary) metaParts.push(resolvedQuotaSummary.text);
    if (metaParts.length > 0) {
      const metaEl = document.createElement("div");
      metaEl.className = "mt-0.5 truncate text-[11px] leading-4 text-settings-muted tabular-nums";
      metaEl.textContent = metaParts.join(" · ");
      info.append(metaEl);
    }

    row.append(info);

    const isActive = account.active || account.id === status?.activeAccountId;
    const actions = document.createElement("div");
    actions.className = "flex shrink-0 flex-wrap items-center gap-1.5";

    if (mode === "single-slot" && !isActive && account.switchable !== false) {
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.dataset.harnessAuthAction = "switch";
      switchBtn.className = COMPACT_BUTTON_CLASS;
      switchBtn.disabled = busyAction !== null;
      switchBtn.textContent =
        busyAction === `switch:${account.id}` ? messages.switching : messages.switchAction;
      switchBtn.addEventListener("click", () => {
        void runMutation(
          { harnessId, action: "switchAccount", accountId: account.id },
          `switch:${account.id}`,
          { notifyOnComplete: true },
        );
      });
      actions.append(switchBtn);
    }

    const canRemove =
      (mode === "coexistence" || (mode === "single-slot" && !isActive)) &&
      account.removable !== false;

    if (canRemove) {
      if (confirmRemoveAccountId === account.id) {
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.dataset.harnessAuthAction = "confirm-remove";
        confirmBtn.className = DANGER_BUTTON_CLASS;
        confirmBtn.disabled = busyAction !== null;
        confirmBtn.textContent =
          busyAction === `remove:${account.id}` ? messages.removing : messages.confirmRemove;
        confirmBtn.addEventListener("click", () => {
          void runMutation(
            { harnessId, action: "logout", accountId: account.id },
            `remove:${account.id}`,
            { notifyOnComplete: true },
          );
        });
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.dataset.harnessAuthAction = "cancel-remove";
        cancelBtn.className = COMPACT_BUTTON_CLASS;
        cancelBtn.disabled = busyAction !== null;
        cancelBtn.textContent = messages.cancel;
        cancelBtn.addEventListener("click", () => {
          confirmRemoveAccountId = null;
          render();
        });
        actions.append(confirmBtn, cancelBtn);
      } else {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.dataset.harnessAuthAction = "remove";
        removeBtn.className = COMPACT_BUTTON_CLASS;
        removeBtn.disabled = busyAction !== null;
        removeBtn.textContent =
          busyAction === `remove:${account.id}` ? messages.removing : messages.removeAccount;
        removeBtn.addEventListener("click", () => {
          confirmRemoveAccountId = account.id;
          render();
        });
        actions.append(removeBtn);
      }
    }

    if (actions.childElementCount > 0) row.append(actions);
    return row;
  };

  const renderAccountsList = (current: HarnessAuthStatus): HTMLElement | null => {
    if (current.accounts.length === 0) return null;
    const list = document.createElement("div");
    list.dataset.harnessAuthAccounts = current.mode;
    list.className =
      "min-w-0 rounded-lg border border-settings-border bg-settings-surface px-3 py-2";
    for (const account of current.accounts) {
      list.append(renderAccountRow(account, current.mode));
    }
    return list;
  };

  const renderActiveLogin = (active: HarnessAuthActiveLogin): HTMLElement => {
    const isSubmitting = busyAction === "submit";
    const isSubmitted = cache.submittedLoginId === active.loginId;
    const isOpened = cache.openedLoginId === active.loginId;
    const panel = document.createElement("div");
    panel.dataset.harnessAuthPrimitive = active.primitive;
    panel.dataset.harnessAuthLoginId = active.loginId;
    panel.className =
      "min-w-0 space-y-2.5 rounded-lg border border-settings-border bg-settings-inset p-3";

    const waitingRow = document.createElement("div");
    waitingRow.setAttribute("role", "status");
    const waitingLabel = document.createElement("span");
    waitingLabel.className = "min-w-0 flex-1";
    waitingRow.append(createWaitingSpinner(document), waitingLabel);

    const updateWaitingBanner = (
      state: "waiting" | "opened" | "verifying",
      labelText: string,
    ): void => {
      waitingRow.dataset.harnessAuthWaiting = state;
      waitingRow.className =
        state === "waiting" ? WAITING_BANNER_BASE_CLASS : WAITING_BANNER_ACTIVE_CLASS;
      waitingLabel.textContent = labelText;
    };

    const initialWaitingState: "waiting" | "opened" | "verifying" =
      isSubmitting || isSubmitted
        ? "verifying"
        : active.primitive === "browser-oauth" && isOpened
          ? "opened"
          : "waiting";
    const initialWaitingText =
      initialWaitingState === "verifying"
        ? messages.verifyingSubmission
        : initialWaitingState === "opened"
          ? messages.browserOAuthOpenedStatus
          : active.primitive === "browser-oauth"
            ? messages.waitingBrowserOAuth
            : messages.waitingConfirmation;
    updateWaitingBanner(initialWaitingState, initialWaitingText);

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.dataset.harnessAuthAction = "cancel-login";
    cancelBtn.className = SECONDARY_BUTTON_CLASS;
    cancelBtn.disabled = busyAction !== null;
    cancelBtn.textContent = messages.cancel;
    cancelBtn.addEventListener("click", () => {
      void runMutation({ harnessId, action: "loginCancel", loginId: active.loginId }, "cancel");
    });

    const createCopyLinkButton = (verificationUri: string): HTMLButtonElement => {
      const copyLinkBtn = document.createElement("button");
      copyLinkBtn.type = "button";
      copyLinkBtn.dataset.harnessAuthAction = "copy-link";
      copyLinkBtn.dataset.harnessAuthCopyValue = verificationUri;
      copyLinkBtn.className = SECONDARY_BUTTON_CLASS;
      renderCopyButtonContent(copyLinkBtn, "copy-link", verificationUri);
      copyLinkBtn.addEventListener("click", () => {
        void copyToClipboard(verificationUri, copyLinkBtn);
      });
      return copyLinkBtn;
    };

    if (active.primitive === "device-code") {
      const hint = document.createElement("p");
      hint.className = "m-0 text-xs leading-[18px] text-settings-text";
      hint.textContent = active.instructions ?? messages.deviceCodeHint;
      panel.append(hint);

      if (active.userCode) {
        const codeRow = document.createElement("div");
        codeRow.className =
          "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-settings-border bg-settings-panel px-3 py-2";
        const codeText = document.createElement("code");
        codeText.dataset.harnessAuthCode = active.userCode;
        codeText.className =
          "min-w-0 break-all font-mono text-sm font-semibold tracking-wider text-settings-text tabular-nums select-all [font-variant-ligatures:none]";
        codeText.textContent = active.userCode;

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.dataset.harnessAuthAction = "copy-code";
        copyBtn.dataset.harnessAuthCopyValue = active.userCode;
        copyBtn.className = COMPACT_BUTTON_CLASS;
        renderCopyButtonContent(copyBtn, "copy-code", active.userCode);
        copyBtn.addEventListener("click", () => {
          if (active.userCode) void copyToClipboard(active.userCode, copyBtn);
        });
        codeRow.append(codeText, copyBtn);
        panel.append(codeRow);
      }

      const controls = document.createElement("div");
      controls.className = "flex flex-wrap items-center gap-2";
      if (isSafeHttpUrl(active.verificationUri)) {
        const link = document.createElement("a");
        link.href = active.verificationUri;
        link.target = "_blank";
        link.rel = "noreferrer noopener";
        link.className = PRIMARY_BUTTON_CLASS;
        link.append(createRendererSettingsIcon("external-link", 13), messages.openVerificationPage);
        controls.append(link, createCopyLinkButton(active.verificationUri));
      }
      controls.append(cancelBtn);
      panel.append(controls);
    } else if (active.primitive === "qr-image") {
      if (isSafeQrDataUrl(active.qrDataUrl)) {
        const frame = document.createElement("div");
        frame.className =
          "mx-auto flex w-fit items-center justify-center rounded-lg border border-settings-border bg-white p-3";
        const img = document.createElement("img");
        img.src = active.qrDataUrl;
        img.alt = messages.qrAlt;
        img.className = "block size-40 object-contain";
        frame.append(img);
        panel.append(frame);
      }

      const hint = document.createElement("p");
      hint.className = "m-0 text-center text-xs leading-[18px] text-settings-text";
      hint.textContent = active.instructions ?? messages.qrImageHint;
      panel.append(hint);

      const controls = document.createElement("div");
      controls.className = "flex flex-wrap items-center justify-center gap-2";
      const refreshQrBtn = document.createElement("button");
      refreshQrBtn.type = "button";
      refreshQrBtn.dataset.harnessAuthAction = "refresh-qr";
      refreshQrBtn.className = SECONDARY_BUTTON_CLASS;
      refreshQrBtn.disabled = busyAction !== null;
      refreshQrBtn.append(createRendererSettingsIcon("refresh", 13), messages.refreshQr);
      refreshQrBtn.addEventListener("click", () => {
        void runMutation(
          {
            harnessId,
            action: "loginStart",
            methodId: active.methodId,
            ...(cache.addAsNewSlot ? { addAsNewSlot: true } : {}),
          },
          `login:${active.methodId}`,
        );
      });
      controls.append(refreshQrBtn, cancelBtn);
      panel.append(controls);
    } else if (active.primitive === "browser-oauth") {
      const hint = document.createElement("p");
      hint.className = "m-0 text-xs leading-[18px] text-settings-text";
      hint.textContent = active.instructions ?? messages.browserOAuthHint;
      panel.append(hint);

      const controls = document.createElement("div");
      controls.className = "flex flex-wrap items-center gap-2";
      if (isSafeHttpUrl(active.verificationUri)) {
        const link = document.createElement("a");
        link.href = active.verificationUri;
        link.target = "_blank";
        link.rel = "noreferrer noopener";
        link.dataset.harnessAuthAction = "open-auth-page";
        link.className = isOpened ? SECONDARY_BUTTON_CLASS : PRIMARY_BUTTON_CLASS;
        link.append(
          createRendererSettingsIcon("external-link", 13),
          isOpened ? messages.reopenAuthPage : messages.openAuthPage,
        );
        link.addEventListener("click", () => {
          if (cache.openedLoginId === active.loginId) return;
          cache.openedLoginId = active.loginId;
          link.className = SECONDARY_BUTTON_CLASS;
          link.replaceChildren(
            createRendererSettingsIcon("external-link", 13),
            messages.reopenAuthPage,
          );
          if (!isSubmitting && !isSubmitted) {
            updateWaitingBanner("opened", messages.browserOAuthOpenedStatus);
          }
        });
        controls.append(link, createCopyLinkButton(active.verificationUri));
      }
      controls.append(cancelBtn);
      panel.append(controls);

      if (active.canSubmitCallback || active.canSubmitCode) {
        const toggleLabel =
          active.canSubmitCallback && active.canSubmitCode
            ? messages.callbackOrCodeToggle
            : active.canSubmitCallback
              ? messages.callbackToggle
              : messages.codeToggle;
        const placeholder =
          active.canSubmitCallback && active.canSubmitCode
            ? messages.callbackOrCodePlaceholder
            : active.canSubmitCallback
              ? messages.callbackPlaceholder
              : messages.codePlaceholder;

        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.dataset.harnessAuthAction = "toggle-callback";
        toggle.className =
          "inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-settings-muted transition-colors hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";
        toggle.setAttribute("aria-expanded", String(callbackExpanded));
        toggle.append(
          createRendererSettingsIcon(callbackExpanded ? "chevron-down" : "chevron-right", 12),
          toggleLabel,
        );
        toggle.addEventListener("click", () => {
          callbackExpanded = !callbackExpanded;
          render();
        });
        panel.append(toggle);

        if (callbackExpanded) {
          const form = document.createElement("form");
          form.className = "flex min-w-0 flex-wrap items-center gap-2";
          const input = document.createElement("input");
          input.type = "text";
          input.dataset.harnessAuthField = "callback-input";
          input.autocomplete = "off";
          input.spellcheck = false;
          input.value = callbackDraft;
          input.placeholder = placeholder;
          input.className = `${INPUT_CLASS} flex-1 sm:min-w-[180px]`;
          input.disabled = busyAction !== null || isSubmitted;
          input.addEventListener("input", () => {
            callbackDraft = input.value;
          });
          input.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && isImeComposing(event)) {
              event.preventDefault();
            }
          });
          const submitBtn = document.createElement("button");
          submitBtn.type = "submit";
          submitBtn.dataset.harnessAuthAction = "submit-callback";
          submitBtn.className = PRIMARY_BUTTON_CLASS;
          submitBtn.disabled = busyAction !== null || isSubmitted;
          submitBtn.textContent = isSubmitting
            ? messages.submitting
            : isSubmitted
              ? messages.verifying
              : messages.submit;
          form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (busyAction !== null || isSubmitted) return;
            const trimmed = callbackDraft.trim();
            if (!trimmed) return;
            void runMutation(
              { harnessId, action: "loginSubmit", loginId: active.loginId, input: trimmed },
              "submit",
              { notifyOnComplete: true },
            );
          });
          form.append(input, submitBtn);
          panel.append(form);
        }
      }
    } else {
      // Fallback for external-app-handoff or secret-form returning an activeLogin.
      const hint = document.createElement("p");
      hint.className = "m-0 text-xs leading-[18px] text-settings-text";
      hint.textContent = active.instructions ?? messages.waitingConfirmation;
      const controls = document.createElement("div");
      controls.className = "flex flex-wrap items-center gap-2";
      const recheckBtn = document.createElement("button");
      recheckBtn.type = "button";
      recheckBtn.className = PRIMARY_BUTTON_CLASS;
      recheckBtn.disabled = loading || busyAction !== null;
      recheckBtn.append(createRendererSettingsIcon("refresh", 13), messages.recheck);
      recheckBtn.addEventListener("click", () => {
        void refresh(true);
      });
      controls.append(recheckBtn, cancelBtn);
      panel.append(hint, controls);
    }

    panel.append(waitingRow);

    return panel;
  };

  const renderSecretForm = (method: HarnessAuthMethod, addAsNewSlot: boolean): HTMLElement => {
    const form = document.createElement("form");
    form.dataset.harnessAuthPrimitive = method.primitive;
    form.dataset.harnessAuthMethod = method.id;
    form.className = "min-w-0 space-y-2.5";

    const fields: readonly HarnessAuthField[] = method.fields ?? [];
    const controlsById = new Map<string, HTMLInputElement | HTMLSelectElement>();

    for (const field of fields) {
      const group = document.createElement("div");
      group.className = "min-w-0 space-y-1";

      const labelRow = document.createElement("div");
      labelRow.className = "flex min-w-0 items-center justify-between gap-2";

      const fieldDomId = `codexhost-auth-${harnessId}-${method.id}-${field.id}`;
      const label = document.createElement("label");
      label.htmlFor = fieldDomId;
      label.className = "truncate text-[11px] leading-4 font-medium text-settings-muted";
      label.textContent = field.label;
      labelRow.append(label);

      if (isSafeHttpUrl(field.helpUrl)) {
        const helpLink = document.createElement("a");
        helpLink.href = field.helpUrl;
        helpLink.target = "_blank";
        helpLink.rel = "noreferrer noopener";
        helpLink.className =
          "inline-flex shrink-0 items-center text-settings-subtle transition-colors hover:text-settings-text";
        helpLink.title = field.helpUrl;
        helpLink.setAttribute("aria-label", field.label);
        helpLink.append(createRendererSettingsIcon("external-link", 12));
        labelRow.append(helpLink);
      }

      group.append(labelRow);

      if (field.type === "select") {
        const select = document.createElement("select");
        select.id = fieldDomId;
        select.name = field.id;
        select.dataset.harnessAuthField = field.id;
        select.className = SELECT_CLASS;
        select.disabled = busyAction !== null || isMethodDisabledOnHost(method);
        const currentValue =
          fieldDrafts.get(field.id) ?? field.defaultValue ?? field.options?.[0]?.value ?? "";
        fieldDrafts.set(field.id, currentValue);
        for (const opt of field.options ?? []) {
          const optionEl = document.createElement("option");
          optionEl.value = opt.value;
          optionEl.textContent = opt.label;
          if (opt.value === currentValue) optionEl.selected = true;
          select.append(optionEl);
        }
        select.addEventListener("change", () => {
          fieldDrafts.set(field.id, select.value);
        });
        controlsById.set(field.id, select);
        group.append(select);
      } else {
        const input = document.createElement("input");
        input.id = fieldDomId;
        input.name = field.id;
        input.dataset.harnessAuthField = field.id;
        input.type = field.type === "secret" ? "password" : "text";
        input.autocomplete = field.type === "secret" ? "new-password" : "off";
        input.spellcheck = false;
        input.placeholder = field.placeholder ?? "";
        input.className = INPUT_CLASS;
        input.disabled = busyAction !== null || isMethodDisabledOnHost(method);
        if (field.type === "secret") {
          secretFieldIds.add(field.id);
          secretInputElements.add(input);
          input.value = "";
        } else {
          const currentValue = fieldDrafts.get(field.id) ?? field.defaultValue ?? "";
          fieldDrafts.set(field.id, currentValue);
          input.value = currentValue;
        }
        if (field.type !== "secret") {
          input.addEventListener("input", () => {
            fieldDrafts.set(field.id, input.value);
          });
        }
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter" && isImeComposing(event)) {
            event.preventDefault();
          }
        });
        controlsById.set(field.id, input);
        group.append(input);
      }

      form.append(group);
    }

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center gap-2 pt-0.5";

    const isSecretForm = method.primitive === "secret-form";
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.dataset.harnessAuthAction = isSecretForm ? "submit-secret-form" : "start-login";
    submitBtn.className = PRIMARY_BUTTON_CLASS;
    submitBtn.disabled = busyAction !== null || isMethodDisabledOnHost(method);
    submitBtn.textContent =
      busyAction === `login:${method.id}`
        ? isSecretForm
          ? messages.submitting
          : messages.signingIn
        : isSecretForm
          ? messages.connect
          : messages.signIn;
    actions.append(submitBtn);

    if (cache.addingAccount) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.dataset.harnessAuthAction = "close-add-account";
      closeBtn.className = SECONDARY_BUTTON_CLASS;
      closeBtn.disabled = busyAction !== null;
      closeBtn.textContent = messages.cancel;
      closeBtn.addEventListener("click", () => {
        clearAllDrafts();
        pendingForceMutation = null;
        cache.openedLoginId = null;
        cache.submittedLoginId = null;
        cache.addingAccount = false;
        cache.addAsNewSlot = false;
        transientError = null;
        if (options.onClose) options.onClose();
        else render();
      });
      actions.append(closeBtn);
    }

    if (isMethodDisabledOnHost(method)) {
      const note = document.createElement("span");
      note.className = "text-[11px] text-settings-muted";
      note.textContent = messages.localOnlyHint;
      actions.append(note);
    }

    form.append(actions);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busyAction !== null || isMethodDisabledOnHost(method)) return;
      const collectedOptions: Record<string, string> = {};
      const collectedSecrets: Record<string, string> = {};
      for (const field of fields) {
        const control = controlsById.get(field.id);
        const raw = control ? control.value : (fieldDrafts.get(field.id) ?? "");
        const value = field.type === "secret" ? raw : raw.trim();
        if (field.required && value.trim().length === 0) {
          pendingForceMutation = null;
          transientError = messages.requiredFieldError.replace("{field}", field.label);
          render();
          return;
        }
        if (value.length > 0) {
          if (field.type === "secret") collectedSecrets[field.id] = value;
          else collectedOptions[field.id] = value;
        }
      }
      // Wipe plaintext secrets from both DOM inputs and memory drafts immediately upon submit.
      clearSecrets();
      void runMutation(
        {
          harnessId,
          action: "loginStart",
          methodId: method.id,
          ...(Object.keys(collectedOptions).length > 0 ? { options: collectedOptions } : {}),
          ...(Object.keys(collectedSecrets).length > 0 ? { secrets: collectedSecrets } : {}),
          ...(addAsNewSlot ? { addAsNewSlot: true } : {}),
        },
        `login:${method.id}`,
        { notifyOnComplete: isSecretForm, closeAddPanel: true },
      );
    });

    return form;
  };

  const renderExternalAppHandoff = (current: HarnessAuthStatus): HTMLElement => {
    const wrap = document.createElement("div");
    wrap.dataset.harnessAuthPrimitive = "external-app-handoff";
    wrap.className = "min-w-0 space-y-2.5";

    const handoffMethod = current.methods.find((m) => m.primitive === "external-app-handoff");
    const appName = current.externalAppName;

    if (!current.authenticated) {
      const hint = document.createElement("p");
      hint.className = "m-0 text-xs leading-[18px] text-settings-muted";
      hint.textContent = appName
        ? messages.externalAppHint.replace("{app}", appName)
        : messages.externalAppHintFallback;
      wrap.append(hint);
    }

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center gap-2";

    if (handoffMethod && !isMethodDisabledOnHost(handoffMethod)) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.dataset.harnessAuthAction = "open-external-app";
      openBtn.className = current.authenticated ? SECONDARY_BUTTON_CLASS : PRIMARY_BUTTON_CLASS;
      openBtn.disabled = busyAction !== null;
      const openLabel = appName
        ? messages.openApp.replace("{app}", appName)
        : handoffMethod.label || messages.openAppFallback;
      openBtn.append(
        createRendererSettingsIcon("external-link", 13),
        busyAction === `login:${handoffMethod.id}` ? messages.openingApp : openLabel,
      );
      openBtn.addEventListener("click", () => {
        startMethodLogin(handoffMethod, false);
      });
      actions.append(openBtn);
    }

    const recheckBtn = document.createElement("button");
    recheckBtn.type = "button";
    recheckBtn.dataset.harnessAuthAction = "recheck";
    recheckBtn.className =
      handoffMethod && !isMethodDisabledOnHost(handoffMethod) && !current.authenticated
        ? SECONDARY_BUTTON_CLASS
        : PRIMARY_BUTTON_CLASS;
    recheckBtn.disabled = loading || busyAction !== null;
    recheckBtn.append(
      createRendererSettingsIcon("refresh", 13),
      loading ? messages.rechecking : messages.recheck,
    );
    recheckBtn.addEventListener("click", () => {
      void refresh(true);
    });
    actions.append(recheckBtn);

    if (handoffMethod && isMethodDisabledOnHost(handoffMethod)) {
      const note = document.createElement("span");
      note.className = "text-[11px] text-settings-muted";
      note.textContent = messages.localOnlyHint;
      actions.append(note);
    }

    wrap.append(actions);
    return wrap;
  };

  const renderMethodEntry = (
    current: HarnessAuthStatus,
    addAsNewSlot: boolean,
  ): HTMLElement | null => {
    if (current.mode === "external-app") {
      return renderExternalAppHandoff(current);
    }
    const methods = current.methods;
    if (methods.length === 0) return null;

    const selected = resolveSelectedMethod(methods);
    if (!selected) return null;

    const container = document.createElement("div");
    container.dataset.harnessAuthMethodEntry = "true";
    container.className =
      cache.addingAccount && !embedded
        ? "min-w-0 space-y-2.5 rounded-lg border border-settings-border bg-settings-inset p-3"
        : "min-w-0 space-y-3";

    if (methods.length > 1) {
      const tabs = document.createElement("div");
      tabs.setAttribute("role", "tablist");
      tabs.className = "flex flex-wrap items-center gap-1.5";
      for (const method of methods) {
        const isSelected = method.id === selected.id;
        const tab = document.createElement("button");
        tab.type = "button";
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-selected", String(isSelected));
        tab.dataset.harnessAuthMethodTab = method.id;
        tab.className = isSelected
          ? "inline-flex min-h-7 cursor-pointer items-center rounded-md border border-settings-border bg-settings-panel px-2.5 text-[11px] leading-4 font-medium text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus"
          : "inline-flex min-h-7 cursor-pointer items-center rounded-md border border-transparent bg-transparent px-2.5 text-[11px] leading-4 font-medium text-settings-muted transition-colors hover:bg-settings-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";
        tab.textContent = method.label;
        tab.addEventListener("click", () => {
          if (cache.selectedMethodId === method.id) return;
          clearSecrets();
          pendingForceMutation = null;
          cache.selectedMethodId = method.id;
          transientError = null;
          render();
        });
        tabs.append(tab);
      }
      container.append(tabs);
    }

    const methodDescription =
      selected.description ??
      (selected.primitive === "browser-oauth" ? messages.browserOAuthMethodHint : undefined);
    if (methodDescription) {
      const desc = document.createElement("p");
      desc.className = "m-0 mb-1 text-[11px] leading-4 text-settings-muted";
      desc.textContent = methodDescription;
      container.append(desc);
    }

    if (selected.primitive === "external-app-handoff") {
      container.append(renderExternalAppHandoff(current));
      return container;
    }

    if (selected.primitive === "secret-form" || (selected.fields && selected.fields.length > 0)) {
      container.append(renderSecretForm(selected, addAsNewSlot));
      return container;
    }

    const actions = document.createElement("div");
    actions.className = "flex flex-wrap items-center gap-2";

    const disabled = busyAction !== null || isMethodDisabledOnHost(selected);
    const startBtn = document.createElement("button");
    startBtn.type = "button";
    startBtn.dataset.harnessAuthAction = "start-login";
    startBtn.dataset.harnessAuthMethod = selected.id;
    startBtn.className = PRIMARY_BUTTON_CLASS;
    startBtn.disabled = disabled;
    startBtn.textContent =
      busyAction === `login:${selected.id}`
        ? messages.signingIn
        : methods.length === 1
          ? selected.label || messages.signIn
          : messages.signIn;
    startBtn.addEventListener("click", () => {
      startMethodLogin(selected, addAsNewSlot);
    });
    actions.append(startBtn);

    if (cache.addingAccount) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.dataset.harnessAuthAction = "close-add-account";
      closeBtn.className = SECONDARY_BUTTON_CLASS;
      closeBtn.disabled = busyAction !== null;
      closeBtn.textContent = messages.cancel;
      closeBtn.addEventListener("click", () => {
        pendingForceMutation = null;
        cache.openedLoginId = null;
        cache.submittedLoginId = null;
        cache.addingAccount = false;
        cache.addAsNewSlot = false;
        transientError = null;
        if (options.onClose) options.onClose();
        else render();
      });
      actions.append(closeBtn);
    }

    if (isMethodDisabledOnHost(selected)) {
      const note = document.createElement("span");
      note.className = "text-[11px] text-settings-muted";
      note.textContent = messages.localOnlyHint;
      actions.append(note);
    }

    container.append(actions);
    return container;
  };

  const render = (): void => {
    // Preserve callback input focus & caret across 1.5s background polling renders.
    const rootNode = section.getRootNode() as Document | ShadowRoot;
    const activeEl = rootNode.activeElement;
    const restoreCallbackFocus =
      activeEl instanceof HTMLInputElement &&
      section.contains(activeEl) &&
      activeEl.dataset.harnessAuthField === "callback-input"
        ? { start: activeEl.selectionStart, end: activeEl.selectionEnd }
        : null;
    const activeActionValue =
      activeEl instanceof HTMLElement && section.contains(activeEl)
        ? activeEl.dataset.harnessAuthAction
        : undefined;
    const activeAction = isCopyAction(activeActionValue) ? activeActionValue : null;

    if (!renderChrome()) return;
    secretInputElements.clear();
    body.replaceChildren();

    if (!status && loading) {
      const p = document.createElement("p");
      p.className = "m-0 text-xs text-settings-muted";
      p.textContent = messages.statusLoading;
      body.append(p);
      return;
    }

    if (!status) {
      if (transientError) {
        const err = document.createElement("p");
        err.className = "m-0 text-[11px] leading-4 text-settings-danger";
        err.setAttribute("role", "alert");
        err.textContent = transientError;
        body.append(err);
      }
      return;
    }

    if (!options.hideAccountsList) {
      const accountsList = renderAccountsList(status);
      if (accountsList) body.append(accountsList);
    }

    const active = status.activeLogin;
    if (active && isLoginPending(active)) {
      body.append(renderActiveLogin(active));
    } else if (status.mode === "external-app") {
      body.append(renderExternalAppHandoff(status));
    } else if (status.accounts.length === 0 || cache.addingAccount || options.hideAccountsList) {
      const entry = renderMethodEntry(
        status,
        cache.addingAccount || options.initialAddAsNewSlot ? cache.addAsNewSlot : false,
      );
      if (entry) body.append(entry);
    }

    if (pendingForceMutation) {
      const pending = pendingForceMutation;
      const conflictBox = document.createElement("div");
      conflictBox.className =
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-settings-border bg-settings-inset px-2.5 py-2 text-[11px] leading-4 text-settings-text";
      conflictBox.setAttribute("role", "alert");
      conflictBox.dataset.harnessAuthConflict = pending.params.action;

      const copy = document.createElement("span");
      copy.className = "min-w-0 flex-1";
      copy.textContent = messages.externalConflictNotice.replace(
        "{harness}",
        options.harnessName ?? harnessId,
      );

      const conflictActions = document.createElement("div");
      conflictActions.className = "flex shrink-0 items-center gap-1.5";

      const forceBtn = document.createElement("button");
      forceBtn.type = "button";
      forceBtn.dataset.harnessAuthAction = "force-confirm";
      forceBtn.className = PRIMARY_BUTTON_CLASS;
      forceBtn.disabled = busyAction !== null;
      forceBtn.textContent =
        pending.params.action === "logout"
          ? messages.forceSignOutAction
          : pending.params.action === "loginStart"
            ? messages.forceSignInAction
            : messages.forceSwitchAction;
      forceBtn.addEventListener("click", () => {
        void runMutation({ ...pending.params, force: true }, pending.actionKey, pending.opts);
      });

      const cancelConflictBtn = document.createElement("button");
      cancelConflictBtn.type = "button";
      cancelConflictBtn.dataset.harnessAuthAction = "force-cancel";
      cancelConflictBtn.className = SECONDARY_BUTTON_CLASS;
      cancelConflictBtn.disabled = busyAction !== null;
      cancelConflictBtn.textContent = messages.cancel;
      cancelConflictBtn.addEventListener("click", () => {
        pendingForceMutation = null;
        render();
      });

      conflictActions.append(forceBtn, cancelConflictBtn);
      conflictBox.append(copy, conflictActions);
      body.append(conflictBox);
    }

    if (transientError) {
      const err = document.createElement("p");
      err.className = "m-0 text-[11px] leading-4 text-settings-danger";
      err.setAttribute("role", "alert");
      err.textContent = transientError;
      body.append(err);
    }

    if (restoreCallbackFocus) {
      const input = body.querySelector<HTMLInputElement>(
        'input[data-harness-auth-field="callback-input"]',
      );
      if (input && !input.disabled) {
        input.focus({ preventScroll: true });
        if (restoreCallbackFocus.start !== null && restoreCallbackFocus.end !== null) {
          input.setSelectionRange(restoreCallbackFocus.start, restoreCallbackFocus.end);
        }
      }
    } else if (activeAction) {
      const copyButton = body.querySelector<HTMLButtonElement>(
        `[data-harness-auth-action="${activeAction}"]`,
      );
      if (copyButton && !copyButton.disabled) {
        copyButton.focus({ preventScroll: true });
      }
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stateEpoch += 1;
    activeRefreshEpoch = 0;
    loading = false;
    pendingForceMutation = null;
    stopPolling();
    if (copyFeedbackTimer !== undefined) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = undefined;
    }
    clearAllDrafts();
  };

  signal.addEventListener("abort", dispose, { once: true });

  // Hydrate immediately if cached state (including an active login) already exists.
  if (status && !cache.unavailable) {
    render();
    schedulePollIfNeeded();
  }

  return {
    element: section,
    harnessId,
    refresh,
    setHideEmails(next: boolean) {
      if (hideEmails === next) return;
      hideEmails = next;
      render();
    },
    render,
    dispose,
  };
}

export interface HarnessAuthAccountsSectionHandle {
  readonly section: HTMLElement;
  setCandidates(candidates: readonly HarnessAuthCandidate[]): void;
  setHideEmails(hide: boolean): void;
  supports(harnessId: string): boolean;
  focusHarness(harnessId: string): void;
  refresh(force?: boolean): Promise<void>;
  dispose(): void;
}

/**
 * Multi-harness sign-in & slot switcher section for the Accounts settings page.
 * Probes candidate harnesses once, silently skips any harness returning -32078,
 * and stays hidden when no harness supports unified auth.
 */
export function mountHarnessAuthAccountsSection(
  root: HTMLElement,
  signal: AbortSignal,
  getClient: () => RendererHarnessAuthClient | null,
  messages: HarnessAuthMessages,
  options: {
    onAuthChanged?: (status: HarnessAuthStatus) => void;
    onSupportedChanged?: () => void;
    onNavigateToHarness?: (harnessId: HarnessId) => void;
  } = {},
): HarnessAuthAccountsSectionHandle {
  const document = root.ownerDocument;
  let candidates: HarnessAuthCandidate[] = [];
  const supported = new Map<HarnessId, HarnessAuthStatus>();
  const probed = new Set<HarnessId>();
  let selectedHarnessId: HarnessId | null = null;
  let hideEmails = false;
  let activePanel: HarnessAuthPanelHandle | null = null;
  let activePanelController: AbortController | null = null;
  let disposed = false;

  const section = document.createElement("section");
  section.dataset.harnessAuthAccountsSection = "true";
  section.className = "mt-6 min-w-0";
  section.hidden = true;
  section.setAttribute("aria-label", messages.accountsSectionTitle);

  const header = document.createElement("div");
  header.className = "mb-2 flex min-w-0 flex-wrap items-center justify-between gap-2 px-1";

  const heading = document.createElement("h2");
  heading.className = "m-0 text-[13px] leading-5 font-semibold text-settings-text";
  heading.textContent = messages.accountsSectionTitle;

  const headerLinkSlot = document.createElement("div");
  headerLinkSlot.className = "flex items-center gap-1.5";
  header.append(heading, headerLinkSlot);

  const tabsBar = document.createElement("div");
  tabsBar.setAttribute("role", "tablist");
  tabsBar.className = "mb-2.5 flex min-w-0 flex-wrap items-center gap-1.5";

  const panelHost = document.createElement("div");
  panelHost.className = "min-w-0";

  section.append(header, tabsBar, panelHost);

  const disposeActivePanel = (): void => {
    activePanel?.dispose();
    activePanel = null;
    activePanelController?.abort();
    activePanelController = null;
  };

  const orderedSupportedCandidates = (): HarnessAuthCandidate[] =>
    candidates.filter((candidate) => supported.has(candidate.id));

  const renderSection = (): void => {
    const visible = orderedSupportedCandidates();
    if (visible.length === 0 || !getClient()?.harnessAuth) {
      section.hidden = true;
      disposeActivePanel();
      panelHost.replaceChildren();
      return;
    }
    section.hidden = false;
    if (!selectedHarnessId || !visible.some((c) => c.id === selectedHarnessId)) {
      selectedHarnessId = visible[0]?.id ?? null;
    }
    const selected = visible.find((c) => c.id === selectedHarnessId) ?? visible[0];
    if (!selected) return;

    headerLinkSlot.replaceChildren();
    if (options.onNavigateToHarness) {
      const navBtn = document.createElement("button");
      navBtn.type = "button";
      navBtn.className = COMPACT_BUTTON_CLASS;
      navBtn.textContent = messages.openConnections;
      navBtn.addEventListener("click", () => {
        options.onNavigateToHarness?.(selected.id);
      });
      headerLinkSlot.append(navBtn);
    }

    tabsBar.replaceChildren();
    for (const candidate of visible) {
      const candidateStatus = supported.get(candidate.id);
      const isSelected = candidate.id === selected.id;
      const pill = document.createElement("button");
      pill.type = "button";
      pill.setAttribute("role", "tab");
      pill.setAttribute("aria-selected", String(isSelected));
      pill.dataset.harnessAuthTab = candidate.id;
      pill.className = isSelected
        ? "inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-settings-border bg-settings-panel px-2.5 text-xs font-medium text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus"
        : "inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-transparent bg-settings-surface px-2.5 text-xs font-medium text-settings-muted transition-colors hover:bg-settings-hover hover:text-settings-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-settings-focus";

      const dot = document.createElement("span");
      dot.className = candidateStatus?.authenticated
        ? "size-1.5 shrink-0 rounded-full bg-settings-success"
        : "size-1.5 shrink-0 rounded-full bg-settings-subtle";

      const name = document.createElement("span");
      name.className = "truncate";
      name.textContent = candidate.name;

      pill.append(createRendererAgentIcon(candidate.id, 14, document, candidate.plugin), name, dot);
      if ((candidateStatus?.accounts.length ?? 0) > 1) {
        const count = document.createElement("span");
        count.className = "text-[10px] text-settings-subtle tabular-nums";
        count.textContent = String(candidateStatus?.accounts.length);
        pill.append(count);
      }
      pill.addEventListener("click", () => {
        if (selectedHarnessId === candidate.id) return;
        selectedHarnessId = candidate.id;
        renderSection();
      });
      tabsBar.append(pill);
    }

    if (activePanel?.harnessId !== selected.id) {
      disposeActivePanel();
      activePanelController = new AbortController();
      const panelSignal = activePanelController.signal;
      activePanel = mountHarnessAuthPanel(root, panelSignal, getClient, messages, {
        hostId: "local",
        harnessId: selected.id,
        harnessName: selected.name,
        ...(selected.plugin ? { plugin: selected.plugin } : {}),
        hideEmails,
        onAuthChanged: (next) => {
          supported.set(selected.id, next);
          renderSection();
          options.onAuthChanged?.(next);
        },
      });
      panelHost.replaceChildren(activePanel.element);
      void activePanel.refresh();
    } else {
      activePanel.setHideEmails(hideEmails);
    }
  };

  const probeCandidates = async (force = false): Promise<void> => {
    const client = getClient();
    if (!client?.harnessAuth || disposed || signal.aborted) {
      section.hidden = true;
      return;
    }
    const targets = force
      ? [...candidates]
      : candidates.filter((candidate) => !probed.has(candidate.id));
    if (targets.length === 0) {
      if (force) await activePanel?.refresh(true);
      renderSection();
      return;
    }

    let changed = false;
    await Promise.all(
      targets.map(async (candidate) => {
        probed.add(candidate.id);
        const entry = getAuthCacheEntry(document, "local", candidate.id);
        try {
          const activeLoginId =
            !force && isLoginPending(entry.status?.activeLogin) ? entry.activeLoginId : null;
          const next = activeLoginId
            ? await client.harnessAuth!({
                harnessId: candidate.id,
                action: "loginStatus",
                loginId: activeLoginId,
              })
            : await client.harnessAuth!({
                harnessId: candidate.id,
                action: "status",
                ...(force ? { refresh: true } : {}),
              });
          if (disposed || signal.aborted) return;
          entry.status = next;
          entry.unavailable = false;
          if (next.activeLogin && isLoginPending(next.activeLogin)) {
            entry.activeLoginId = next.activeLogin.loginId;
            if (entry.openedLoginId !== next.activeLogin.loginId) {
              entry.openedLoginId = null;
            }
            if (entry.submittedLoginId !== next.activeLogin.loginId) {
              entry.submittedLoginId = null;
            }
          } else {
            entry.activeLoginId = null;
            entry.openedLoginId = null;
            entry.submittedLoginId = null;
          }
          if (!supported.has(candidate.id)) changed = true;
          supported.set(candidate.id, next);
        } catch (error) {
          if (disposed || signal.aborted) return;
          if (isHarnessAuthUnavailableError(error)) {
            entry.unavailable = true;
            entry.status = null;
            entry.activeLoginId = null;
            entry.openedLoginId = null;
            entry.submittedLoginId = null;
            if (supported.delete(candidate.id)) changed = true;
          }
        }
      }),
    );

    if (disposed || signal.aborted) return;
    renderSection();
    if (force && activePanel) {
      await activePanel.refresh(true);
    }
    if (changed) options.onSupportedChanged?.();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    disposeActivePanel();
  };

  signal.addEventListener("abort", dispose, { once: true });

  return {
    section,
    setCandidates(next) {
      candidates = [...next];
      void probeCandidates(false);
    },
    setHideEmails(next) {
      hideEmails = next;
      activePanel?.setHideEmails(next);
    },
    supports(harnessId) {
      return supported.has(harnessId as HarnessId);
    },
    focusHarness(harnessId) {
      const id = harnessId as HarnessId;
      if (!supported.has(id)) return;
      selectedHarnessId = id;
      renderSection();
      if (typeof section.scrollIntoView === "function") {
        section.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    },
    refresh: (force = false) => probeCandidates(force),
    dispose,
  };
}

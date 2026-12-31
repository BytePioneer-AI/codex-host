/** Shared client store and RPC transport for Agent-collaborative sidebar browser tabs. */
import {
  SIDEBAR_BROWSER_COLLAB_LIST_METHOD,
  SIDEBAR_BROWSER_CONTROL_METHOD,
  type SidebarBrowserCollabTabSummary,
  type SidebarBrowserControlAction,
  type SidebarBrowserControlMode,
  type SidebarBrowserControlState,
} from "@codexhost/shared-contracts/sidebar-browser";

const COLLAB_TAB_PREFIX = "collab:";
const POPUP_TAB_PREFIX = "popup:";
const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_DRAFT_PREFIX = "web-remote:draft-";
const REMOTE_CONTROL_PREFIX = "remote-control:";

export interface DecodedSessionIdentity {
  readonly raw: string;
  readonly hostId?: string;
  readonly threadId?: string;
}

/**
 * Decode a local or compound remote Peer session ID into its underlying host/thread identity.
 * Supports:
 * - bare local thread IDs (`<threadId>`)
 * - canonical base64url remote IDs (`web-remote:<base64url(JSON.stringify([hostId, threadId]))>`)
 * - colon-delimited remote IDs (`web-remote:<hostId>:<threadId>`, `remote-control:<hostId>:<threadId>`)
 */
export function decodeSessionIdentity(sessionId: string): DecodedSessionIdentity {
  if (!sessionId) return { raw: sessionId };
  if (sessionId.startsWith(REMOTE_DRAFT_PREFIX)) return { raw: sessionId };
  if (sessionId.startsWith(REMOTE_SESSION_PREFIX)) {
    const encoded = sessionId.slice(REMOTE_SESSION_PREFIX.length);
    if (!encoded) return { raw: sessionId };
    if (!encoded.includes(":")) {
      try {
        const base64 = encoded.replace(/-/gu, "+").replace(/_/gu, "/");
        const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (
          Array.isArray(parsed) &&
          typeof parsed[0] === "string" &&
          parsed[0].length > 0 &&
          typeof parsed[1] === "string" &&
          parsed[1].length > 0
        ) {
          return { raw: sessionId, hostId: parsed[0], threadId: parsed[1] };
        }
      } catch {
        // Fall through to opaque raw identity for non-tuple remote IDs.
      }
      return { raw: sessionId };
    }
    const splitAt = encoded.lastIndexOf(":");
    if (splitAt > 0 && splitAt < encoded.length - 1) {
      return {
        raw: sessionId,
        hostId: encoded.slice(0, splitAt),
        threadId: encoded.slice(splitAt + 1),
      };
    }
    return { raw: sessionId };
  }
  if (sessionId.startsWith(REMOTE_CONTROL_PREFIX)) {
    const rest = sessionId.slice(REMOTE_CONTROL_PREFIX.length);
    const splitAt = rest.lastIndexOf(":");
    if (splitAt > 0 && splitAt < rest.length - 1) {
      return {
        raw: sessionId,
        hostId: `${REMOTE_CONTROL_PREFIX}${rest.slice(0, splitAt)}`,
        threadId: rest.slice(splitAt + 1),
      };
    }
    return { raw: sessionId };
  }
  return { raw: sessionId, threadId: sessionId };
}

/**
 * Exact session matching across bare thread IDs and compound remote Peer session IDs,
 * permitting legacy bare bindings but never projecting a scoped binding onto a local session.
 */
export function matchesSessionId(
  candidateId: string | undefined,
  sessionId: string | undefined,
): boolean {
  if (!candidateId || !sessionId) return false;
  if (candidateId === sessionId) return true;
  const candidate = decodeSessionIdentity(candidateId);
  const session = decodeSessionIdentity(sessionId);
  if (candidate.hostId !== undefined && candidate.hostId !== session.hostId) {
    return false;
  }
  return (
    candidate.threadId !== undefined &&
    session.threadId !== undefined &&
    candidate.threadId === session.threadId
  );
}

export function isCollabTabKey(tabKey: string | undefined): boolean {
  return typeof tabKey === "string" && tabKey.startsWith(COLLAB_TAB_PREFIX);
}

export function isPopupTabKey(tabKey: string | undefined): boolean {
  return typeof tabKey === "string" && tabKey.startsWith(POPUP_TAB_PREFIX);
}

export function buildCollabTabKey(sessionId: string, tabId: string): string {
  const safeSession = sessionId.replace(/[^a-zA-Z0-9_.:-]/gu, "_");
  const safeTab = tabId.replace(/[^a-zA-Z0-9_.:-]/gu, "_");
  return `${COLLAB_TAB_PREFIX}${safeSession}:${safeTab}`.slice(0, 256);
}

function createRpcId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `sb-${String(Date.now())}-${Math.random().toString(36).slice(2, 10)}`;
}

function rpcUrl(method: string): string {
  const relative = `api/${method}`;
  if (typeof document !== "undefined" && typeof document.baseURI === "string") {
    try {
      return new URL(relative, document.baseURI).toString();
    } catch {
      return relative;
    }
  }
  return relative;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isControlMode(value: unknown): value is SidebarBrowserControlMode {
  return (
    value === "idle" ||
    value === "agent_driving" ||
    value === "awaiting_user" ||
    value === "user_control"
  );
}

/** Validate a single collaborative tab summary without pulling in zod. */
export function parseSidebarBrowserCollabTabSummary(
  raw: unknown,
): SidebarBrowserCollabTabSummary | undefined {
  const record = asRecord(raw);
  if (record === undefined) return undefined;
  const {
    tabKey,
    pageInstanceId,
    collabTab,
    createdByAgent,
    boundThreadId,
    boundAgentLabel,
    controlMode,
    actionText,
    handoffReason,
    displayUrl,
    title,
    updatedAt,
  } = record;
  if (
    typeof tabKey !== "string" ||
    tabKey.length === 0 ||
    typeof pageInstanceId !== "string" ||
    typeof collabTab !== "boolean" ||
    typeof createdByAgent !== "boolean" ||
    !isControlMode(controlMode) ||
    typeof title !== "string" ||
    typeof updatedAt !== "number" ||
    !Number.isFinite(updatedAt)
  ) {
    return undefined;
  }
  if (boundThreadId !== undefined && typeof boundThreadId !== "string") return undefined;
  if (boundAgentLabel !== undefined && typeof boundAgentLabel !== "string") return undefined;
  if (actionText !== undefined && typeof actionText !== "string") return undefined;
  if (handoffReason !== undefined && typeof handoffReason !== "string") return undefined;
  if (displayUrl !== undefined && typeof displayUrl !== "string") return undefined;
  return {
    tabKey,
    pageInstanceId,
    collabTab,
    createdByAgent,
    ...(boundThreadId === undefined ? {} : { boundThreadId }),
    ...(boundAgentLabel === undefined ? {} : { boundAgentLabel }),
    controlMode,
    ...(actionText === undefined ? {} : { actionText }),
    ...(handoffReason === undefined ? {} : { handoffReason }),
    ...(displayUrl === undefined ? {} : { displayUrl }),
    title,
    updatedAt,
  };
}

/** Validate a `{ tabs: SidebarBrowserCollabTabSummary[] }` event or RPC payload. */
export function parseSidebarBrowserCollabTabsPayload(
  raw: unknown,
): readonly SidebarBrowserCollabTabSummary[] | undefined {
  const record = asRecord(raw);
  if (record === undefined || !Array.isArray(record.tabs)) return undefined;
  const parsed: SidebarBrowserCollabTabSummary[] = [];
  for (const entry of record.tabs) {
    const summary = parseSidebarBrowserCollabTabSummary(entry);
    if (summary !== undefined) parsed.push(summary);
  }
  return parsed;
}

export async function callSidebarBrowserRpc<T>(
  method: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<T | undefined> {
  const response = await fetchImpl(rpcUrl(method), {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: createRpcId(),
      method,
      payload: { args },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) return undefined;
  const envelope = (await response.json()) as {
    result?: { ok: true; value: T } | { ok: false; error?: { message?: string } };
  };
  if (envelope.result?.ok !== true) return undefined;
  return envelope.result.value;
}

/** Query active collaborative sidebar browser tabs from the Host on startup or reconnect. */
export async function fetchSidebarBrowserCollabList(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly SidebarBrowserCollabTabSummary[] | undefined> {
  try {
    const value = await callSidebarBrowserRpc<unknown>(
      SIDEBAR_BROWSER_COLLAB_LIST_METHOD,
      {},
      signal,
      fetchImpl,
    );
    return parseSidebarBrowserCollabTabsPayload(value);
  } catch {
    return undefined;
  }
}

/** Invoke takeover or handback on a collaborative sidebar browser tab via Host RPC. */
export async function sendSidebarBrowserControl(
  tabKey: string,
  action: SidebarBrowserControlAction,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const value = await callSidebarBrowserRpc<unknown>(
      SIDEBAR_BROWSER_CONTROL_METHOD,
      { tabKey, action },
      signal,
      fetchImpl,
    );
    return value !== undefined;
  } catch {
    return false;
  }
}

export interface SidebarBrowserCollabSnapshot {
  readonly tabs: readonly SidebarBrowserCollabTabSummary[];
  readonly byKey: ReadonlyMap<string, SidebarBrowserCollabTabSummary>;
  readonly version: number;
}

export interface SidebarBrowserLocalFrameControl {
  readonly takeover: () => void;
  readonly handback: () => void;
  readonly dismiss: () => void;
}

interface TabBinding {
  readonly tabId: string;
  readonly sessionId: string;
  readonly tabKey: string;
}

export interface SidebarBrowserCollabStoreOptions {
  readonly fetchList?: typeof fetchSidebarBrowserCollabList;
  readonly sendControl?: typeof sendSidebarBrowserControl;
}

function tabBindingKey(sessionId: string, tabId: string): string {
  return `${sessionId}\0${tabId}`;
}

/** Lightweight reactive store bridging WebSocket control-state, Host collab events, and chat dock. */
export class SidebarBrowserCollabStore {
  private readonly listeners = new Set<() => void>();
  private readonly autoOpenListeners = new Set<(tab: SidebarBrowserCollabTabSummary) => unknown>();
  private readonly serverSyncListeners = new Set<
    (tabs: readonly SidebarBrowserCollabTabSummary[]) => void
  >();
  private readonly serverTabs = new Map<string, SidebarBrowserCollabTabSummary>();
  private readonly localOverrides = new Map<string, SidebarBrowserCollabTabSummary>();
  private readonly bindingsBySessionAndTab = new Map<string, TabBinding>();
  private readonly bindingsByKey = new Map<string, TabBinding>();
  private readonly frameControls = new Map<string, SidebarBrowserLocalFrameControl>();
  private readonly dismissedDockTokens = new Map<string, number>();
  private readonly autoOpenedSignatures = new Set<string>();
  private readonly fetchList: typeof fetchSidebarBrowserCollabList;
  private readonly sendControl: typeof sendSidebarBrowserControl;
  private serverSynced = false;
  private version = 0;
  private snapshot: SidebarBrowserCollabSnapshot = {
    tabs: [],
    byKey: new Map(),
    version: 0,
  };
  private refreshAbort: AbortController | undefined;

  constructor(options: SidebarBrowserCollabStoreOptions = {}) {
    this.fetchList = options.fetchList ?? fetchSidebarBrowserCollabList;
    this.sendControl = options.sendControl ?? sendSidebarBrowserControl;
  }

  getSnapshot = (): SidebarBrowserCollabSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Register a handler invoked when an unshown driving/handoff tab arrives.
   * Return `false` if the target session is not currently mounted so auto-open stays pending.
   */
  onAutoOpen(listener: (tab: SidebarBrowserCollabTabSummary) => unknown): () => void {
    this.autoOpenListeners.add(listener);
    return () => {
      this.autoOpenListeners.delete(listener);
    };
  }

  private autoOpenSignature(
    tab: Pick<
      SidebarBrowserCollabTabSummary,
      "tabKey" | "pageInstanceId" | "controlMode" | "handoffReason"
    >,
  ): string {
    return tab.controlMode === "awaiting_user"
      ? `${tab.tabKey}::${tab.pageInstanceId}::awaiting_user::${tab.handoffReason ?? ""}`
      : `${tab.tabKey}::${tab.pageInstanceId}`;
  }

  /** True once this client has already shown or attached `tab` for its current state signature. */
  hasAutoOpened(
    tab: Pick<
      SidebarBrowserCollabTabSummary,
      "tabKey" | "pageInstanceId" | "controlMode" | "handoffReason"
    >,
  ): boolean {
    return this.autoOpenedSignatures.has(this.autoOpenSignature(tab));
  }

  /** Mark `tab` as already shown/attached so manual closure will not immediately reopen it. */
  markAutoOpened(
    tab: Pick<
      SidebarBrowserCollabTabSummary,
      "tabKey" | "pageInstanceId" | "controlMode" | "handoffReason"
    >,
  ): void {
    this.autoOpenedSignatures.add(`${tab.tabKey}::${tab.pageInstanceId}`);
    if (tab.controlMode === "awaiting_user") {
      this.autoOpenedSignatures.add(this.autoOpenSignature(tab));
    }
  }

  /** Subscribe to server-authoritative `collab-changed` / `collab-list` snapshots. */
  onServerSync(listener: (tabs: readonly SidebarBrowserCollabTabSummary[]) => void): () => void {
    this.serverSyncListeners.add(listener);
    return () => {
      this.serverSyncListeners.delete(listener);
    };
  }

  /** True once at least one server-authoritative snapshot has been applied. */
  hasServerSnapshot(): boolean {
    return this.serverSynced;
  }

  /** Latest server-authoritative collaborative tab list. */
  getServerTabs(): readonly SidebarBrowserCollabTabSummary[] {
    return [...this.serverTabs.values()];
  }

  /** Register a mounted sidebar tab's binding to its server-side `tabKey`. */
  bindTab(tabId: string, sessionId: string, tabKey: string): () => void {
    const compositeKey = tabBindingKey(sessionId, tabId);
    const binding: TabBinding = { tabId, sessionId, tabKey };
    const previous = this.bindingsBySessionAndTab.get(compositeKey);
    if (previous !== undefined && this.bindingsByKey.get(previous.tabKey) === previous) {
      this.bindingsByKey.delete(previous.tabKey);
    }
    this.bindingsBySessionAndTab.set(compositeKey, binding);
    this.bindingsByKey.set(tabKey, binding);
    this.emit();
    return () => {
      if (this.bindingsBySessionAndTab.get(compositeKey) === binding) {
        this.bindingsBySessionAndTab.delete(compositeKey);
      }
      if (this.bindingsByKey.get(tabKey) === binding) {
        this.bindingsByKey.delete(tabKey);
      }
      this.emit();
    };
  }

  /** Remove any live binding associated with a closed sidebar tab in one session. */
  unbindTab(sessionId: string, tabId: string): void {
    const compositeKey = tabBindingKey(sessionId, tabId);
    const existing = this.bindingsBySessionAndTab.get(compositeKey);
    if (existing === undefined) return;
    this.bindingsBySessionAndTab.delete(compositeKey);
    if (this.bindingsByKey.get(existing.tabKey) === existing) {
      this.bindingsByKey.delete(existing.tabKey);
    }
    this.emit();
  }

  /** Register a live `RemoteFrame`'s optimistic control handlers for instant dock takeovers. */
  registerFrameControl(tabKey: string, control: SidebarBrowserLocalFrameControl): () => void {
    this.frameControls.set(tabKey, control);
    return () => {
      if (this.frameControls.get(tabKey) === control) {
        this.frameControls.delete(tabKey);
      }
    };
  }

  findBindingForKey(tabKey: string): TabBinding | undefined {
    return this.bindingsByKey.get(tabKey);
  }

  findBindingForTabId(sessionId: string, tabId: string): TabBinding | undefined {
    return this.bindingsBySessionAndTab.get(tabBindingKey(sessionId, tabId));
  }

  /** Replace the server-authoritative summary list from `collab-changed` or `collab-list`. */
  applyServerTabs(tabs: readonly SidebarBrowserCollabTabSummary[]): void {
    const nextServer = new Map<string, SidebarBrowserCollabTabSummary>();
    const newlyDriving: SidebarBrowserCollabTabSummary[] = [];

    for (const tab of tabs) {
      nextServer.set(tab.tabKey, tab);
      const local = this.localOverrides.get(tab.tabKey);
      if (local !== undefined && tab.updatedAt >= local.updatedAt) {
        this.localOverrides.delete(tab.tabKey);
      }
      if (tab.controlMode === "idle" || tab.controlMode === "agent_driving") {
        const prefix = `${tab.tabKey}::`;
        for (const sig of this.autoOpenedSignatures) {
          if (sig.startsWith(prefix) && sig.includes("::awaiting_user::")) {
            this.autoOpenedSignatures.delete(sig);
          }
        }
      }
      if (tab.controlMode === "agent_driving" || tab.controlMode === "awaiting_user") {
        this.dismissedDockTokens.delete(tab.tabKey);
        if (!this.hasAutoOpened(tab)) {
          newlyDriving.push(tab);
        }
      }
    }

    // Clear stale local overrides whose server tab disappeared from the previous snapshot
    // or is no longer bound locally.
    for (const key of [...this.localOverrides.keys()]) {
      if (!nextServer.has(key) && (this.serverTabs.has(key) || !this.bindingsByKey.has(key))) {
        this.localOverrides.delete(key);
      }
    }

    this.serverTabs.clear();
    for (const [key, value] of nextServer) this.serverTabs.set(key, value);
    this.serverSynced = true;
    this.emit();

    const authoritativeTabs = [...this.serverTabs.values()];
    for (const listener of this.serverSyncListeners) listener(authoritativeTabs);

    for (const tab of newlyDriving) {
      if (this.hasAutoOpened(tab)) continue;
      let opened = false;
      for (const listener of this.autoOpenListeners) {
        if (listener(tab) !== false) opened = true;
      }
      if (opened) this.markAutoOpened(tab);
    }
  }

  /** Mirror live WebSocket `control-state` from a mounted `RemoteFrame` immediately. */
  reportLocalControlState(
    tabKey: string,
    sessionId: string | undefined,
    state: SidebarBrowserControlState,
    meta?: { readonly url?: string; readonly title?: string },
  ): void {
    const existing = this.localOverrides.get(tabKey) ?? this.serverTabs.get(tabKey);
    const now = Date.now();
    const boundThreadId =
      state.mode === "agent_driving" || state.mode === "awaiting_user"
        ? state.threadId
        : state.mode === "user_control"
          ? (state.previousThreadId ?? existing?.boundThreadId ?? sessionId)
          : (state.boundThreadId ?? existing?.boundThreadId ?? sessionId);
    const boundAgentLabel =
      state.mode === "agent_driving" || state.mode === "awaiting_user"
        ? state.agentLabel
        : state.mode === "user_control"
          ? (state.previousAgentLabel ?? existing?.boundAgentLabel)
          : (state.boundAgentLabel ?? existing?.boundAgentLabel);
    const handoffReason =
      state.mode === "awaiting_user"
        ? state.reason
        : state.mode === "user_control"
          ? state.handoffReason
          : undefined;

    const summary: SidebarBrowserCollabTabSummary = {
      tabKey,
      pageInstanceId: existing?.pageInstanceId ?? tabKey,
      collabTab: state.collabTab || existing?.collabTab === true || isCollabTabKey(tabKey),
      createdByAgent: existing?.createdByAgent ?? false,
      ...(boundThreadId === undefined ? {} : { boundThreadId }),
      ...(boundAgentLabel === undefined ? {} : { boundAgentLabel }),
      controlMode: state.mode,
      ...(state.mode === "agent_driving" ? { actionText: state.actionText } : {}),
      ...(handoffReason === undefined ? {} : { handoffReason }),
      ...(meta?.url !== undefined
        ? { displayUrl: meta.url }
        : state.mode === "idle" && state.displayUrl !== undefined
          ? { displayUrl: state.displayUrl }
          : existing?.displayUrl !== undefined
            ? { displayUrl: existing.displayUrl }
            : {}),
      title: meta?.title || existing?.title || "",
      updatedAt: now,
    };

    if (state.mode === "agent_driving" || state.mode === "awaiting_user") {
      this.dismissedDockTokens.delete(tabKey);
    }
    this.localOverrides.set(tabKey, summary);
    this.emit();
  }

  /** Take over a tab from outside the browser pane (e.g. chat composer dock): optimistic + RPC. */
  async takeover(tabKey: string): Promise<void> {
    const frameControl = this.frameControls.get(tabKey);
    if (frameControl !== undefined) {
      frameControl.takeover();
    } else {
      const existing = this.snapshot.byKey.get(tabKey);
      if (existing !== undefined) {
        this.localOverrides.set(tabKey, {
          ...existing,
          controlMode: "user_control",
          actionText: undefined,
          updatedAt: Date.now(),
        });
        this.emit();
      }
    }
    await this.sendControl(tabKey, "takeover");
  }

  /** Hand control back to the Agent from outside the browser pane: optimistic + RPC. */
  async handback(tabKey: string): Promise<void> {
    this.dismissedDockTokens.delete(tabKey);
    const frameControl = this.frameControls.get(tabKey);
    if (frameControl !== undefined) {
      frameControl.handback();
    } else {
      const existing = this.snapshot.byKey.get(tabKey);
      if (existing !== undefined) {
        this.localOverrides.set(tabKey, {
          ...existing,
          controlMode: "idle",
          actionText: undefined,
          handoffReason: undefined,
          updatedAt: Date.now(),
        });
        this.emit();
      }
    }
    await this.sendControl(tabKey, "handback");
  }

  /** Dismiss `user_control` or `awaiting_user` back to `idle` without waking the Agent. */
  async dismiss(tabKey: string): Promise<void> {
    this.dismissedDockTokens.delete(tabKey);
    const frameControl = this.frameControls.get(tabKey);
    if (frameControl !== undefined) {
      frameControl.dismiss();
    } else {
      const existing = this.snapshot.byKey.get(tabKey);
      if (existing !== undefined) {
        this.localOverrides.set(tabKey, {
          ...existing,
          controlMode: "idle",
          actionText: undefined,
          handoffReason: undefined,
          updatedAt: Date.now(),
        });
        this.emit();
      }
    }
    await this.sendControl(tabKey, "dismiss");
  }

  isDockDismissed(tab: SidebarBrowserCollabTabSummary): boolean {
    if (tab.controlMode === "agent_driving" || tab.controlMode === "awaiting_user") return false;
    const token = this.dismissedDockTokens.get(tab.tabKey);
    return token !== undefined && token >= tab.updatedAt;
  }

  private tabBelongsToSession(tab: SidebarBrowserCollabTabSummary, sessionId: string): boolean {
    if (!sessionId) return false;
    if (tab.boundThreadId) {
      return matchesSessionId(tab.boundThreadId, sessionId);
    }
    const decodedSession = decodeSessionIdentity(sessionId);
    const threadPrefix =
      decodedSession.threadId !== undefined && decodedSession.threadId !== sessionId
        ? decodedSession.threadId
        : undefined;
    const binding = this.bindingsByKey.get(tab.tabKey);
    return (
      matchesSessionId(binding?.sessionId, sessionId) ||
      tab.tabKey.startsWith(`${sessionId}:`) ||
      tab.tabKey.startsWith(`${COLLAB_TAB_PREFIX}${sessionId}:`) ||
      (threadPrefix !== undefined &&
        (tab.tabKey.startsWith(`${threadPrefix}:`) ||
          tab.tabKey.startsWith(`${COLLAB_TAB_PREFIX}${threadPrefix}:`)))
    );
  }

  /** Look up live collaborative state for a sidebar tab chip or body within one session. */
  getSummaryForTab(
    sessionId: string,
    tabId: string,
    fallbackTabKey?: string,
  ): SidebarBrowserCollabTabSummary | undefined {
    if (!sessionId) return undefined;
    const binding = this.findBindingForTabId(sessionId, tabId);
    const key = binding?.tabKey ?? fallbackTabKey;
    if (key !== undefined) {
      const direct = this.snapshot.byKey.get(key);
      if (
        direct !== undefined &&
        (binding !== undefined || this.tabBelongsToSession(direct, sessionId))
      ) {
        return direct;
      }
    }
    // Fallback match by suffix `:<tabId>` only when the tab belongs to the same session.
    const suffix = `:${tabId}`;
    for (const tab of this.snapshot.tabs) {
      if (!this.tabBelongsToSession(tab, sessionId)) continue;
      if (tab.tabKey === tabId || tab.tabKey.endsWith(suffix)) return tab;
    }
    return undefined;
  }

  /**
   * Surviving Agent-created collaborative tabs belonging to `sessionId` that have not yet been
   * mounted/shown in this client (including tabs that already settled into `idle` before the user
   * navigated to the thread). Existing open tabs are marked seen so manual closure is respected.
   */
  getPendingAgentTabsForSession(
    sessionId: string,
    openTabKeys: ReadonlySet<string> = new Set(),
  ): readonly SidebarBrowserCollabTabSummary[] {
    if (!sessionId) return [];
    const pending: SidebarBrowserCollabTabSummary[] = [];
    for (const tab of this.serverTabs.values()) {
      if (!tab.createdByAgent) continue;
      if (!this.tabBelongsToSession(tab, sessionId)) continue;
      if (openTabKeys.has(tab.tabKey) && tab.controlMode !== "awaiting_user") {
        this.markAutoOpened(tab);
        continue;
      }
      if (this.hasAutoOpened(tab)) continue;
      pending.push(tab);
    }
    // Open oldest-to-newest so the most recently updated tab ends up focused.
    pending.sort((a, b) => a.updatedAt - b.updatedAt);
    return pending;
  }

  /** Active (`awaiting_user`, `agent_driving`, or non-dismissed `user_control`) tabs associated with one session. */
  getActiveTabsForSession(sessionId: string): readonly SidebarBrowserCollabTabSummary[] {
    if (!sessionId) return [];
    const results: SidebarBrowserCollabTabSummary[] = [];
    for (const tab of this.snapshot.tabs) {
      if (tab.controlMode === "idle") continue;
      if (tab.controlMode === "user_control" && this.isDockDismissed(tab)) continue;
      if (this.tabBelongsToSession(tab, sessionId)) results.push(tab);
    }
    const rank = (mode: SidebarBrowserControlMode): number =>
      mode === "awaiting_user" ? 0 : mode === "agent_driving" ? 1 : 2;
    results.sort((a, b) => {
      if (a.controlMode !== b.controlMode) {
        return rank(a.controlMode) - rank(b.controlMode);
      }
      return b.updatedAt - a.updatedAt;
    });
    return results;
  }

  /** Fetch current collaborative tabs from the Host (called on mount and reconnect). */
  async refreshFromServer(): Promise<void> {
    this.refreshAbort?.abort();
    const abort = new AbortController();
    this.refreshAbort = abort;
    const tabs = await this.fetchList(abort.signal);
    if (abort.signal.aborted || tabs === undefined) return;
    this.applyServerTabs(tabs);
  }

  dispose(): void {
    this.refreshAbort?.abort();
    this.refreshAbort = undefined;
    this.listeners.clear();
    this.autoOpenListeners.clear();
    this.serverSyncListeners.clear();
    this.frameControls.clear();
  }

  private emit(): void {
    const merged = new Map<string, SidebarBrowserCollabTabSummary>(this.serverTabs);
    for (const [key, local] of this.localOverrides) {
      const server = merged.get(key);
      if (server === undefined || local.updatedAt >= server.updatedAt) {
        merged.set(key, local);
      }
    }
    const tabs = [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    this.version += 1;
    this.snapshot = { tabs, byKey: merged, version: this.version };
    for (const listener of this.listeners) listener();
  }
}

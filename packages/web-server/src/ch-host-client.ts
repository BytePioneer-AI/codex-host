/** Connect to one shared Host; native Launcher starts it on demand without Desktop.
 * This gateway never owns a Mapping Store or spawns a Harness. Explicit CDP is legacy-only.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CdpClient,
  listCdpTargets,
  HostClientChannel,
  assertHostMatchesRequestedCodexHome,
  codexHomeScopeFromPath,
  discoverHostClientChannel,
  ensureHostService,
  isHostClientChannelOnline,
  normalizeCodexHomeKey,
  requestedCodexHomeFromLaunch,
  sameCanonicalCodexHomePath,
  type HostServiceLaunch,
  type HostClientUpdate,
} from "@codexhost/desktop-control";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
  codexIsolationStateSchema,
  type ClientChannelDescriptor,
  HARNESS_NORMALIZE_SELECTION_METHOD,
  THREAD_TREE_DETACH_METHOD,
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  CODEX_STATUS_METHOD,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  SCHEDULES_RPC_METHODS,
  UI_CARDS_RPC_METHODS,
  ARTIFACTS_RPC_METHODS,
  THREAD_ARCHIVE_CONFIRM_METHOD,
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  THREAD_HANDOFF_METHOD,
  WORKTREE_CREATE_METHOD,
  WORKTREE_INSPECT_METHOD,
  WORKTREE_STORAGE_CLEAN_METHOD,
  WORKTREE_STORAGE_LIST_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
  clientThreadPinsSchema,
  type ClientThreadSnapshot,
  type ClientWorkspaceSnapshot,
  type ClientChannelResponse,
  type ClientChannelCursor,
  type ClientSnapshotOptions,
} from "@codexhost/shared-contracts";
import { isMethodUnavailableError, RpcError } from "./transport.ts";

export interface ChHostClient {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  projects(threadIds: string[]): Promise<ChProjectSnapshot>;
  /** Shared Host native sections; returns the confirmed official and External pin order. */
  pins(change?: ChPinChange): Promise<string[]>;
  /** Authoritative active Codex home path reported by the connected local Host, if known. */
  readonly nativeCodexHome?: string | undefined;
  /** Non-sensitive active Codex profile scope (`"shared"` or 32-char hex digest). */
  readonly nativeCodexHomeScope?: string | undefined;
  close(): void;
  readonly realtime?: {
    followThread?:
      | ((threadId: string, signal: AbortSignal, onDisconnect: () => void) => Promise<void>)
      | undefined;
    subscribe(
      listener: (event: HostClientUpdate) => void,
      after?: ClientChannelCursor,
      options?: { liveDelta?: boolean; composerSuggestion?: boolean },
    ): () => void;
    request<T = unknown>(
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<T>;
    snapshot(threadId: string, options?: ClientSnapshotOptions): Promise<ClientThreadSnapshot>;
    respond(input: ClientChannelResponse): Promise<{ resolved: boolean }>;
    /** True only when the connected Host Runtime descriptor advertises peer delegation support. */
    peerDelegationSupported?: () => boolean;
  };
}

export interface ChPinChange {
  threadId: string;
  pinned: boolean;
}

export interface ChProjectSnapshot {
  projects: ClientWorkspaceSnapshot["projects"];
  nativeProjects?: true | undefined;
  nativeProjectsEmpty?: true | undefined;
  assignments: Record<string, string>;
  projectless: string[];
  /** Projects in each native custom section, keyed by official section ID; shared Host only. */
  sectionProjects?: Record<string, string[]> | undefined;
  /** Projects pinned in Codex Desktop (`pinned-project-ids`), in Desktop order; shared Host only. */
  pinnedProjects?: string[] | undefined;
}

const exec = promisify(execFile);
// Legacy --ch-cdp Desktop RPC allowlist. Voice config/transcription methods MUST stay out of
// this set so Desktop RPC never forwards plaintext voice API keys to the official Codex app-server.
const METHODS = new Set([
  THREAD_ARCHIVE_CONFIRM_METHOD,
  "codexhost/thread/tree/read",
  THREAD_TREE_DETACH_METHOD,
  "codexhost/thread/pins/list",
  "codexhost/thread/sections/list",
  "codexhost/thread/sections/move",
  CLIENT_THREAD_SECTION_MUTATIONS.create.method,
  CLIENT_THREAD_SECTION_MUTATIONS.update.method,
  CLIENT_THREAD_SECTION_MUTATIONS.delete.method,
  "codexhost/thread/pins/set",
  "codexhost/thread/pins/reorder",
  "codexhost/harness/display-settings/get",
  "codexhost/harness/display-settings/set",
  "codexhost/harness/display-settings/capabilities",
  HARNESS_NORMALIZE_SELECTION_METHOD,
  "codexhost/harness/preferences/get",
  "codexhost/harness/preferences/patch",
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "thread/revert",
  "codexhost/thread/rewind",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/inject_items",
  "thread/name/set",
  "codexhost/thread/title/generate",
  "thread/archive",
  "thread/unarchive",
  "thread/delete",
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  "turn/start",
  "turn/interrupt",
  "turn/steer",
  "thread/queue/list",
  "thread/queue/add",
  "thread/queue/update",
  "thread/queue/delete",
  "thread/queue/reorder",
  "thread/queue/start",
  "codexhost/thread/queue/send-now",
  "codexhost/harness/plugins/list",
  "codexhost/harness/inspect",
  CODEX_STATUS_METHOD,
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  "codexhost/thread/inspect",
  "codexhost/thread/usage/inspect",
  "codexhost/thread/ownership/list",
  RELATED_THREADS_HOST_READ_METHOD,
  "codexhost/thread/catalog/read",
  "codexhost/thread/model/select",
  "codexhost/thread/thinking/select",
  "codexhost/thread/permission-mode/select",
  "codexhost/thread/commands/inspect",
  "codexhost/harness/commands/inspect",
  "codexhost/skills/list",
  "codexhost/thread/command/execute",
  "codexhost/thread/fork",
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  THREAD_HANDOFF_METHOD,
  "codexhost/harness/session-import/sources",
  "codexhost/harness/session-import/list",
  "codexhost/harness/session-import/import",
  ROLES_LIST_METHOD,
  ROLES_GET_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_DELETE_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  ...SCHEDULES_RPC_METHODS,
  ...UI_CARDS_RPC_METHODS,
  ...ARTIFACTS_RPC_METHODS,
  WORKTREE_INSPECT_METHOD,
  WORKTREE_CREATE_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  WORKTREE_STORAGE_LIST_METHOD,
  WORKTREE_STORAGE_CLEAN_METHOD,
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
]);

async function requestPins(
  request: ChHostClient["request"],
  change?: ChPinChange,
): Promise<string[]> {
  const value = await request(
    change ? "codexhost/thread/pins/set" : "codexhost/thread/pins/list",
    change ? { ...change } : {},
  );
  const parsed = clientThreadPinsSchema.safeParse(value);
  if (!parsed.success)
    throw new RpcError("host/pins-invalid", "Host returned an invalid native pin snapshot.");
  if (change && parsed.data.threadIds.includes(change.threadId) !== change.pinned)
    throw new RpcError("host/pins-unconfirmed", "Host did not confirm the requested pin state.");
  return [...new Set(parsed.data.threadIds)];
}

/** Discover only an existing Codex process's debugger flag; no process is launched or signalled. */
async function desktopEndpoints(explicit?: string): Promise<string[]> {
  if (explicit) return [explicit];
  if (process.platform === "win32")
    throw new RpcError(
      "host/endpoint-required",
      "Specify --ch-cdp for the running Desktop on Windows.",
    );
  const { stdout } = await exec("ps", ["-axo", "command="], { maxBuffer: 4 * 1024 * 1024 });
  const endpoints = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!/\/(?:Codex|ChatGPT)\.app\//u.test(line)) continue;
    const port = /--remote-debugging-port(?:=|\s+)(\d+)/u.exec(line)?.[1];
    if (port) endpoints.add(`http://127.0.0.1:${port}`);
  }
  return [...endpoints];
}

interface DesktopCodexScopeGuard {
  readonly expectedScope?: string | undefined;
  readonly expectedHome?: string | undefined;
  readonly onScopeChanged?: ((nextScope: string) => void) | undefined;
}

/** Connection loss does not retry a write: its outcome may already have applied. */
export class DesktopChHostClient implements ChHostClient {
  readonly nativeCodexHomeScope = undefined;
  private client: CdpClient | undefined;
  private connecting: Promise<CdpClient> | undefined;
  private closed = false;
  private scopeGuard: DesktopCodexScopeGuard | undefined;
  private scopeRetry: { at: number; delay: number; error: RpcError } | undefined;
  private onScopeRecovered: ((scope: string) => void) | undefined;
  private scopeRetryTimer: NodeJS.Timeout | undefined;
  constructor(private readonly endpoint?: string) {}

  /** Only retry the read-only identity probe. Never replay a user operation. */
  async probeCodexScope(onRecovered?: (scope: string) => void) {
    let unsupported = false;
    const read = () =>
      this.request(CODEX_ISOLATION_GET_METHOD, {}).catch((error: unknown) => {
        unsupported =
          isMethodUnavailableError(error) ||
          (error instanceof RpcError && /method not found/iu.test(error.message));
        return null;
      });
    const first = await read();
    const probed = codexIsolationStateSchema.safeParse(
      first === null && !unsupported ? await read() : first,
    );
    const startRecovery = () => {
      if (probed.success || !onRecovered || this.closed || this.onScopeRecovered) return;
      this.onScopeRecovered = onRecovered;
      // Arm the next probe only after its predecessor settles. A verified read closes this client.
      const retry = (delay: number): void => {
        if (this.closed || unsupported) return;
        this.scopeRetryTimer = setTimeout(async () => {
          await read();
          retry(Math.min(delay * 2, 30_000));
        }, delay).unref();
      };
      retry(1_000);
    };
    return { probed, startRecovery };
  }

  /** Bind a verified Codex home identity so any subsequent CDP (re)discovery refuses a different profile. */
  bindCodexScope(
    expectedScope: string | undefined,
    expectedHome: string | undefined,
    onScopeChanged?: (nextScope: string) => void,
  ): void {
    if (!expectedScope && !expectedHome) return;
    this.scopeGuard = { expectedScope, expectedHome, onScopeChanged };
  }

  private async verifyConnectedClientScope(client: CdpClient): Promise<void> {
    const guard = this.scopeGuard;
    if (!guard) return;
    const expression = `(async () => { const route = window.__codexhostHostRoutingV1?.forHost('local'); if (!route) return {ok:false}; try { return {ok:true,value:await route.manager.sendRequest(${JSON.stringify(CODEX_ISOLATION_GET_METHOD)},{})}; } catch { return {ok:false}; } })()`;
    const reply = await client
      .evaluate<{ ok: boolean; value?: unknown }>(expression, 2_000)
      .catch(() => null);
    const probed = reply?.ok ? codexIsolationStateSchema.safeParse(reply.value) : null;
    if (!probed?.success) this.deferScopeCheck();

    if (
      (guard.expectedScope === undefined || probed.data.scopeKey === guard.expectedScope) &&
      (guard.expectedHome === undefined ||
        (await sameCanonicalCodexHomePath(probed.data.effectiveHome, guard.expectedHome).catch(() =>
          this.deferScopeCheck(),
        )))
    ) {
      this.scopeRetry = undefined;
      return;
    }
    if (!this.closed) {
      this.close();
      guard.onScopeChanged?.(probed.data.scopeKey);
    }
    throw new RpcError(
      "host/codex-home-mismatch",
      `Reconnected Desktop Host uses a different Codex home (${probed.data.effectiveHome}); restart Web to apply the new profile.`,
    );
  }

  /** Reject this candidate; only a later request can start another identity check. */
  private deferScopeCheck(): never {
    const delay = this.scopeRetry ? Math.min(this.scopeRetry.delay * 2, 30_000) : 1_000;
    const error = new RpcError(
      "host/unavailable",
      "The active Codex home of the Desktop Host could not be verified. Try again shortly.",
    );
    this.scopeRetry = { at: performance.now() + delay, delay, error };
    throw error;
  }

  private connect(): Promise<CdpClient> {
    if (this.closed)
      return Promise.reject(new RpcError("host/offline", "The CH connection is closed."));
    if (this.client && !this.client.isClosed) return Promise.resolve(this.client);
    if (this.scopeRetry && performance.now() < this.scopeRetry.at)
      return Promise.reject(this.scopeRetry.error);
    this.connecting ??= this.discover().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async discover(): Promise<CdpClient> {
    for (const endpoint of await desktopEndpoints(this.endpoint)) {
      const targets = await listCdpTargets(endpoint).catch(() => []);
      for (const target of targets.filter((value) => value.type === "page")) {
        const client = await CdpClient.connect(target.webSocketDebuggerUrl, {
          commandTimeoutMs: 120_000,
        }).catch(() => null);
        if (!client) continue;
        try {
          const ready = await client.evaluate<boolean>(
            "!!window.__codexhostRendererBindingProbeV1 && (window.__codexhostHostRoutingV1?.knownHostIds?.() ?? []).includes('local')",
          );
          if (ready && !this.closed && this.scopeGuard)
            await this.verifyConnectedClientScope(client);
          if (ready && !this.closed) {
            this.client = client;
            return client;
          }
        } catch (error) {
          client.close();
          if (error instanceof RpcError) throw error;
          /* A detached or unrelated window is not the local Host. */
          continue;
        }
        client.close();
      }
    }
    throw new RpcError(
      "host/offline",
      "The local codexhost Desktop Host is unavailable. Start Codex through codexhost; Web will not create an independent session instead.",
    );
  }

  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!METHODS.has(method))
      throw new RpcError("host/method-unavailable", `Unsupported CH method: ${method}`);
    const client = await this.connect();
    // JSON literals only, never interpolate a path, model ID or user message as executable code.
    const expression = `(async () => { const route = window.__codexhostHostRoutingV1?.forHost('local'); if (!route) return {ok:false,error:'Local Host unavailable'}; try { return {ok:true,value:await route.manager.sendRequest(${JSON.stringify(method)},${JSON.stringify(params)})}; } catch(error) { return {ok:false,error:String(error?.message ?? error),code:error?.jsonRpcCode ?? error?.code}; } })()`;
    try {
      const reply = await client.evaluate<{
        ok: boolean;
        value?: T;
        error?: string;
        code?: number;
      }>(expression);
      if (!reply.ok)
        throw new RpcError(
          "host/rejected",
          reply.error ?? "CH rejected the operation.",
          reply.code === undefined ? {} : { hostCode: reply.code },
        );
      if (method === CODEX_ISOLATION_GET_METHOD && this.onScopeRecovered && !this.closed) {
        const recovered = codexIsolationStateSchema.safeParse(reply.value);
        if (recovered.success) {
          // Workspaces and search were initialized as unconfirmed. Only a new
          // Web service can bind them all to the newly verified profile.
          const onRecovered = this.onScopeRecovered;
          this.close();
          onRecovered(recovered.data.scopeKey);
        }
      }
      return reply.value as T;
    } catch (error) {
      if (!(error instanceof RpcError)) client.close();
      throw error instanceof RpcError
        ? error
        : new RpcError(
            "host/disconnected",
            "CH connection lost; the operation outcome may be unknown. Refresh before retrying.",
          );
    }
  }

  /** Read existing native project metadata; never save assignments or create GUI projects. */
  async projects(threadIds: string[]): Promise<ChProjectSnapshot> {
    const client = await this.connect();
    const expression = `(async () => {
      const manager = window.__codexhostHostRoutingV1?.forHost('local')?.manager;
      const storage = manager?.threadWorkspaceStorage?.storage;
      if (!storage?.readGlobalState) throw new Error('Native project metadata unavailable');
      const [local, order, assigned, projectlessIds] = await Promise.all(['local-projects','project-order','thread-project-assignments','projectless-thread-ids'].map(key => storage.readGlobalState(key)));
      const ids = ${JSON.stringify(threadIds)};
      const stored = new Map();
      for (const project of Object.values(local ?? {})) {
        if (typeof project?.id === 'string' && !stored.has(project.id)) stored.set(project.id, project);
      }
      const projects = [...new Set(Array.isArray(order) ? order : [])].flatMap(id => {
        const project = stored.get(id);
        return project ? [{id:project.id,name:project.name,rootPaths:project.rootPaths}] : [];
      });
      return {projects,assignments:Object.fromEntries(ids.flatMap(id => assigned?.[id]?.projectKind === 'local' ? [[id,assigned[id].projectId]] : [])),projectless:ids.filter(id => Array.isArray(projectlessIds) && projectlessIds.includes(id))};
    })()`;
    try {
      return await client.evaluate<ChProjectSnapshot>(expression);
    } catch {
      throw new RpcError(
        "host/projects-unavailable",
        "Native project metadata is unavailable; execution cwd will not be guessed as a project.",
      );
    }
  }

  pins(change?: ChPinChange): Promise<string[]> {
    return requestPins((method, params) => this.request(method, params), change);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.scopeRetryTimer);
    this.scopeRetryTimer = undefined;
    this.onScopeRecovered = undefined;
    this.client?.close();
    this.client = undefined;
  }
}

/** Derive a confirmed Codex home scope from a verified Host descriptor (including legacy Hosts with nativeCodexHome). */
export async function resolveDescriptorCodexHomeScope(
  descriptor: Pick<ClientChannelDescriptor, "nativeCodexHome" | "nativeCodexHomeScope">,
): Promise<string | undefined> {
  if (descriptor.nativeCodexHomeScope) return descriptor.nativeCodexHomeScope;
  if (!descriptor.nativeCodexHome) return undefined;
  return codexHomeScopeFromPath(descriptor.nativeCodexHome);
}

/** Prefer the stable owner channel; explicit CDP remains the legacy/test route.
 * Once selected, an event connection never silently falls back after a failure.
 */
export async function createChHostClient(
  options: {
    cdp?: string;
    directory?: string;
    launch?: HostServiceLaunch;
    onScopeChanged?: (nextScope: string) => void;
  } = {},
): Promise<ChHostClient> {
  const desktop = new DesktopChHostClient(options.cdp);
  const directory =
    options.directory ??
    join(options.launch?.dataDirectory ?? join(homedir(), ".codexhost"), "client-hosts");
  const legacy = options.cdp && !options.directory;
  const requestedCodexHome = await requestedCodexHomeFromLaunch(options.launch);
  let endpoint = legacy ? null : await discoverHostClientChannel(directory);
  const endpointOnline = endpoint !== null && (await isHostClientChannelOnline(endpoint));
  if (!legacy && endpoint && endpointOnline) {
    try {
      await assertHostMatchesRequestedCodexHome(
        endpoint,
        requestedCodexHome,
        options.launch?.codexHomeSource,
      );
    } catch (error) {
      throw new RpcError(
        "host/codex-home-mismatch",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (!legacy && options.launch && (!endpoint || !endpointOnline)) {
    if (resolve(directory) !== join(options.launch.dataDirectory, "client-hosts"))
      throw new RpcError(
        "host/unavailable",
        "Independent Host control directory must be <ch-data>/client-hosts; specify --ch-data for startup.",
      );
    await ensureHostService(options.launch);
    endpoint = await discoverHostClientChannel(directory);
  }
  if (!endpoint && (options.directory !== undefined || (!legacy && options.launch)))
    throw new RpcError(
      "host/unavailable",
      "CH client channel not found; start an updated local Host or check --ch-control-directory.",
    );
  if (!endpoint) {
    // Best-effort probe of active Codex home scope when attaching via legacy CDP.
    const { probed, startRecovery } = await desktop.probeCodexScope(options.onScopeChanged);
    try {
      await assertHostMatchesRequestedCodexHome(
        probed.success
          ? {
              nativeCodexHome: probed.data.effectiveHome,
              nativeCodexHomeScope: probed.data.scopeKey,
            }
          : {},
        requestedCodexHome,
        options.launch?.codexHomeSource,
      );
    } catch (error) {
      desktop.close();
      throw new RpcError(
        "host/codex-home-mismatch",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (probed.success) {
      desktop.bindCodexScope(
        probed.data.scopeKey,
        probed.data.effectiveHome,
        options.onScopeChanged,
      );
      return {
        request: desktop.request.bind(desktop),
        projects: desktop.projects.bind(desktop),
        pins: desktop.pins.bind(desktop),
        close: desktop.close.bind(desktop),
        nativeCodexHome: probed.data.effectiveHome,
        nativeCodexHomeScope: probed.data.scopeKey,
      };
    }
    startRecovery();
    return desktop;
  }
  const launch = endpoint.owner === "service" ? options.launch : undefined;
  let boundScope: string | undefined;
  let boundScopeKey: string | undefined;
  const channel = new HostClientChannel(
    directory,
    endpoint,
    launch ? () => ensureHostService(launch) : undefined,
    {
      onCodexHomeMismatch: () => options.onScopeChanged?.("unknown"),
      validateDescriptor: (descriptor) => {
        const nextKey =
          descriptor.nativeCodexHomeScope ??
          (descriptor.nativeCodexHome
            ? `path:${normalizeCodexHomeKey(descriptor.nativeCodexHome)}`
            : "unknown");
        if (boundScopeKey === undefined) {
          boundScope = descriptor.nativeCodexHomeScope;
          boundScopeKey = nextKey;
          return true;
        }
        if (nextKey !== boundScopeKey) {
          options.onScopeChanged?.(descriptor.nativeCodexHomeScope ?? "unknown");
          return false;
        }
        return true;
      },
    },
  );
  try {
    await channel.start();
  } catch (error) {
    channel.close();
    throw error;
  }
  let verifiedCodexHome = channel.nativeCodexHome;
  let verifiedCodexHomeScope =
    boundScope ??
    (await resolveDescriptorCodexHomeScope({
      nativeCodexHome: verifiedCodexHome,
      nativeCodexHomeScope: channel.nativeCodexHomeScope,
    }));
  if (verifiedCodexHomeScope === undefined) {
    const probed = await channel
      .request(CODEX_ISOLATION_GET_METHOD, {}, 2_000)
      .then((value) => codexIsolationStateSchema.safeParse(value))
      .catch(() => null);
    if (probed?.success) {
      verifiedCodexHome ??= probed.data.effectiveHome;
      verifiedCodexHomeScope = probed.data.scopeKey;
    }
  }
  try {
    await assertHostMatchesRequestedCodexHome(
      {
        nativeCodexHome: verifiedCodexHome,
        nativeCodexHomeScope: verifiedCodexHomeScope,
      },
      requestedCodexHome,
      options.launch?.codexHomeSource,
    );
  } catch (error) {
    channel.close();
    throw new RpcError(
      "host/codex-home-mismatch",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (
    options.launch?.codexHomeSource === "isolated" &&
    verifiedCodexHomeScope === undefined &&
    !verifiedCodexHome
  ) {
    channel.close();
    throw new RpcError(
      "host/unavailable",
      "Running Host does not report Codex data isolation status; update and restart CodexHost services first.",
    );
  }
  if (endpoint.owner !== "service") {
    desktop.bindCodexScope(verifiedCodexHomeScope, verifiedCodexHome, options.onScopeChanged);
  }
  async function hostOperation<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const data = error instanceof Error && "data" in error ? error.data : undefined;
      const message = error instanceof Error ? error.message : "Host request failed";
      if (code === HostClientChannel.disconnectedCode)
        throw new RpcError(code, message, { requestNotSent: true });
      throw new RpcError(code === -32094 ? "host/resync" : "host/rejected", message, {
        ...(code === undefined ? {} : { hostCode: code }),
        ...(data === undefined ? {} : { hostData: data }),
      });
    }
  }
  const request: ChHostClient["request"] = (method, params, timeoutMs) =>
    hostOperation(channel.request(method, params, timeoutMs));
  const realtimeRequest = <T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> => hostOperation(channel.request<T>(method, params, timeoutMs));
  const followThread = channel.followThread.bind(channel);
  return {
    realtime: {
      // Reconnection may change the Host descriptor and its observation support.
      get followThread() {
        return channel.nativeThreadFollowSupported ? followThread : undefined;
      },
      subscribe: (listener, after, options) => channel.subscribe(listener, after, options),
      request: realtimeRequest,
      snapshot: (threadId, options) => hostOperation(channel.snapshot(threadId, options)),
      respond: (input) => hostOperation(channel.respond(input)),
      peerDelegationSupported: () => channel.peerDelegationSupported,
    },
    request,
    nativeCodexHome: verifiedCodexHome,
    nativeCodexHomeScope: verifiedCodexHomeScope,
    projects: (ids) =>
      endpoint?.owner === "service"
        ? channel.request<ClientWorkspaceSnapshot>("codexhost/workspace/read", {
            threadIds: ids,
            nativeProjects: true,
            allowEmptyNativeFallback: true,
          })
        : desktop.projects(ids),
    pins: (change) => requestPins((method, params) => channel.request(method, params), change),
    close() {
      channel.close();
      desktop.close();
    },
  };
}

/** Coordinates deferred Host Codex-profile scope changes between startup and Web shutdown. */
export function createHostScopeChangeController(options: {
  readonly background: boolean;
  readonly restartExitCode: number;
}): {
  readonly onScopeChanged: (nextScope: string) => void;
  bindShutdown(shutdown: (exitCode?: number) => Promise<void>): void;
} {
  let boundShutdown: ((exitCode?: number) => Promise<void>) | undefined;
  let pendingScope: string | undefined;
  const dispatch = (nextScope: string): void => {
    if (options.background) {
      console.warn(
        `[web] Shared Host switched Codex data profile (${nextScope}); restarting Web service.`,
      );
      void boundShutdown?.(options.restartExitCode);
    } else {
      console.warn(
        `[web] Shared Host switched Codex data profile (${nextScope}); Host connection closed to prevent cross-profile writes. Restart the Web server to use the new profile.`,
      );
    }
  };
  return {
    onScopeChanged(nextScope: string): void {
      if (boundShutdown) dispatch(nextScope);
      else pendingScope = nextScope;
    },
    bindShutdown(shutdown: (exitCode?: number) => Promise<void>): void {
      boundShutdown = shutdown;
      if (pendingScope !== undefined) {
        const nextScope = pendingScope;
        pendingScope = undefined;
        dispatch(nextScope);
      }
    },
  };
}

/** Bind an active Host `nativeCodexHome` onto remote SSH session calls (`null` skips local default fallback). */
export function bindCodexHomeToRemoteCall<TOp, TRes>(
  call: (op: TOp, path?: undefined, opts?: { codexHome?: string | null }) => TRes,
  codexHome: string | undefined,
): (op: TOp) => TRes {
  const bound = codexHome ?? null;
  return (op) => call(op, undefined, { codexHome: bound });
}

/** Connect the Web server's Shared Host client, wire scope-change restart handling, and publish scope to `$events`. */
export async function connectWebChHost(options: {
  readonly launcher: string;
  readonly dataDirectory: string;
  readonly bundledPlugins: string;
  readonly defaultRuntime: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly environment: NodeJS.ProcessEnv;
  readonly background: boolean;
  readonly restartExitCode: number;
  readonly setEventCodexHomeScope: (scope: string | undefined) => void;
}): Promise<{
  readonly chHost: ChHostClient;
  readonly codexScope: string;
  readonly bindShutdown: (shutdown: (exitCode?: number) => Promise<void>) => void;
}> {
  const str = (key: string): string | undefined =>
    typeof options.values[key] === "string" ? options.values[key] : undefined;
  const chNode = str("ch-node");
  const chRuntime = str("ch-host-runtime");
  const chCodexHome = str("ch-codex-home");
  const chData = str("ch-data");
  const chCdp = str("ch-cdp");
  const chControlDir = str("ch-control-directory");
  const directory = chControlDir ?? (chData ? join(resolve(chData), "client-hosts") : undefined);
  const scopeChange = createHostScopeChangeController({
    background: options.background,
    restartExitCode: options.restartExitCode,
  });
  const chHost = await createChHostClient({
    launch: {
      launcher: options.launcher,
      ...(chNode ? { node: resolve(chNode) } : {}),
      runtime: resolve(chRuntime ?? options.defaultRuntime),
      dataDirectory: options.dataDirectory,
      bundledPlugins: options.bundledPlugins,
      ...(chCodexHome ? { codexHome: resolve(chCodexHome) } : {}),
      environment: options.environment,
    },
    ...(directory ? { directory } : {}),
    ...(chCdp ? { cdp: chCdp } : {}),
    onScopeChanged: scopeChange.onScopeChanged,
  });
  options.setEventCodexHomeScope(chHost.nativeCodexHomeScope);
  return {
    chHost,
    codexScope: chHost.nativeCodexHomeScope ?? "unknown",
    bindShutdown: scopeChange.bindShutdown,
  };
}

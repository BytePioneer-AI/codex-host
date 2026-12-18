/** Connect to one shared Host; native Launcher starts it on demand without Desktop.
 * This gateway never owns a Mapping Store or spawns a Harness. Explicit CDP is legacy-only.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CdpClient,
  listCdpTargets,
  HostClientChannel,
  discoverHostClientChannel,
  ensureHostService,
  isHostClientChannelOnline,
  type HostServiceLaunch,
  type HostClientUpdate,
} from "@codexhost/desktop-control";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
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
  RELATED_THREADS_HOST_READ_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  THREAD_ARCHIVE_CONFIRM_METHOD,
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  THREAD_HANDOFF_METHOD,
  clientThreadPinsSchema,
  type ClientThreadSnapshot,
  type ClientWorkspaceSnapshot,
  type ClientChannelResponse,
  type ClientChannelCursor,
  type ClientSnapshotOptions,
} from "@codexhost/shared-contracts";
import { RpcError } from "./transport.ts";

export interface ChHostClient {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  projects(threadIds: string[]): Promise<ChProjectSnapshot>;
  /** Shared Host native sections; returns the confirmed official and External pin order. */
  pins(change?: ChPinChange): Promise<string[]>;
  close(): void;
  readonly realtime?: {
    followThread?:
      | ((threadId: string, signal: AbortSignal, onDisconnect: () => void) => Promise<void>)
      | undefined;
    subscribe(
      listener: (event: HostClientUpdate) => void,
      after?: ClientChannelCursor,
      options?: { liveDelta?: boolean },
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
  "codexhost/harness/preferences/get",
  "codexhost/harness/preferences/patch",
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "thread/revert",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/inject_items",
  "thread/name/set",
  "codexhost/thread/title/generate",
  "thread/archive",
  "thread/unarchive",
  "thread/delete",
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

/** Connection loss does not retry a write: its outcome may already have applied. */
export class DesktopChHostClient implements ChHostClient {
  private client: CdpClient | undefined;
  private connecting: Promise<CdpClient> | undefined;
  private closed = false;
  constructor(
    private readonly endpoint?: string,
    private readonly controlDirectory?: string,
  ) {}

  private connect(): Promise<CdpClient> {
    if (this.closed)
      return Promise.reject(new RpcError("host/offline", "The CH connection is closed."));
    if (this.client) return Promise.resolve(this.client);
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
          if (ready && !this.closed) {
            this.client = client;
            return client;
          }
        } catch {
          /* A detached or unrelated window is not the local Host. */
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
    // CDP's manager always presents as Desktop. Web upload references must instead
    // travel on the authenticated client channel of the same local room.
    if (
      method === GROUPS_POST_MESSAGE_METHOD &&
      Array.isArray(params.attachments) &&
      params.attachments.length &&
      this.controlDirectory
    ) {
      const directory = this.controlDirectory;
      const endpoint = await discoverHostClientChannel(directory);
      if (endpoint) {
        const channel = new HostClientChannel(directory, endpoint);
        try {
          const query = { roomId: params.roomId, limit: 1 };
          type RoomIdentity = { room: { roomId: string; createdAt: string } | null };
          const desktop = await this.request<RoomIdentity>(GROUPS_GET_METHOD, query);
          await hostOperation(channel.start());
          const owner = await hostOperation(
            channel.request<RoomIdentity>(GROUPS_GET_METHOD, query),
          );
          if (
            !desktop.room ||
            !owner.room ||
            desktop.room.roomId !== params.roomId ||
            owner.room.roomId !== params.roomId ||
            owner.room.createdAt !== desktop.room.createdAt
          )
            throw new RpcError(
              "host/unavailable",
              "Desktop and the client channel must refer to the same Group Chat.",
            );
          return await hostOperation(channel.request<T>(method, params));
        } finally {
          channel.close();
        }
      }
    }
    const client = await this.connect();
    // JSON literals only, never interpolate a path, model ID or user message as executable code.
    const expression = `(async () => { const route = window.__codexhostHostRoutingV1?.forHost('local'); if (!route) return {ok:false,error:'Local Host unavailable'}; try { return {ok:true,value:await route.manager.sendRequest(${JSON.stringify(method)},${JSON.stringify(params)})}; } catch(error) { return {ok:false,error:String(error?.message ?? error),code:error?.code}; } })()`;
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
      return reply.value as T;
    } catch (error) {
      if (!(error instanceof RpcError)) {
        this.client = undefined;
        client.close();
      }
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
    this.client?.close();
    this.client = undefined;
  }
}

async function hostOperation<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const message = error instanceof Error ? error.message : "Host request failed";
    if (code === HostClientChannel.disconnectedCode)
      throw new RpcError(code, message, { requestNotSent: true });
    throw new RpcError(
      code === -32094 ? "host/resync" : "host/rejected",
      message,
      code === undefined ? {} : { hostCode: code },
    );
  }
}

/** Prefer the stable owner channel; explicit CDP remains the legacy/test route.
 * Once selected, an event connection never silently falls back after a failure.
 */
export async function createChHostClient(
  options: { cdp?: string; directory?: string; launch?: HostServiceLaunch } = {},
): Promise<ChHostClient> {
  const directory =
    options.directory ??
    join(options.launch?.dataDirectory ?? join(homedir(), ".codexhost"), "client-hosts");
  const desktop = new DesktopChHostClient(options.cdp, directory);
  const legacy = options.cdp && !options.directory;
  let endpoint = legacy ? null : await discoverHostClientChannel(directory);
  if (!legacy && options.launch && (!endpoint || !(await isHostClientChannelOnline(endpoint)))) {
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
  if (!endpoint) return desktop;
  const launch = endpoint.owner === "service" ? options.launch : undefined;
  const channel = new HostClientChannel(
    directory,
    endpoint,
    launch ? () => ensureHostService(launch) : undefined,
  );
  try {
    await channel.start();
  } catch (error) {
    channel.close();
    throw error;
  }
  const request: ChHostClient["request"] = (method, params) =>
    hostOperation(channel.request(method, params));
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

/** Project links share the local Host and its catalog, but never the machine-wide feeds. */
import { SessionRuntimeError as RpcError } from "@codexhost/session-runtime";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { IncomingMessage } from "node:http";
import { WEB_GIT_METHODS, WORKSPACE_CONTENT_SEARCH_METHOD } from "@codexhost/shared-contracts";
import { requestOf } from "./store.ts";
import { insideProjectFolder } from "./ch-project-groups.ts";
import type { StreamSink } from "./transport.ts";
import type { Workspaces } from "./workspaces.ts";

const catalogMethods = new Set([
  "settings/describe",
  "credentials/describe",
  "llm/listProviders",
  "llm/listConfigurableProviders",
  "permissionPresets/catalog",
  "skills/list",
  "codexhost/display-settings/get",
  "codexhost/display-settings/capabilities",
  "codexhost/preferences/get",
  "codexhost/harness/inspect",
]);

const threadMethods = new Set([
  ...Object.values(WEB_GIT_METHODS),
  WORKSPACE_CONTENT_SEARCH_METHOD,
  "session/projections",
  "session/prompt",
  "session/cancel",
  "session/rename",
  "session/selectModel",
  "session/updateQueue",
  "session/findIn",
  "session/attachment",
  "session/toolOutput",
  "codexhost/threadCommands",
  "codexhost/executeThreadCommand",
  "codexhost/turnDiffs",
  "codexhost/threadMarkdown",
  "codexhost/editMessage",
  "codexhost/rewindMessage",
  "codexhost/resumeInterruptedTurn",
  "codexhost/reorderQueue",
  "codexhost/editQueueItem",
]);

function denied(): never {
  throw new RpcError(
    "project-share/forbidden",
    "This action is unavailable through a project link.",
  );
}

function record(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
}

export class ProjectAccess {
  constructor(
    private readonly workspaces: Workspaces,
    readonly workspaceId: string,
  ) {}

  // Resolve membership at delivery time. A thread can move while a browser is subscribed.
  private workspace() {
    if (this.workspaces.usesNativeProjects) return this.workspaces.get(this.workspaceId);
    return this.workspaces
      .list()
      .find((item) => !item.remote && item.workspaceId === this.workspaceId);
  }

  includes(id: unknown): id is string {
    return typeof id === "string" && this.workspace()?.sessionIds.includes(id) === true;
  }

  sessionIds(): Set<string> {
    return new Set(this.workspace()?.sessionIds);
  }

  /** Open the resolved target only if it belongs to a project root or the member's worktree. */
  async resolveFile(
    sessionId: string,
    cwd: string | undefined,
    path: string,
  ): Promise<string | undefined> {
    const workspace = this.workspace();
    if (!workspace?.sessionIds.includes(sessionId)) return;
    const target = await realpath(path).catch(() => undefined);
    if (!target) return;
    const roots = new Set([cwd, ...this.workspaces.projectRootPaths(workspace, sessionId)]);
    for (const root of roots) {
      if (!root || !isAbsolute(root)) continue;
      const folder = await realpath(root).catch(() => undefined);
      if (folder && insideProjectFolder(folder, target) && this.includes(sessionId)) return target;
    }
  }

  allowsHttp(request: IncomingMessage, path: string): boolean {
    if (path === "/api/auth/status") return true;
    // The ticket handler checks the session in the POST body before resolving any file.
    if (path === "/api/workspace-file/download-ticket") return request.method === "POST";
    if (path === "/api/file" && request.method !== "GET" && request.method !== "HEAD") return false;
    if (
      [
        "/api/file",
        "/api/session-attachment",
        "/api/session/uploadFileBinary",
        "/api/workspace-file/download",
        "/api/workspace-file/media",
        "/api/workspace-file/video",
      ].includes(path)
    )
      return this.includes(
        new URL(request.url ?? "/", "http://localhost").searchParams.get("sessionId"),
      );
    if (path.startsWith("/api/")) {
      // Group uploads bypass RPC and can write to shared or Peer storage.
      if (path.startsWith("/api/codexhost/groups/"))
        return request.method === "POST" && path === "/api/codexhost/groups/list";
      // Only the Web RPC gateway applies project membership. Other HTTP APIs
      // (raw Host, Peer, screen, extensions) do not use that gateway.
      return (
        request.method === "POST" &&
        /^\/api\/(?:session|workspace|codexhost|settings|llm|commands|skills|credentials|permissionPresets|fileUploads|fileReferences|workspaceFiles|officeToPdf|terminal|\$events)\//u.test(
          path,
        ) &&
        path !== "/api/codexhost/roles/avatar"
      );
    }
    if (path === "/extensions" || path === "/plugins/events") return false;
    // Guests have no group, role or Peer catalog. Only the bundled avatars are public to them.
    if (
      /^\/(?:group|role)-avatars\/(?!builtin\/)/u.test(path) ||
      path.startsWith("/harness-icons/peer/")
    )
      return false;
    // The shell and its bundles are both served from the built-in registry for project guests.
    return request.method === "GET" || request.method === "HEAD";
  }

  allowsBackend(method: string, args: Record<string, unknown>): boolean {
    if (method.startsWith("workspaceFiles/") || method.startsWith("officeToPdf/"))
      return this.includes(args.workspaceFileScopeId);
    if (method.startsWith("terminal/"))
      return this.includes(
        method === "terminal/list" || method === "terminal/retain" ? args.sessionId : args.agentId,
      );
    return false;
  }

  /** Stop idle followers on a move, and recheck queued DSH input before consumption. */
  backendStream(
    method: string,
    args: Record<string, unknown>,
    sink: StreamSink,
  ): StreamSink | undefined {
    const active = () => {
      if (sink.closed) return false;
      if (this.allowsBackend(method, args)) return true;
      sink.fail("project-share/forbidden", "Stream unavailable through a project link.");
      return false;
    };
    if (!active()) return;
    sink.onClose(this.workspaces.onMembershipChange(active));
    const input = sink.input;
    return {
      ...sink,
      get closed() {
        return sink.closed;
      },
      push(value) {
        if (active()) sink.push(value);
      },
      ...(input && {
        input: {
          window: input.window,
          items: (async function* () {
            for await (const item of input.items) {
              if (!active()) return;
              yield item;
            }
          })(),
        },
      }),
    };
  }

  async rpc(
    method: string,
    args: Record<string, unknown>,
    next: () => Promise<unknown>,
  ): Promise<unknown> {
    const request = record(requestOf(args));
    if (request.workspaceId !== undefined && request.workspaceId !== this.workspaceId) denied();
    if (method === "workspace/initializeDefault") return null;
    if (method === "codexhost/groups/list") return { rooms: [] };
    if (method === "codexhost/remote-peers/list") return { peers: [] };
    if (method === "codexhost/schedules/list") return { schedules: [] };
    if (method === "codexhost/roles/list") return { roles: [] };
    if (catalogMethods.has(method) || method === "$events/result") return next();
    if (method === "session/list" || method === "session/search") {
      for (const id of [request.sessionId, request.parentSessionId]) {
        if (id !== undefined && !this.includes(id)) denied();
      }
      const result = record(await next());
      const members = this.sessionIds();
      const items = Array.isArray(result.items)
        ? result.items.filter((item) => members.has(record(item).sessionId as string))
        : [];
      return {
        items,
        ...(method === "session/list"
          ? {
              archivedSessionIds: this.members(result.archivedSessionIds),
              nextCursor: result.nextCursor ?? null,
            }
          : { hasMore: result.hasMore === true }),
      };
    }
    if (method === "session/create") {
      const workspace = this.workspace();
      if (!workspace || (request.sessionId !== undefined && !this.includes(request.sessionId)))
        denied();
      // Untargeted New Session must never create an unassigned Thread.
      request.workspaceId = this.workspaceId;
      request.cwd = workspace.path;
      return next();
    }
    if (method === "session/modelCatalog" && request.sessionId === undefined) return next();
    if (
      method === "workspace/defaultHarness" &&
      request.workspaceId === this.workspaceId &&
      request.selection === undefined
    )
      return next();
    const id =
      method === "session/page"
        ? record(request.address).sessionId
        : [
              "commands/list",
              "commands/execute",
              "fileUploads/upload",
              "fileReferences/list",
            ].includes(method)
          ? args.agentId
          : method === "codexhost/skills/list"
            ? args.sessionId
            : threadMethods.has(method) || method === "session/modelCatalog"
              ? request.sessionId
              : undefined;
    if (!this.includes(id)) denied();
    return next();
  }

  private members(ids: unknown): string[] {
    const allowed = new Set(this.workspace()?.sessionIds);
    return Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === "string" && allowed.has(id))
      : [];
  }

  private workspaceFrame(frame: Record<string, unknown>): unknown {
    const workspace = this.workspace();
    switch (frame.type) {
      case "baseline": {
        const value = record(frame.value);
        return {
          type: "baseline",
          value: {
            items: workspace ? [workspace] : [],
            pinnedSessionIds: this.members(value.pinnedSessionIds),
            archivedSessionIds: this.members(value.archivedSessionIds),
            pinnedWorkspaceIds: [],
            threadSections: [],
            canStartProjectless: false,
            projectAccess: "guest",
          },
        };
      }
      case "upsert":
        return record(frame.workspace).workspaceId === this.workspaceId && workspace
          ? { type: "upsert", workspace }
          : undefined;
      case "remove":
        return frame.workspaceId === this.workspaceId ? frame : undefined;
      case "archived":
        return { type: "archived", archivedSessionIds: this.members(frame.archivedSessionIds) };
      case "pinned":
        return { type: "pinned", pinnedSessionIds: this.members(frame.pinnedSessionIds) };
      default:
        return undefined;
    }
  }

  private event(frame: Record<string, unknown>, seen: Set<string>): unknown {
    // EventHub scopes requests and their cancellations to the same subscribers.
    if (frame.type === "ready")
      return { type: "ready", clientId: frame.clientId, host: { home: "" } };
    if (frame.type === "cancel" || frame.type === "waterfall") return frame;
    if (frame.type !== "emit" || !Array.isArray(frame.args)) return;
    const [first, second] = frame.args;
    const visible = (id: unknown) => {
      if (!this.includes(id)) return;
      seen.add(id);
      return frame;
    };
    switch (frame.event) {
      case "api-session/added":
        return visible(record(first).sessionId);
      case "api-session/removed":
        // The workspace can forget membership before publishing the removal.
        // Only this notification may use the subscription's previous membership.
        return typeof first === "string" && (seen.delete(first) || this.includes(first))
          ? frame
          : undefined;
      case "api-session/status":
      case "commands/change":
        return visible(first);
      case "codexhost/session-bound":
        return visible(second);
      default:
        return undefined;
    }
  }

  private control(frame: Record<string, unknown>): unknown {
    if (frame.type !== "baseline") return this.includes(frame.sessionId) ? frame : undefined;
    const members = this.sessionIds();
    const projections = Object.fromEntries(
      Object.entries(record(record(frame.value).projections)).filter(([id]) => members.has(id)),
    );
    return { type: "baseline", value: { projections } };
  }

  stream(endpoint: string, args: Record<string, unknown>, sink: StreamSink): StreamSink {
    const id = record(record(requestOf(args)).address).sessionId;
    if (
      endpoint === "session/follow"
        ? !this.includes(id)
        : !["$events", "workspace/follow", "session/control"].includes(endpoint)
    )
      denied();
    const seen = endpoint === "$events" ? this.sessionIds() : undefined;
    return {
      ...sink,
      acceptsWaterfall: (agentId) => this.includes(agentId),
      get closed() {
        return sink.closed;
      },
      push: (value) => {
        const frame = record(value);
        if (endpoint === "session/follow" && !this.includes(id)) return sink.end();
        const visible = seen
          ? this.event(frame, seen)
          : endpoint === "workspace/follow"
            ? this.workspaceFrame(frame)
            : endpoint === "session/control"
              ? this.control(frame)
              : value;
        if (visible !== undefined) sink.push(visible);
      },
    };
  }
}

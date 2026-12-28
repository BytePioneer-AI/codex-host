/** Real CH wire-shape fixture, not an independent Harness implementation. */
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { WebSocketServer } from "ws";
import type { ChHostClient, ChPinChange, ChProjectSnapshot } from "../../src/ch-host-client.ts";
import type { ChThread } from "../../src/ch-thread-view.ts";
import {
  THREAD_ARCHIVE_CONFIRM_METHOD,
  decodeHarnessPluginRoute,
} from "@codexhost/shared-contracts";

export class FakeChHost implements ChHostClient {
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly threads = new Map<string, ChThread>();
  readonly archivedIds = new Set<string>();
  readonly modes = new Map<string, string>();
  readonly projectSnapshot: ChProjectSnapshot = { projects: [], assignments: {}, projectless: [] };
  async projects(): Promise<ChProjectSnapshot> {
    return structuredClone(this.projectSnapshot);
  }
  pinnedIds: string[] = [];
  pinError: string | undefined;
  readonly pinWrites: ChPinChange[] = [];
  readonly pinServiceCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  async pins(change?: ChPinChange): Promise<string[]> {
    if (this.closed || this.pinError) throw new Error(this.pinError ?? "Host offline");
    if (change && this.pinnedIds.includes(change.threadId) !== change.pinned) {
      this.pinWrites.push(change);
      this.pinnedIds = this.pinnedIds.filter((id) => id !== change.threadId);
      if (change.pinned) this.pinnedIds.push(change.threadId);
    }
    return this.pinnedIds.filter(
      (id) =>
        this.threads.has(id) &&
        !this.archivedIds.has(id) &&
        (this.threadOwnership(id).owner === "codex" ||
          this.threads.get(id)?.modelProvider === "codexhost"),
    );
  }
  closed = false;
  historyError: string | undefined;
  forkError: string | undefined;
  readonly inspection = {
    status: "ready",
    catalog: {
      models: [{ ref: { id: "native" }, label: "Native Model" }],
      defaultModel: { id: "native" },
      thinkingOptions: [],
    },
    permissionModes: {
      modes: [
        { id: "ask", label: "Ask" },
        { id: "auto", label: "Native Auto" },
      ],
      defaultModeId: "ask",
    },
    capabilities: {
      configuration: { selectModel: true, selectThinkingOption: false, selectPermissionMode: true },
      history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    },
  };
  add(id: string, cwd: string, title = id, selectedProject = true): ChThread {
    if (selectedProject) {
      this.projectSnapshot.projects.push({
        id: "project-" + id,
        name: basename(cwd),
        rootPaths: [cwd],
      });
      this.projectSnapshot.assignments[id] = "project-" + id;
    } else this.projectSnapshot.projectless.push(id);
    const row: ChThread = {
      id,
      cwd,
      modelProvider: "codexhost",
      historyMode: "legacy",
      name: title,
      createdAt: 1000,
      updatedAt: 2000,
      status: { type: "idle" },
      turns: [
        {
          id: "history-" + id,
          status: "completed",
          items: [
            {
              id: "u-" + id,
              type: "userMessage",
              content: [{ type: "text", text: "earlier question" }],
            },
            { id: "a-" + id, type: "agentMessage", text: "existing CH answer" },
          ],
        },
      ],
    };
    this.threads.set(id, row);
    return row;
  }
  threadOwnership(threadId: string): { threadId: string; owner: string; harnessId?: string } {
    return { threadId, owner: "external", harnessId: "fake" };
  }
  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closed) throw new Error("Host offline");
    // CDP fixtures receive values from a VM realm; retain wire facts with local prototypes.
    this.requests.push({ method, params: structuredClone(params) });
    let value: unknown;
    const row = this.threads.get(String(params.threadId));
    switch (method) {
      case "codexhost/thread/tree/read":
        value = { parents: {} };
        break;
      case "codexhost/workspace/read":
        value = { ...structuredClone(this.projectSnapshot), pinned: [...this.pinnedIds] };
        break;
      case "codexhost/thread/pins/list":
        value = { threadIds: await this.pins() };
        break;
      case "codexhost/thread/pins/set":
        await this.pins({ threadId: String(params.threadId), pinned: params.pinned === true });
        value = { threadIds: await this.pins() };
        break;
      case "codexhost/harness/display-settings/capabilities":
        value = { events: false };
        break;
      case "codexhost/harness/display-settings/get":
      case "codexhost/harness/display-settings/set":
        throw Object.assign(new Error("Legacy fixture does not support display RPCs"), {
          code: -32601,
        });
      case "codexhost/thread/catalog/read": {
        const threads = [...this.threads.values()].filter(
          (thread) => params.includeArchived === true || !this.archivedIds.has(thread.id),
        );
        value = {
          threads: threads.map((thread) => ({ ...structuredClone(thread), turns: [] })),
          ownership: threads.map((thread) => this.threadOwnership(thread.id)),
          officialCursor: {
            live: null,
            ...(params.includeArchived === true ? { archived: null } : {}),
          },
          archivedThreadIds: [...this.archivedIds].filter((id) => {
            const owner = this.threadOwnership(id);
            return params.includeArchived === true
              ? owner.owner === "codex" ||
                  (owner.owner === "external" &&
                    this.threads.get(id)?.modelProvider === "codexhost")
              : owner.owner === "external" && this.threads.get(id)?.modelProvider === "codexhost";
          }),
        };
        break;
      }
      case "thread/list":
        value = {
          data: [...this.threads.values()].filter(
            (thread) => this.archivedIds.has(thread.id) === Boolean(params.archived),
          ),
          nextCursor: null,
        };
        break;
      case THREAD_ARCHIVE_CONFIRM_METHOD:
        value = {
          confirmed:
            this.threadOwnership(String(params.threadId)).owner === "codex" &&
            this.archivedIds.has(String(params.threadId)),
        };
        break;
      case "thread/archive":
      case "thread/unarchive":
        if (!row) throw new Error("Missing CH Thread");
        if (method === "thread/archive") this.archivedIds.add(row.id);
        else this.archivedIds.delete(row.id);
        value = method === "thread/archive" ? {} : { thread: structuredClone(row) };
        break;
      case "codexhost/harness/plugins/list":
        value = {
          plugins: [
            {
              id: "fake",
              name: "CH Harness",
              version: "1.0.0",
              icon:
                "data:image/svg+xml;base64," +
                Buffer.from(
                  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#00aa88"/></svg>',
                ).toString("base64"),
            },
          ],
        };
        break;
      case "codexhost/harness/inspect":
        value =
          params.harnessId === "codex"
            ? {
                status: "notInstalled",
                error: {
                  code: "unavailable",
                  message: "No official Codex in this fixture",
                  retryable: false,
                },
              }
            : this.inspection;
        break;
      case "codexhost/thread/ownership/list":
        value = {
          threads: (params.threadIds as string[]).map((id) => this.threadOwnership(id)),
        };
        break;
      case "codexhost/thread/inspect":
        if (!row) throw new Error("Missing CH Thread");
        value = {
          owner: "external",
          harnessId: "fake",
          transportModelId: "codexhost/plugin",
          effectiveModel: { id: "native" },
          effectivePermissionModeId: this.modes.get(row.id) ?? "ask",
          locked: true,
          history: this.inspection.capabilities.history,
        };
        break;
      case "thread/read":
        if (!row) throw new Error("Missing CH Thread");
        if (params.includeTurns === true)
          throw new Error("Paginated External Threads require thread/turns/list");
        value = { thread: { ...structuredClone(row), turns: [] } };
        break;
      case "thread/turns/list": {
        if (this.historyError) throw new Error(this.historyError);
        if (!row) throw new Error("Missing CH Thread");
        if (params.itemsView !== "full" && params.itemsView !== "notLoaded")
          throw new Error("Unexpected history items view");
        const ordered = params.sortDirection === "asc" ? row.turns : [...row.turns].reverse();
        const anchor = params.cursor ? String(params.cursor) : undefined;
        const index = anchor ? ordered.findIndex((turn) => turn.id === anchor) + 1 : 0;
        const page = ordered.slice(index, index + Number(params.limit ?? 25));
        value = {
          data:
            params.itemsView === "notLoaded"
              ? page.map(({ id, status }) => ({ id, status, items: [], itemsView: "notLoaded" }))
              : structuredClone(page),
          nextCursor: index + page.length < ordered.length ? page.at(-1)?.id : null,
          backwardsCursor: page[0]?.id ?? null,
        };
        break;
      }
      case "thread/start": {
        const route = decodeHarnessPluginRoute(params.model);
        if (route?.harnessId !== "fake") throw new Error("Wrong Harness route");
        const id = "canonical-" + (this.threads.size + 1);
        const projectless = params.projectlessWorkspace !== undefined;
        if (!projectless && (typeof params.cwd !== "string" || !params.cwd))
          throw new Error("thread/start requires cwd or a projectless choice");
        const created = this.add(
          id,
          projectless ? join(tmpdir(), "codexhost-projectless-fixture", id) : String(params.cwd),
          "Web-created CH Thread",
          false,
        );
        if (projectless) created.workspaceKind = "projectless";
        else
          this.projectSnapshot.projectless.splice(this.projectSnapshot.projectless.indexOf(id), 1);
        created.historyMode = params.historyMode === "paginated" ? "paginated" : "legacy";
        created.turns = [];
        value = { thread: structuredClone(created) };
        break;
      }
      case "codexhost/thread/fork": {
        if (this.forkError) throw new Error(this.forkError);
        if (!row || !this.inspection.capabilities.history.fork)
          throw new Error("Native fork unavailable");
        const index = row.turns.findIndex((turn) => turn.id === params.lastTurnId);
        if (index < 0) throw new Error("Native fork checkpoint unavailable");
        const id = "fork-" + this.threads.size;
        const child = this.add(id, row.cwd ?? "", row.name ?? row.id, false);
        child.turns = structuredClone(row.turns.slice(0, index + 1));
        const project = this.projectSnapshot.assignments[row.id];
        if (project) this.projectSnapshot.assignments[id] = project;
        value = { threadId: id };
        break;
      }
      case "thread/queue/list":
        value = { data: [], nextCursor: null };
        break;
      case "thread/revert":
        if (
          !row ||
          row.historyMode !== "paginated" ||
          !this.inspection.capabilities.history.rollbackLastTurn ||
          row.status.type === "active" ||
          row.turns.at(-1)?.id !== params.beforeTurnId
        )
          throw new Error("External Revert boundary is unavailable");
        row.turns.pop();
        row.updatedAt++;
        value = { thread: { ...structuredClone(row), turns: [] } };
        break;
      case "codexhost/thread/rewind": {
        if (!row || row.historyMode !== "paginated" || row.status.type === "active")
          throw new Error("External Rewind boundary is unavailable");
        const targetIndex = row.turns.findIndex((turn) => turn.id === params.beforeTurnId);
        if (targetIndex < 0) throw new Error("External Rewind boundary is unavailable");
        const turnsToDrop = row.turns.length - targetIndex;
        const allowed =
          turnsToDrop === 1
            ? this.inspection.capabilities.history.rollbackLastTurn ||
              this.inspection.capabilities.history.fork
            : this.inspection.capabilities.history.fork;
        if (!allowed) throw new Error("External Harness does not support rewinding history");
        row.turns.splice(targetIndex);
        row.updatedAt++;
        value = { thread: { ...structuredClone(row), turns: [] } };
        break;
      }
      case "turn/start": {
        if (!row) throw new Error("Missing CH Thread");
        const id = "turn-" + (row.turns.length + 1);
        const input = params.input as Array<{ text: string }>;
        row.turns.push({
          id,
          status: "completed",
          items: [
            {
              id: id + "-user",
              type: "userMessage",
              content: input,
              ...(typeof params.clientUserMessageId === "string"
                ? { clientId: params.clientUserMessageId }
                : {}),
            },
            {
              id: id + "-agent",
              type: "agentMessage",
              text: "CH response: " + input.map((p) => p.text).join(""),
            },
          ],
        });
        value = { turn: { id, status: "completed" } };
        break;
      }
      case "codexhost/thread/permission-mode/select":
        this.modes.set(String(params.threadId), String(params.permissionModeId));
        value = { effectivePermissionModeId: params.permissionModeId };
        break;
      case "codexhost/thread/model/select":
        value = { effectiveModel: params.model };
        break;
      case "thread/name/set":
        if (row) row.name = String(params.name);
        value = {};
        break;
      case "thread/delete":
        if (!row) throw new Error("Missing CH Thread");
        this.threads.delete(row.id);
        this.archivedIds.delete(row.id);
        this.pinnedIds = this.pinnedIds.filter((id) => id !== row.id);
        value = {};
        break;
      case "turn/interrupt":
        value = {};
        break;
      case "turn/steer": {
        const turn = row?.turns.at(-1);
        if (row?.status.type !== "active" || !turn || turn.id !== params.expectedTurnId)
          throw new Error("The selected Turn has ended or changed.");
        value = { turnId: turn.id };
        break;
      }
      default:
        throw new Error("Unhandled CH fixture method: " + method);
    }
    return value as T;
  }
  close() {
    this.closed = true;
  }
}

/** Browser acceptance reaches the production Desktop transport through an isolated fake CDP peer. */
export async function startFakeChDebugger(
  host: FakeChHost,
  options: { rpc?: boolean; pinServiceAvailable?: boolean; projectOrder?: string[] } = {},
) {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify([
        {
          id: "fixture",
          type: "page",
          title: "Fixture",
          url: "app://codex/index.html",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/debug`,
        },
      ]),
    );
  });
  const sockets = new WebSocketServer({ server });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No debugger address");
  const port = address.port;
  sockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params: { expression: string };
      };
      if (frame.method !== "Runtime.evaluate") {
        socket.send(JSON.stringify({ id: frame.id, result: {} }));
        return;
      }
      const pinService =
        options.pinServiceAvailable === false
          ? null
          : {
              list: async (params: Record<string, unknown>) => {
                host.pinServiceCalls.push({ method: "list", params });
                return { threadIds: await host.pins() };
              },
              set: async (params: Record<string, unknown>) => {
                host.pinServiceCalls.push({ method: "set", params });
                await host.pins({
                  threadId: String(params.threadId),
                  pinned: params.pinned === true,
                });
                return { success: true };
              },
            };
      const window = {
        __codexhostRendererBindingProbeV1: options.rpc
          ? { pinnedThreads: async () => pinService }
          : {},
        __codexhostHostRoutingV1: {
          knownHostIds: () => ["local"],
          forHost: () => ({
            manager: {
              ...(options.rpc
                ? { kind: "main-process-rpc" }
                : { runtime: { pinnedThreads: async () => pinService } }),
              threadWorkspaceStorage: {
                storage: {
                  readGlobalState: async (key: string) => {
                    if (key === "local-projects")
                      return Object.fromEntries(
                        host.projectSnapshot.projects.map((project) => [project.id, project]),
                      );
                    if (key === "project-order")
                      return (
                        options.projectOrder ??
                        host.projectSnapshot.projects.map((project) => project.id)
                      );
                    if (key === "projectless-thread-ids") return host.projectSnapshot.projectless;
                    if (key === "thread-project-assignments")
                      return Object.fromEntries(
                        Object.entries(host.projectSnapshot.assignments).map(([id, projectId]) => [
                          id,
                          { projectKind: "local", projectId },
                        ]),
                      );
                    throw new Error("Unknown native project key");
                  },
                },
              },
              sendRequest: (method: string, params: Record<string, unknown>) =>
                host.request(method, params),
            },
          }),
        },
      };
      void Promise.resolve(runInNewContext(frame.params.expression, { window })).then(
        (value) =>
          socket.send(
            JSON.stringify({ id: frame.id, result: { result: { type: "object", value } } }),
          ),
        (error) =>
          socket.send(
            JSON.stringify({ id: frame.id, result: { exceptionDetails: { text: String(error) } } }),
          ),
      );
    }),
  );
  return {
    endpoint: `http://127.0.0.1:${port}`,
    dropConnections: () => {
      for (const socket of sockets.clients) socket.terminate();
    },
    close: async () => {
      for (const socket of sockets.clients) socket.close();
      await new Promise<void>((resolve) => sockets.close(() => server.close(() => resolve())));
    },
  };
}

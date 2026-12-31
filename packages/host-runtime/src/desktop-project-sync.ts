import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import { z } from "zod";
import { type JsonObject, type JsonRpcRequest } from "@codexhost/protocol-core";
import {
  DESKTOP_PROJECT_SYNC_CHANGED_METHOD,
  DESKTOP_PROJECT_SYNC_METHOD,
  desktopProjectSyncParamsSchema,
  desktopProjectSyncSnapshotSchema,
  jsonValueSchema,
  type ClientWorkspaceSnapshot,
  type DesktopProjectSyncEntry,
  type DesktopProjectSyncParams,
  type DesktopProjectSyncSnapshot,
} from "@codexhost/shared-contracts";

export { DESKTOP_PROJECT_SYNC_CHANGED_METHOD, DESKTOP_PROJECT_SYNC_METHOD };

type NativeProjects = ClientWorkspaceSnapshot["projects"];

const uuidV4Schema = z.uuid({ version: "v4" });

const persistedStateSchema = z.object({
  keys: z.record(z.string().min(1), uuidV4Schema).default({}),
  renames: z.record(z.string().min(1), z.string().min(1)).default({}),
  removals: z.array(z.string().min(1)).default([]),
});
type PersistedState = z.infer<typeof persistedStateSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRootKey(raw: string): string {
  if (process.platform === "win32") {
    return path.win32
      .normalize(raw)
      .replace(/^\\\\\?\\UNC\\/iu, "\\\\")
      .replace(/^\\\\\?\\(?=[a-z]:\\)/iu, "")
      .replace(/\\+$/u, "")
      .toLowerCase();
  }
  return path.posix.normalize(raw).replace(/\/+$/u, "") || "/";
}

function isLocalAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return false;
  if (!path.isAbsolute(value)) return false;
  if (process.platform === "win32") return /^[a-z]:\\/iu.test(normalizeRootKey(value));
  return true;
}

function isEmptyJsonObjectString(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && Object.keys(parsed).length === 0;
  } catch {
    return false;
  }
}

interface StateDbProjectInfo {
  readonly keys: ReadonlyMap<string, { readonly localId: string; readonly rootPath: string }>;
  readonly excluded: ReadonlySet<string>;
}

/**
 * Reads original UUIDv4 creation keys from the official Codex app-server database (`state_5.sqlite`)
 * so pre-existing ordinary local projects can be registered in Codex Desktop without duplicating
 * their native project ID. Never reads or writes Codex Desktop's private SQLite database.
 */
function readOfficialStateDbProjectInfo(codexHome: string): StateDbProjectInfo {
  const empty: StateDbProjectInfo = { keys: new Map(), excluded: new Set() };
  try {
    const hasNewerStateDb = readdirSync(codexHome).some((name) => {
      const match = /^state_(\d+)\.sqlite$/u.exec(name);
      return match !== null && Number(match[1]) > 5;
    });
    if (hasNewerStateDb) return empty;
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof NodeSqlite | undefined;
    if (!sqlite) return empty;
    const db = new sqlite.DatabaseSync(path.join(codexHome, "state_5.sqlite"), {
      readOnly: true,
    });
    try {
      db.exec("PRAGMA busy_timeout = 50");
      const excluded = new Set<string>();
      for (const row of db.prepare("SELECT id, metadata FROM projects").all()) {
        if (typeof row.id === "string" && !isEmptyJsonObjectString(row.metadata)) {
          excluded.add(row.id);
        }
      }
      const rowsByProject = new Map<
        string,
        Array<{ creationKey: unknown; rootPath: unknown; isOriginal: unknown }>
      >();
      const rows = db
        .prepare(
          `SELECT p.id AS projectId, k.key AS creationKey, r.path AS rootPath,
                  (p.created_at_ms = k.created_at_ms) AS isOriginal
           FROM projects p
           JOIN project_idempotency_keys k ON p.id = k.project_id
           JOIN project_roots r ON r.project_id = p.id`,
        )
        .all();
      for (const row of rows) {
        if (typeof row.projectId !== "string") continue;
        const list = rowsByProject.get(row.projectId) ?? [];
        list.push({
          creationKey: row.creationKey,
          rootPath: row.rootPath,
          isOriginal: row.isOriginal,
        });
        rowsByProject.set(row.projectId, list);
      }
      const keys = new Map<string, { localId: string; rootPath: string }>();
      for (const [projectId, list] of rowsByProject) {
        if (excluded.has(projectId) || list.length !== 1) continue;
        const only = list[0];
        if (!only || only.isOriginal !== 1 || !isLocalAbsolutePath(only.rootPath)) continue;
        const parsedKey = uuidV4Schema.safeParse(only.creationKey);
        if (parsedKey.success) {
          keys.set(projectId, { localId: parsedKey.data, rootPath: only.rootPath });
        }
      }
      return { keys, excluded };
    } finally {
      db.close();
    }
  } catch {
    return empty;
  }
}

/**
 * Tracks Host/Web-originated ordinary local project mutations and serves reconciliation snapshots
 * to the local Codex Desktop renderer over a Desktop-only JSON-RPC channel.
 */
export class DesktopProjectSync {
  readonly #file: string;
  readonly #codexHome: string;
  readonly #onProjectsChanged?: (() => void) | undefined;
  readonly #declined = new Set<string>();
  readonly #listeners = new Set<() => void>();
  #state: PersistedState = { keys: {}, renames: {}, removals: [] };
  #tail: Promise<unknown> = Promise.resolve();

  constructor(environment: NodeJS.ProcessEnv, directory: string, onProjectsChanged?: () => void) {
    this.#codexHome = path.resolve(environment.CODEX_HOME ?? path.join(homedir(), ".codex"));
    this.#file = path.join(directory, "desktop-project-sync-v1.json");
    this.#onProjectsChanged = onProjectsChanged;
    try {
      const saved: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
      const parsed = persistedStateSchema.safeParse(saved);
      if (parsed.success) this.#state = parsed.data;
    } catch {
      // Missing or unreadable state starts clean without affecting Host startup.
    }
  }

  subscribeChanged(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notifyDesktops(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // One disconnected Desktop window must not block notifying others.
      }
    }
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run);
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #persist(next: PersistedState): void {
    this.#state = next;
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      renameSync(temporary, this.#file);
    } catch {
      // Keep in-memory state active even if disk persistence is temporarily unavailable.
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /** Records a confirmed native project mutation from Web/Host without blocking the caller. */
  onProjectCommitted(
    method: string,
    params: Record<string, unknown>,
    result: unknown,
  ): Promise<void> {
    return this.#serial(async () => {
      const project = isRecord(result) && isRecord(result.project) ? result.project : undefined;
      if (method === "project/create") {
        const nativeId = typeof project?.id === "string" ? project.id : undefined;
        const name = typeof project?.name === "string" ? project.name.trim() : "";
        const roots = Array.isArray(project?.roots) ? project.roots : undefined;
        const firstRoot = roots?.length === 1 && isRecord(roots[0]) ? roots[0].path : undefined;
        const key = uuidV4Schema.safeParse(params.idempotencyKey).data;
        if (!nativeId || !name || !key || !isLocalAbsolutePath(firstRoot)) return;
        const keys = { ...this.#state.keys, [nativeId]: key };
        const renames = { ...this.#state.renames };
        delete renames[nativeId];
        const removals = this.#state.removals.filter((id) => id !== nativeId);
        this.#declined.delete(nativeId);
        this.#persist({ keys, renames, removals });
        this.#notifyDesktops();
        return;
      }
      if (method === "project/update") {
        const nativeId = typeof params.projectId === "string" ? params.projectId : undefined;
        if (!nativeId) return;
        const updatedRoots = Array.isArray(project?.roots)
          ? project.roots
          : Array.isArray(params.roots)
            ? params.roots
            : undefined;
        if (updatedRoots && updatedRoots.length !== 1) {
          if (
            Object.hasOwn(this.#state.keys, nativeId) ||
            Object.hasOwn(this.#state.renames, nativeId)
          ) {
            const keys = { ...this.#state.keys };
            const renames = { ...this.#state.renames };
            delete keys[nativeId];
            delete renames[nativeId];
            this.#persist({ keys, renames, removals: this.#state.removals });
          }
          return;
        }
        const trimmedName = typeof params.name === "string" ? params.name.trim() : "";
        if (!trimmedName) return;
        const renames = { ...this.#state.renames, [nativeId]: trimmedName };
        const removals = this.#state.removals.filter((id) => id !== nativeId);
        this.#persist({ keys: this.#state.keys, renames, removals });
        this.#notifyDesktops();
        return;
      }
      if (method === "project/delete") {
        const nativeId = typeof params.projectId === "string" ? params.projectId : undefined;
        if (!nativeId) return;
        const keys = { ...this.#state.keys };
        const renames = { ...this.#state.renames };
        delete keys[nativeId];
        delete renames[nativeId];
        this.#declined.delete(nativeId);
        const removals = this.#state.removals.includes(nativeId)
          ? this.#state.removals
          : [...this.#state.removals, nativeId];
        this.#persist({ keys, renames, removals });
        this.#notifyDesktops();
      }
    });
  }

  /** Applies Desktop confirmations and returns the current desired local project snapshot. */
  sync(
    params: DesktopProjectSyncParams,
    listNativeProjects: () => Promise<NativeProjects | undefined>,
  ): Promise<DesktopProjectSyncSnapshot> {
    return this.#serial(async () => {
      let stateChanged = false;
      let ackMutated = false;
      const keys = { ...this.#state.keys };
      const renames = { ...this.#state.renames };
      let removals = [...this.#state.removals];

      if (params.ack) {
        for (const item of params.ack.renames ?? []) {
          if (renames[item.nativeId] === item.name) {
            delete renames[item.nativeId];
            stateChanged = true;
            ackMutated = true;
          }
        }
        for (const item of params.ack.removals ?? []) {
          const next = removals.filter((id) => id !== item.nativeId);
          if (next.length !== removals.length) {
            removals = next;
            stateChanged = true;
            ackMutated = true;
          }
        }
        for (const nativeId of params.ack.declinedNativeIds ?? []) {
          this.#declined.add(nativeId);
        }
      }

      const catalog = await listNativeProjects();
      if (!catalog) {
        if (stateChanged) this.#persist({ keys, renames, removals });
        if (ackMutated) this.#onProjectsChanged?.();
        return desktopProjectSyncSnapshotSchema.parse({
          codexHome: this.#codexHome,
          projects: [],
          renames: [],
          removals: [],
        });
      }

      const nativeById = new Map(catalog.map((project) => [project.id, project]));
      const rootCounts = new Map<string, number>();
      for (const project of catalog) {
        for (const rootPath of project.rootPaths) {
          if (!isLocalAbsolutePath(rootPath)) continue;
          const key = normalizeRootKey(rootPath);
          rootCounts.set(key, (rootCounts.get(key) ?? 0) + 1);
        }
      }

      for (const nativeId of Object.keys(keys)) {
        if (!nativeById.has(nativeId)) {
          delete keys[nativeId];
          stateChanged = true;
        }
      }
      for (const [nativeId, targetName] of Object.entries(renames)) {
        const current = nativeById.get(nativeId);
        if (!current || current.rootPaths.length !== 1 || current.name.trim() !== targetName) {
          delete renames[nativeId];
          stateChanged = true;
        }
      }
      const nextRemovals = removals.filter((nativeId) => !nativeById.has(nativeId));
      if (nextRemovals.length !== removals.length) {
        removals = nextRemovals;
        stateChanged = true;
      }

      const stateDbInfo = readOfficialStateDbProjectInfo(this.#codexHome);
      const removalSet = new Set(removals);
      const projects: DesktopProjectSyncEntry[] = [];
      for (const project of catalog) {
        if (stateDbInfo.excluded.has(project.id)) continue;
        if (this.#declined.has(project.id) || removalSet.has(project.id)) continue;
        const name = project.name.trim();
        if (!name || project.rootPaths.length !== 1) continue;
        const rootPath = project.rootPaths[0];
        if (!isLocalAbsolutePath(rootPath)) continue;
        if (rootCounts.get(normalizeRootKey(rootPath)) !== 1) continue;
        let localId = keys[project.id];
        if (!localId) {
          const fromDb = stateDbInfo.keys.get(project.id);
          if (fromDb && normalizeRootKey(fromDb.rootPath) === normalizeRootKey(rootPath)) {
            localId = fromDb.localId;
          }
        }
        if (!localId) continue;
        projects.push({ nativeId: project.id, localId, name, rootPath });
      }

      if (stateChanged) this.#persist({ keys, renames, removals });
      if (ackMutated) this.#onProjectsChanged?.();

      return desktopProjectSyncSnapshotSchema.parse({
        codexHome: this.#codexHome,
        projects,
        renames: Object.entries(renames).map(([nativeId, name]) => ({ nativeId, name })),
        removals: removals.map((nativeId) => ({ nativeId })),
      });
    });
  }
}

export function subscribeDesktopProjectSyncChanges(
  options: {
    readonly externalOnly?: boolean;
    readonly projectSync?: DesktopProjectSync | undefined;
  },
  write: (message: { method: string; params: Record<string, never> }) => Promise<unknown>,
): (() => void) | undefined {
  if (options.externalOnly || !options.projectSync) return undefined;
  return options.projectSync.subscribeChanged(() => {
    void write({ method: DESKTOP_PROJECT_SYNC_CHANGED_METHOD, params: {} }).catch(() => undefined);
  });
}

export async function handleDesktopProjectSyncRequest(
  request: JsonRpcRequest,
  origin: string,
  options: {
    readonly externalOnly?: boolean;
    readonly projectSync?: DesktopProjectSync | undefined;
  },
  listNativeProjects: () => Promise<NativeProjects | undefined>,
): Promise<JsonObject> {
  const sync = options.projectSync;
  if (origin !== "desktop" || options.externalOnly || !sync) {
    return {
      id: request.id,
      error: { code: -32601, message: "Local Desktop project sync unavailable" },
    };
  }
  const parsed = desktopProjectSyncParamsSchema.safeParse(request.params ?? {});
  if (!parsed.success) {
    return {
      id: request.id,
      error: { code: -32602, message: "Invalid desktop project sync parameters" },
    };
  }
  try {
    const result = await sync.sync(parsed.data, listNativeProjects);
    return { id: request.id, result: jsonValueSchema.parse(result) };
  } catch {
    return { id: request.id, error: { code: -32090, message: "Desktop project sync unavailable" } };
  }
}

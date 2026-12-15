import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  desktopProjectChangeSchema,
  desktopProjectReceiptSchema,
  presentProjectSchema,
  type ClientWorkspaceSnapshot,
  type DesktopProjectChange,
} from "@codexhost/shared-contracts";
import { readDesktopWorkspaceState } from "./native-workspace-snapshot.js";

type Desktop = Awaited<ReturnType<typeof readDesktopWorkspaceState>>;
type Projects = ClientWorkspaceSnapshot["projects"];
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const localProject = z.object({ id: z.string(), name: z.string(), rootPaths: z.array(z.string()) });
const uuid = z.uuidv4();

function ownerValue(state: Desktop["state"], key: string) {
  const owner = state["electron-renderer-content-owner"];
  return record(state[`electron-owner-value:${key}:${owner}`] ?? state[key]);
}

function identity({ state, scope }: Desktop) {
  const owner = state["electron-renderer-content-owner"];
  const migration = ownerValue(state, "app-server-projects-migration-by-host")[scope];
  if (typeof owner !== "string" || !owner || record(migration).projectsMigrated !== true) return;
  return { owner, home: scope.slice("local:".length) };
}

function localIds({ local, aliases }: Desktop, nativeId: string) {
  return [
    ...new Set([
      ...Object.keys(local).filter((id) => id === nativeId),
      ...Object.entries(aliases ?? {}).flatMap(([id, native]) => (native === nativeId ? [id] : [])),
    ]),
  ];
}

function deleting({ state, scope }: Desktop, id: string, native: string) {
  const pending = record(ownerValue(state, "app-server-pending-project-deletions-by-host")[scope]);
  return (
    Object.hasOwn(pending, id) ||
    Object.values(pending).some((value) => record(value).projectId === native)
  );
}

/** Older Web versions discarded their UUID. Only an explicit re-add or pin may recover it.
 * A path, a migration guess or the server ID itself is NOT a safe idempotency key. */
function originalKey(home: string, project: Projects[number]) {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite || project.rootPaths.length !== 1) return;
  const db = new sqlite.DatabaseSync(path.join(home, "state_5.sqlite"), { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT k.key, r.path, p.created_at_ms = k.created_at_ms AS original
      FROM projects p JOIN project_idempotency_keys k ON p.id=k.project_id
      JOIN project_roots r ON r.project_id=p.id WHERE p.id=? LIMIT 2`,
      )
      .all(project.id);
    const row = rows[0];
    if (rows.length === 1 && row?.original === 1 && row.path === project.rootPaths[0])
      return uuid.safeParse(row.key).data;
  } finally {
    db.close();
  }
}

/** One owner per shared Host. Mutations are journaled in Host storage, never Desktop's files. */
export class DesktopProjectSync {
  readonly #file: string;
  #changes: DesktopProjectChange[] = [];
  #lease: { task: DesktopProjectChange; until: number } | undefined;
  readonly #deferred = new Map<string, number>();
  #fingerprint: string | undefined;
  #tail = Promise.resolve();

  constructor(
    private readonly environment: NodeJS.ProcessEnv,
    directory: string,
    private readonly changed: () => void,
  ) {
    this.#file = path.join(directory, "desktop-project-sync-v1.json");
    try {
      this.#changes = z
        .array(desktopProjectChangeSchema)
        .parse(JSON.parse(readFileSync(this.#file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  pending(desktop: Desktop) {
    const current = identity(desktop);
    return (
      current && this.#changes.filter((c) => c.home === current.home && c.owner === current.owner)
    );
  }

  #save(changes: DesktopProjectChange[]) {
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(changes), { flag: "wx", mode: 0o600 });
      renameSync(temporary, this.#file);
      this.#changes = changes;
      for (const token of this.#deferred.keys())
        if (!changes.some((c) => c.token === token)) this.#deferred.delete(token);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run);
    this.#tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  /** Only successful native mutations can request a Desktop rename, move or removal. */
  committed(method: string, params: Record<string, unknown>, result: unknown) {
    return this.#serial(async () => {
      const desktop = await readDesktopWorkspaceState(this.environment);
      const project = record(record(result).project);
      const nativeId = method === "project/create" ? project.id : params.projectId;
      if (typeof nativeId !== "string" || !nativeId) return;
      if (method === "project/create") {
        const key = uuid.safeParse(params.idempotencyKey).data;
        const roots = z
          .array(z.object({ path: z.string() }))
          .length(1)
          .safeParse(project.roots).data;
        if (key && roots && typeof project.name === "string")
          this.#enqueue(
            desktop,
            nativeId,
            { register: true, name: project.name },
            key,
            roots.map((r) => r.path),
          );
      } else if (method === "project/delete") {
        this.#enqueue(desktop, nativeId, { remove: true });
      } else if (method === "project/update" && typeof params.name === "string") {
        this.#enqueue(desktop, nativeId, { name: params.name });
      } else if (method === "project/move") {
        // Resolve the actual neighbor from the fresh native list at delivery time.
        this.#enqueue(desktop, nativeId, { before: null });
      }
    });
  }

  present(input: unknown, projects: Projects) {
    return this.#serial(async () => {
      const { projectId, pinned, register } = presentProjectSchema.parse(input);
      const project = projects.find((p) => p.id === projectId);
      if (!project) return false;
      const desktop = await readDesktopWorkspaceState(this.environment);
      const current = identity(desktop);
      if (!current) return false;
      if (
        !localIds(desktop, projectId).length &&
        !this.pending(desktop)?.some((c) => c.nativeId === projectId)
      ) {
        if (!register && !pinned) return false;
        let key: string | undefined;
        try {
          key = originalKey(current.home, project);
        } catch {
          return false;
        } // No safe registration on an unsupported database schema.
        if (!key) return false;
        return this.#enqueue(
          desktop,
          projectId,
          { register: true, name: project.name, pinned },
          key,
          project.rootPaths,
        );
      }
      return this.#enqueue(desktop, projectId, { pinned });
    });
  }

  #enqueue(
    desktop: Desktop,
    nativeId: string,
    patch: Partial<DesktopProjectChange>,
    key?: string,
    roots?: string[],
  ) {
    const current = identity(desktop);
    if (!current) return false;
    const old = this.pending(desktop)?.find((c) => c.nativeId === nativeId);
    const ids = localIds(desktop, nativeId);
    const localId = ids[0] ?? old?.localId ?? key;
    if (!localId || ids.length > 1 || deleting(desktop, localId, nativeId)) return false;
    const row = localProject.safeParse(record(desktop.local)[localId]).data;
    const rest = this.#changes.filter((c) => c !== old);
    if (patch.remove && !row && !old) return false;
    if (patch.remove && !row && old && old.token !== this.#lease?.task.token) {
      this.#save(rest);
      return true;
    }
    if (!row && !key && !old) return false;
    if (key && (localId !== key || (row && !ids.includes(localId)))) return false;
    const change = desktopProjectChangeSchema.parse({
      ...current,
      nativeId,
      localId,
      roots: row?.rootPaths ?? roots ?? old?.roots,
      ...(patch.remove ? {} : old),
      ...patch,
      token: randomUUID(),
      ...(patch.name && row ? { previousName: old?.previousName ?? row.name } : {}),
    });
    this.#save([...rest, change]);
    return true;
  }

  /** Deliver at most one operation to one window. Recheck stale intents after downtime. */
  poll(input: unknown, list: () => Promise<Projects | undefined>) {
    return this.#serial(async () => {
      const { receipt } = z
        .strictObject({ receipt: desktopProjectReceiptSchema.optional() })
        .parse(input);
      const claimed = this.#lease?.task;
      if (receipt && claimed?.token === receipt.token) {
        if (receipt.outcome === "deferred") {
          // An unavailable folder or service must not starve unrelated projects.
          this.#deferred.set(claimed.token, Date.now() + 60_000);
        } else {
          this.#save(
            this.#changes.filter((c) => {
              if (c.token === claimed.token) return false;
              // A pin/rename may have superseded the delivery while the folder dialog was open.
              return !(
                receipt.outcome === "declined" &&
                c.register &&
                c.home === claimed.home &&
                c.owner === claimed.owner &&
                c.nativeId === claimed.nativeId
              );
            }),
          );
          this.changed();
        }
        this.#lease = undefined;
      }
      if (this.#lease && Date.now() < this.#lease.until) return null;
      const desktop = await readDesktopWorkspaceState(this.environment);
      const { state, local, order } = desktop;
      const atoms = record(
        state[`electron-owner-atoms:${state["electron-renderer-content-owner"]}`],
      );
      const fingerprint = JSON.stringify([
        local,
        order,
        state["pinned-project-ids"],
        atoms["unified-sidebar-project-order-v1"],
        atoms["unified-sidebar-pinned-order-v1"],
      ]);
      if (this.#fingerprint !== fingerprint) this.changed();
      this.#fingerprint = fingerprint;
      const change = this.pending(desktop)?.find(
        (c) => (this.#deferred.get(c.token) ?? 0) <= Date.now(),
      );
      if (!change) return null;
      const projects = await list();
      if (!projects) return null;
      const { nativeId, localId, roots } = change;
      const project = projects.find((p) => p.id === nativeId);
      const ids = localIds(desktop, nativeId);
      const localRow = record(local)[localId];
      const duplicate =
        change.register &&
        !localRow &&
        (projects.some(
          (p) => p.id !== nativeId && p.rootPaths.some((root) => roots.includes(root)),
        ) ||
          Object.values(local).some((value) =>
            localProject.safeParse(value).data?.rootPaths.some((root) => roots.includes(root)),
          ));
      if (
        deleting(desktop, localId, nativeId) ||
        duplicate ||
        ids.some((id) => id !== localId) ||
        (desktop.aliases?.[localId] !== undefined && desktop.aliases[localId] !== nativeId) ||
        (change.register && !localRow && ids.length > 0) ||
        (change.remove
          ? !!project
          : !project ||
            JSON.stringify(project.rootPaths) !== JSON.stringify(roots) ||
            (change.name !== undefined && change.name !== project.name))
      ) {
        this.#save(this.#changes.filter((c) => c !== change));
        return null;
      }
      const task = { ...change };
      if (task.before !== undefined || task.register) {
        task.before = null;
        for (const later of projects.slice(projects.findIndex((p) => p.id === nativeId) + 1)) {
          const next = localIds(desktop, later.id);
          if (next.length === 1 && next[0] && Object.hasOwn(local, next[0])) {
            task.before = next[0];
            break;
          }
        }
      }
      this.#lease = { task, until: Date.now() + 120_000 };
      return task;
    });
  }
}

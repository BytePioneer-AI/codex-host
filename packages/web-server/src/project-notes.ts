/** Owner-only, on-demand project notes. No conversation content is collected here. */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { LOCAL_CREDENTIAL } from "./auth.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChSessions } from "./ch-sessions.ts";
import type { WebGroups } from "./groups.ts";
import { isVisibleMainParentThread } from "./related-threads-relation.ts";
import { RpcError, type RpcContext, type RpcRegistry } from "./transport.ts";
import { nativeProjectWorkspaceId, type Workspaces } from "./workspaces.ts";

const id = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value.trim() === value && !value.includes("\0") && value.isWellFormed());
const scope = { workspaceId: id, threadId: id };
const kind = z.enum(["decision", "summary"]);
const body = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((value) => !value.includes("\0") && value.isWellFormed());
const request = z.discriminatedUnion("op", [
  z.strictObject({
    ...scope,
    op: z.literal("list"),
    sourceThreadId: id,
    before: z.uuid().optional(),
  }),
  z.strictObject({
    ...scope,
    op: z.literal("save"),
    confirmed: z.literal(true),
    id: z.uuid(),
    kind,
    text: body,
  }),
  z.strictObject({ ...scope, op: z.literal("delete"), confirmed: z.literal(true), id: z.uuid() }),
]);
type Request = z.infer<typeof request>;
const note = z.strictObject({
  id: z.uuid(),
  kind,
  text: body,
  savedAt: z.number().int().nonnegative(),
});
const pageSize = 20;

interface Options {
  dataRoot: string;
  displayDirectory: string;
  chControlDirectory: string | undefined;
  codexHome: string | undefined;
  host: Pick<ChHostClient, "projects">;
  sessions: Pick<ChSessions, "isHostOnline" | "resolveCanonicalId" | "readThread">;
  groups: Pick<WebGroups, "refreshLocalSidebarVisibility" | "sidebarVisibility">;
  workspaces: Pick<Workspaces, "usesNativeProjects" | "get" | "isArchived" | "ownerOf">;
}

function denied(): never {
  throw new RpcError(
    "project-notes/unavailable",
    "Project or conversation access could not be confirmed.",
  );
}

function checkOwner(context: RpcContext): void {
  if (
    context.relay ||
    context.loopback !== true ||
    context.signal?.aborted ||
    !context.auth?.local ||
    context.auth.credential !== LOCAL_CREDENTIAL ||
    context.auth.project
  )
    denied();
}

function checkLocal(options: Options, input: Request, ids: string[]): string {
  const { workspaces, sessions } = options;
  if (!workspaces.usesNativeProjects || !sessions.isHostOnline()) denied();
  const workspace = workspaces.get(input.workspaceId);
  if (
    !workspace?.projectId ||
    workspace.remote ||
    nativeProjectWorkspaceId(workspace.projectId) !== input.workspaceId
  )
    denied();
  for (const thread of ids) {
    if (
      /^(draft-|web-remote:|remote-control:)/u.test(thread) ||
      sessions.resolveCanonicalId(thread) !== thread ||
      workspaces.isArchived(thread) ||
      !workspace.sessionIds.includes(thread) ||
      workspaces.ownerOf(thread)?.workspaceId !== workspace.workspaceId
    )
      denied();
  }
  return workspace.projectId;
}

async function checkScope(options: Options, input: Request, ids: string[]): Promise<string> {
  const project = checkLocal(options, input, ids);
  const visibility = await options.groups.refreshLocalSidebarVisibility();
  if (!visibility || visibility.stale || ids.some((thread) => visibility.hiddenIds.has(thread)))
    denied();
  // Reuse the same ownership check and metadata-only thread/read as the session directory.
  const threads = await Promise.all(ids.map((thread) => options.sessions.readThread(thread)));
  const current = await options.host.projects(ids);
  if (
    !current.nativeProjects ||
    current.nativeProjectsEmpty ||
    !current.projects.some((entry) => entry.id === project)
  )
    denied();
  for (const [index, { thread }] of threads.entries()) {
    const assignment = Object.hasOwn(current.assignments, thread.id)
      ? current.assignments[thread.id]
      : undefined;
    if (
      thread.id !== ids[index] ||
      !isVisibleMainParentThread(thread) ||
      thread.archived ||
      thread.canAcceptDirectInput === false ||
      thread.showInSidebar === false ||
      thread.workspaceKind === "projectless" ||
      current.projectless.includes(thread.id) ||
      (thread.projectId != null && thread.projectId !== project) ||
      (assignment !== undefined && assignment !== project) ||
      (thread.projectId !== project && assignment !== project)
    )
      denied();
  }
  return project;
}

function openNotes(options: Options, op: Request["op"]): DatabaseSync | undefined {
  const write = op !== "list";
  const directory = join(options.dataRoot, "project-notes-v1");
  const hostKey = createHash("sha256")
    .update(
      JSON.stringify([
        hostname(),
        resolve(options.displayDirectory),
        resolve(options.chControlDirectory ?? join(options.displayDirectory, "client-hosts")),
        options.codexHome ? resolve(options.codexHome) : null,
      ]),
    )
    .digest("hex");
  const path = join(directory, hostKey + ".sqlite");
  const dir = lstatSync(directory, { throwIfNoEntry: false });
  if (!dir && op !== "save") return;
  if (!dir) mkdirSync(directory, { mode: 0o700, recursive: true });
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid notes directory");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file && op !== "save") return;
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Invalid notes file");
  if (!file) closeSync(openSync(path, "wx", 0o600));
  const db = new DatabaseSync(path, { readOnly: !write });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 50");
    if (write) db.exec("PRAGMA synchronous = FULL; PRAGMA secure_delete = ON");
    // A crash between exclusive creation and the first commit can leave an empty file.
    // Only initialize an empty file on an explicit save. Never recreate a nonempty store.
    if (!file || (op === "save" && file.size === 0)) {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE notes (
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
          project TEXT, source TEXT, kind TEXT, body TEXT, saved INTEGER
        ) STRICT;
        CREATE INDEX by_source ON notes(project, source, seq);
        PRAGMA user_version = 1;
        COMMIT;
      `);
    }
    if (db.prepare("PRAGMA user_version").get()?.user_version !== 1)
      throw new Error("Unknown notes version");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function apply(options: Options, project: string, input: Request) {
  const db = openNotes(options, input.op);
  if (!db) return input.op === "delete" ? { deleted: false } : { items: [] };
  try {
    if (input.op === "list") {
      const source = input.sourceThreadId;
      // Deletion clears the scope but preserves the cursor's UUID and sequence.
      // Only the outer, scoped query can return note contents.
      const rows = db
        .prepare(
          `
        SELECT id, kind, body AS text, saved AS savedAt FROM notes
        WHERE project=? AND source=? AND
          (? IS NULL OR seq < (
            SELECT seq FROM notes
            WHERE ((project=? AND source=?) OR (project IS NULL AND source IS NULL)) AND id=?
          ))
        ORDER BY seq DESC LIMIT ?
      `,
        )
        .all(
          project,
          source,
          input.before ?? null,
          project,
          source,
          input.before ?? null,
          pageSize + 1,
        );
      const items = rows.slice(0, pageSize).map((row) => note.parse(row));
      return { items, ...(rows.length > pageSize ? { before: items.at(-1)?.id } : {}) };
    }
    if (input.op === "delete") {
      // Retain only the opaque request ID so a delayed save cannot resurrect a deleted note.
      const result = db
        .prepare(
          `UPDATE notes SET project=NULL, source=NULL, kind=NULL, body=NULL, saved=NULL
        WHERE project=? AND source=? AND id=?`,
        )
        .run(project, input.threadId, input.id);
      return { deleted: result.changes > 0 };
    }
    const result = db
      .prepare(
        `INSERT INTO notes (id, project, source, kind, body, saved)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(input.id, project, input.threadId, input.kind, input.text, Date.now());
    if (
      !result.changes &&
      !db
        .prepare(
          `SELECT 1 FROM notes
        WHERE id=? AND project=? AND source=? AND kind=? AND body=?`,
        )
        .get(input.id, project, input.threadId, input.kind, input.text)
    )
      throw new Error("Conflicting note");
    return { saved: true };
  } finally {
    db.close();
  }
}

export function registerProjectNotes(rpc: RpcRegistry, options: Options): void {
  rpc.register("codexhost/projectNotes", async (args, context) => {
    checkOwner(context);
    const parsed = request.safeParse(args);
    if (!parsed.success) denied();
    const input = parsed.data;
    const ids =
      input.op === "list" && input.sourceThreadId !== input.threadId
        ? [input.threadId, input.sourceThreadId]
        : [input.threadId];
    let project: string;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      project = await Promise.race([
        checkScope(options, input, ids),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Timeout")), 5000);
        }),
      ]);
      // Recheck live local state after all Host operations and before accessing the file.
      checkOwner(context);
      const visibility = options.groups.sidebarVisibility();
      if (
        checkLocal(options, input, ids) !== project ||
        visibility.stale ||
        ids.some((thread) => visibility.hiddenIds.has(thread))
      )
        denied();
    } catch {
      denied();
    } finally {
      clearTimeout(timeout);
    }
    try {
      return apply(options, project, input);
    } catch {
      throw new RpcError(
        "project-notes/storage",
        "Project notes are unavailable. No history was modified.",
      );
    }
  });
}

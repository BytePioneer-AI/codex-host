/** Local sidebar entry. Only the two opaque IDs survive while the dialog is mounted. */
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionSummary } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import { MenuItemButton, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { BookOpen01Icon } from "@hugeicons/core-free-icons";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";

const ns = "codexhostImport" as const;
const NotesDialog = lazy(() => import("./ProjectNotesDialog.tsx"));
type Target = { readonly workspaceId: string; readonly threadId: SessionId };
interface Entry {
  readonly showNotes: (target: Target) => void;
}
interface Overlay {
  readonly hooks: { readonly notesTarget: HostObservable<Target | null> };
  readonly closeNotes: () => void;
  readonly catalog: Context["sessions"]["list"];
  readonly projects: Context["workspaces"]["list"];
}
type Locale = PropsLocale<typeof ns>;
type MenuProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> & InjectFace<Entry> & Locale;
type PanelProps = PropsRuntime<"shell.overlay"> & InjectFace<Overlay> & Locale;

function localRow(row: SessionSummary | undefined): row is SessionSummary {
  return (
    !!row &&
    !row.blank &&
    row.origin !== "subagent" &&
    !/^(draft-|web-remote:|remote-control:)/u.test(row.id) &&
    row.projectionValues?.remoteHost == null &&
    row.projectionValues?.sessionListMetadata?.showInSidebar !== false
  );
}

function NotesMenu({
  sessionId,
  useMenuOpenState,
  useSessions,
  useWorkspaces,
  showNotes,
  t,
}: MenuProps) {
  const [, setOpen] = useMenuOpenState();
  const row = useSessions((state) =>
    state.ids.includes(sessionId) ? state.byId[sessionId] : undefined,
  );
  const workspace = useWorkspaces((state) =>
    state.projectAccess === "guest" || state.archivedSessionIds.includes(sessionId)
      ? undefined
      : state.items.find((item) => item.sessionIds.includes(sessionId)),
  );
  if (
    !localRow(row) ||
    !workspace?.projectId ||
    workspace.remote ||
    workspace.workspaceId !== "codex-project:" + workspace.projectId
  )
    return null;
  return (
    <MenuItemButton
      icon={<UiIcon icon={BookOpen01Icon} size={15} strokeWidth={1.65} />}
      onSelect={() => {
        setOpen(false);
        showNotes({ workspaceId: workspace.workspaceId, threadId: sessionId });
      }}
    >
      {t("projectNotes.title")}
    </MenuItemButton>
  );
}

function VisibleNotes({
  catalog,
  projects,
  target,
  closeNotes,
  t,
}: Pick<Overlay, "catalog" | "projects" | "closeNotes"> & { target: Target } & Locale) {
  const sessions = useSyncExternalStore(
    (notify) => catalog.subscribe(notify),
    () => catalog.getSnapshot(),
  );
  const workspaces = useSyncExternalStore(
    (notify) => projects.subscribe(notify),
    () => projects.getSnapshot(),
  );
  const workspace = workspaces.items.find((item) => item.workspaceId === target.workspaceId);
  const members = new Set(workspace?.sessionIds);
  for (const archived of workspaces.archivedSessionIds) members.delete(archived);
  const choices = sessions.ids
    .filter((id) => members.has(id))
    .map((id) => sessions.byId[id])
    .filter(localRow)
    .map((row) => ({
      value: String(row.id),
      label: (row.title?.trim() || t("projectNotes.untitled")) + " · " + row.id.slice(-8),
    }));
  const valid =
    !!workspace?.projectId &&
    !workspace.remote &&
    workspace.workspaceId === "codex-project:" + workspace.projectId &&
    workspaces.projectAccess !== "guest" &&
    choices.some((row) => row.value === target.threadId);
  useEffect(() => {
    if (!valid) closeNotes();
  }, [valid, closeNotes]);
  if (!valid) return null;
  return (
    <Suspense fallback={null}>
      <NotesDialog
        target={target}
        title={workspace.title}
        choices={choices}
        closeNotes={closeNotes}
        t={t}
      />
    </Suspense>
  );
}

function NotesOverlay({ useNotesTarget, catalog, projects, closeNotes, t }: PanelProps) {
  const target = useNotesTarget((value) => value);
  if (!target) return null;
  return (
    <VisibleNotes
      key={JSON.stringify(target)}
      target={target}
      catalog={catalog}
      projects={projects}
      closeNotes={closeNotes}
      t={t}
    />
  );
}

export function registerProjectNotes(ctx: Context): () => void {
  const target = createSnapshotStore<Target | null>(null);
  const removeEntry = ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.project-notes",
        order: 136,
        locale: ns,
        inject: (): Entry => ({ showNotes: (value) => target.set(value) }),
      },
      NotesMenu,
    ),
  );
  const removeOverlay = ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.project-notes-dialog",
        order: 526,
        locale: ns,
        inject: (): Overlay => ({
          hooks: { notesTarget: target },
          catalog: ctx.sessions.list,
          projects: ctx.workspaces.list,
          closeNotes: () => target.set(null),
        }),
      },
      NotesOverlay,
    ),
  );
  return () => {
    target.set(null);
    removeEntry();
    removeOverlay();
  };
}

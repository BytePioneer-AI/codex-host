/** Sidebar context-menu entry to detach a delegated child Thread into a top-level root. */
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconWarningOutlineRegular,
  MenuItemButton,
  Toast,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { CornerLeftUp } from "lucide-react";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import { ApiError, threadTreeApi } from "./api.ts";

const LOCALE_NS = "codexhostImport" as const;

export type DetachThreadParentOutcome = "detached" | "peerForbidden" | "failed";

interface DetachThreadParentNotice {
  readonly seq: number;
  readonly outcome: DetachThreadParentOutcome;
}

interface DetachThreadParentActionInjected {
  readonly hooks: {
    readonly detachingIds: HostObservable<ReadonlySet<SessionId>>;
  };
  readonly detachFromParent: (sessionId: SessionId) => void;
}

interface DetachThreadParentToastInjected {
  readonly hooks: {
    readonly notice: HostObservable<DetachThreadParentNotice | null>;
  };
  readonly dismiss: () => void;
}

type DetachThreadParentMenuItemProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  InjectFace<DetachThreadParentActionInjected> &
  PropsLocale<typeof LOCALE_NS>;

type DetachThreadParentToastProps = PropsRuntime<"shell.overlay"> &
  InjectFace<DetachThreadParentToastInjected> &
  PropsLocale<typeof LOCALE_NS>;

/**
 * Only active local delegated child Threads can be promoted to top level:
 * top-level roots, drafts, archived rows, remote Threads, and native read-only Subagents are excluded.
 */
export function canDetachSessionFromParent(params: {
  readonly archived: boolean;
  readonly session:
    | {
        readonly id: string;
        readonly blank?: boolean;
        readonly origin?: string;
        readonly projectionValues?: {
          readonly threadTreeParent?: string | null;
          readonly remoteHost?: { readonly hostId: string } | null;
        } | null;
      }
    | undefined;
}): boolean {
  const { archived, session } = params;
  if (archived || session === undefined || session.blank === true) return false;
  if (session.origin === "subagent") return false;
  if (
    session.projectionValues?.remoteHost != null ||
    String(session.id).startsWith("web-remote:")
  ) {
    return false;
  }
  return (session.projectionValues?.threadTreeParent ?? null) !== null;
}

function DetachThreadParentMenuItem({
  sessionId,
  useMenuOpenState,
  useSessions,
  useWorkspaces,
  useDetachingIds,
  detachFromParent,
  t,
}: DetachThreadParentMenuItemProps) {
  const [, setMenuOpen] = useMenuOpenState();
  const session = useSessions((snapshot) => snapshot.byId[sessionId]);
  const archived = useWorkspaces((snapshot) => snapshot.archivedSessionIds.includes(sessionId));
  const detaching = useDetachingIds((ids) => ids.has(sessionId));
  if (!canDetachSessionFromParent({ archived, session })) return null;
  return (
    <MenuItemButton
      icon={<CornerLeftUp size={15} strokeWidth={1.7} aria-hidden="true" />}
      disabled={detaching}
      onSelect={() => {
        if (detaching) return;
        setMenuOpen(false);
        detachFromParent(sessionId);
      }}
    >
      {t("session.detachFromParent")}
    </MenuItemButton>
  );
}

function DetachThreadParentToast({ useNotice, dismiss, t }: DetachThreadParentToastProps) {
  const notice = useNotice((value) => value);
  if (notice === null) return null;
  const text =
    notice.outcome === "detached"
      ? t("session.detachFromParentDone")
      : notice.outcome === "peerForbidden"
        ? t("session.detachFromParentPeerForbidden")
        : t("session.detachFromParentFailed");
  return (
    <Toast
      key={notice.seq}
      text={text}
      {...(notice.outcome === "detached"
        ? { tone: "success" as const }
        : { icon: <IconWarningOutlineRegular /> })}
      onDone={dismiss}
    />
  );
}

export function registerDetachThreadParentAction(ctx: Context): void {
  const noticeStore = createSnapshotStore<DetachThreadParentNotice | null>(null);
  const detachingStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set());
  const inFlight = new Set<SessionId>();
  let seq = 0;

  const detachFromParent = (sessionId: SessionId): void => {
    if (inFlight.has(sessionId)) return;
    inFlight.add(sessionId);
    detachingStore.set(new Set(inFlight));
    void threadTreeApi
      .detachParent(sessionId)
      .then((result) => {
        if (!result.detached) return;
        seq += 1;
        noticeStore.set({ seq, outcome: "detached" });
      })
      .catch((error: unknown) => {
        seq += 1;
        noticeStore.set({
          seq,
          outcome:
            error instanceof ApiError && error.code === "session/detach-peer-forbidden"
              ? "peerForbidden"
              : "failed",
        });
      })
      .finally(() => {
        inFlight.delete(sessionId);
        detachingStore.set(new Set(inFlight));
      });
  };

  const attachInFlight = new Set<SessionId>();
  ctx.inject(["uiWorkspace"], (scope) => {
    scope.effect(() => {
      if (typeof scope.uiWorkspace.setThreadParentAttachHandler !== "function") return;
      return scope.uiWorkspace.setThreadParentAttachHandler(async (sessionId, parentSessionId) => {
        if (attachInFlight.has(sessionId)) return "unchanged";
        attachInFlight.add(sessionId);
        try {
          const result = await threadTreeApi.attachParent(sessionId, parentSessionId);
          return result.attached ? "attached" : "unchanged";
        } catch (error: unknown) {
          if (error instanceof ApiError) {
            if (error.code === "session/attach-cycle") return "cycle";
            if (error.code === "session/attach-peer-forbidden") return "peerForbidden";
            if (error.code === "session/attach-unsupported") return "unsupported";
          }
          return "failed";
        } finally {
          attachInFlight.delete(sessionId);
        }
      });
    }, "ui-codexhost: thread parent drag attach handler");
  });

  ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.detach-thread-parent",
        order: 135,
        locale: LOCALE_NS,
        inject: (): DetachThreadParentActionInjected => ({
          hooks: { detachingIds: detachingStore },
          detachFromParent,
        }),
      },
      DetachThreadParentMenuItem,
    ),
  );

  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.detach-thread-parent-toast",
        order: 525,
        locale: LOCALE_NS,
        inject: (): DetachThreadParentToastInjected => ({
          hooks: { notice: noticeStore },
          dismiss: () => {
            noticeStore.set(null);
          },
        }),
      },
      DetachThreadParentToast,
    ),
  );
}

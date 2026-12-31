/**
 * Register Group Shared Memory as a native tab inside Web's polished `ui-sidebar-right`.
 *
 * Keeps the tab registration strictly scoped to `sidebarRight` availability so Codex Desktop
 * (which mounts `GroupChatPage` without `ui-sidebar-right`) continues using the shared
 * `GroupSharedMemoryView` inside `GroupMemoryModal` without losing functionality.
 */
import { lazy, Suspense, useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-browser/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import { GROUP_MEMORY_MAX_BYTES } from "@codexhost/shared-contracts/group-chat";
import { IconSparkleRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import { canConfigureGroupSharedMemoryMaxBytes } from "./derive.ts";
const LoadedGroupSharedMemoryView = lazy(async () => ({
  default: (await import("./GroupSharedMemoryView.tsx")).GroupSharedMemoryView,
}));
import type { SessionCatalogLookup } from "../chat-links.ts";
import type { GroupStore } from "./store.ts";

export const GROUP_MEMORY_TAB_KIND = "codexhost-group-memory";
export const GROUP_MEMORY_TAB_ID = "@codexhost/ui-sidebar-group-memory";

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    /** Optional Group Room id bound when opening shared memory from a group chat. */
    "codexhost-group-memory": { readonly roomId?: string };
  }
}

export interface GroupMemoryTabInjected {
  readonly groupStore: GroupStore;
  readonly sessionCatalog?: SessionCatalogLookup | undefined;
  readonly onOpenExternalLink?: ((href: string) => void) | undefined;
}

type GroupMemoryTabBodyProps = PropsRuntime<"sidebar.right.pane.tab"> &
  PropsLocale<"codexhostGroups"> &
  GroupMemoryTabInjected;

type GroupMemoryTabTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  PropsLocale<"codexhostGroups">;

function GroupMemoryTabTitle({ t }: GroupMemoryTabTitleProps): ReactNode {
  return (
    <>
      <IconSparkleRegular size={14} />
      <span>{t("header.memory")}</span>
    </>
  );
}

function GroupMemoryTabBody({
  useTabInfo,
  groupStore,
  sessionCatalog,
  onOpenExternalLink,
  t,
}: GroupMemoryTabBodyProps): ReactNode {
  const { navigation, fullscreen } = useTabInfo();
  const subscribeStore = useCallback(
    (listener: () => void) => groupStore.store.subscribe(listener),
    [groupStore],
  );
  const getSnapshot = useCallback(() => groupStore.store.getSnapshot(), [groupStore]);
  const snapshot = useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot);

  const rawParams = navigation?.params as { readonly roomId?: unknown } | undefined;
  const paramRoomId = typeof rawParams?.roomId === "string" ? rawParams.roomId : undefined;
  const resolvedRoomId = paramRoomId ?? snapshot.activeRoomId ?? snapshot.rooms[0]?.roomId;
  const room =
    resolvedRoomId === undefined
      ? undefined
      : snapshot.rooms.find((candidate) => candidate.roomId === resolvedRoomId);

  const handleNotify = useCallback(
    (message: string) => {
      groupStore.showNotice(message);
    },
    [groupStore],
  );

  const handleJumpThread = useCallback(
    (threadId: string, fallbackThreadId?: string) => {
      if (room === undefined) return;
      groupStore.jumpToMemberThread(room.roomId, threadId, fallbackThreadId);
    },
    [groupStore, room],
  );

  if (room === undefined) {
    return (
      <div
        style={{
          padding: "20px",
          color: "var(--dsw-alias-label-tertiary)",
          fontSize: "13px",
        }}
      >
        {t("memory.unavailable")}
      </div>
    );
  }

  return (
    <Suspense fallback={null}>
      <LoadedGroupSharedMemoryView
        open
        roomId={room.roomId}
        roomMemoryVersion={room.memoryVersion}
        roomMemoryMaxBytes={room.memoryMaxBytes ?? GROUP_MEMORY_MAX_BYTES}
        canConfigureMaxBytes={canConfigureGroupSharedMemoryMaxBytes(room)}
        groupStore={groupStore}
        onNotify={handleNotify}
        onJumpThread={handleJumpThread}
        onOpenExternalLink={onOpenExternalLink}
        sessionCatalog={sessionCatalog}
        surface="tab"
        wide={fullscreen}
        t={t}
      />
    </Suspense>
  );
}

export function registerGroupMemorySidebar(
  ctx: ClientContext,
  groupStore: GroupStore,
  localeNamespace: "codexhostGroups",
  sessionCatalog?: SessionCatalogLookup,
  linkOpening?: HostObservable<"sidebar" | "new-tab">,
  browserAvailable?: HostObservable<boolean>,
): void {
  const openGroupMemoryExternalLink = (url: string): void => {
    const openExternal = (): void => {
      window.open(url, "_blank", "noopener,noreferrer");
    };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      openExternal();
      return;
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      linkOpening?.getSnapshot() !== "sidebar" ||
      browserAvailable?.getSnapshot() !== true
    ) {
      openExternal();
      return;
    }
    const sessionId = ctx.sidebarRight.mounted.getSnapshot();
    if (sessionId === undefined) {
      openExternal();
      return;
    }
    try {
      ctx.sidebarRight.openTabIn(sessionId, "browser", { params: { url } });
    } catch {
      openExternal();
    }
  };
  const t = ctx.locale.bind(localeNamespace);

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: GROUP_MEMORY_TAB_ID,
        kind: GROUP_MEMORY_TAB_KIND,
        priority: "builtin",
        title: () => t("header.memory"),
      }),
    "ui-codexhost: group shared memory right-sidebar tab type",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab",
            key: GROUP_MEMORY_TAB_ID,
            locale: localeNamespace,
            inject: (): GroupMemoryTabInjected => ({
              groupStore,
              sessionCatalog,
              onOpenExternalLink: openGroupMemoryExternalLink,
            }),
          },
          GroupMemoryTabBody,
        ),
      ),
    "ui-codexhost: group shared memory right-sidebar tab body",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab.title",
            key: GROUP_MEMORY_TAB_ID,
            locale: localeNamespace,
          },
          GroupMemoryTabTitle,
        ),
      ),
    "ui-codexhost: group shared memory right-sidebar tab title",
  );
}

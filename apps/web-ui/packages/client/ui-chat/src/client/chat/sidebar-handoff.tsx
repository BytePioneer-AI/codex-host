/** Sidebar context-menu entry, shell-overlay HandoffModal, and shared handoff runner. */
import { useCallback, useMemo } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { MenuItemButton } from "@deepseek-ai/dsh-client-ui-primitives";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  ChatHandoffGroupBinding,
  ChatHandoffGroupBindingsState,
  ChatHandoffInput,
  ChatHandoffRequest,
  ChatHandoffResult,
} from "../contract/slots.ts";
import { NS } from "../locale.ts";
import { HandoffModal } from "./HandoffModal.tsx";
import { HandoffSwapIcon } from "./handoff-utils.tsx";

interface SidebarHandoffSessionSummaryLike {
  readonly id: string;
  readonly blank?: boolean;
  readonly origin?: string;
  readonly projectionValues?: {
    readonly harnessIdentity?: { readonly id?: string } | null;
    readonly remoteHost?: { readonly hostId: string } | null;
  } | null;
}

export interface ExecuteChatHandoffDeps {
  readonly sourceSessionId: SessionId;
  readonly input: ChatHandoffInput;
  readonly chatHandoff: {
    handoff(request: ChatHandoffRequest): Promise<ChatHandoffResult>;
    onHandoffCompleted?(sourceSessionId: string, result: ChatHandoffResult): void;
  };
  readonly isMainSession: (sessionId: SessionId) => boolean;
  readonly continueSession?:
    ((sourceId: SessionId, targetId: SessionId) => Promise<void>) | undefined;
  readonly openSession: (sessionId: SessionId) => void;
}

/**
 * Only active local non-draft, non-subagent sessions support context handoff from the sidebar:
 * archived sessions, blank drafts, native read-only subagents, and remote sessions are excluded.
 */
export function canHandoffSessionFromSidebar(params: {
  readonly archived: boolean;
  readonly hasHandoff: boolean;
  readonly session: SidebarHandoffSessionSummaryLike | undefined;
}): boolean {
  const { archived, hasHandoff, session } = params;
  if (!hasHandoff || archived || session === undefined || session.blank === true) return false;
  if (session.origin === "subagent") return false;
  if (
    session.projectionValues?.remoteHost != null ||
    String(session.id).startsWith("web-remote:")
  ) {
    return false;
  }
  return true;
}

/**
 * Execute a context handoff and switch to the newly created session (continuing in-place when
 * the source session is currently shown in the main view, or opening directly from the sidebar).
 */
export async function executeChatHandoff(deps: ExecuteChatHandoffDeps): Promise<ChatHandoffResult> {
  const { sourceSessionId, input, chatHandoff, isMainSession, continueSession, openSession } = deps;
  const {
    atSeq,
    targetHarnessId,
    targetModel,
    targetThinkingOptionId,
    targetRoleSlug,
    rebindGroupMembers,
    rebindWatches,
    expectedGroupMember,
  } = input;

  const result = await chatHandoff.handoff({
    sessionId: sourceSessionId,
    ...(atSeq === undefined ? {} : { atSeq }),
    targetHarnessId,
    ...(targetModel === undefined ? {} : { targetModel }),
    ...(targetThinkingOptionId === undefined ? {} : { targetThinkingOptionId }),
    ...(targetRoleSlug === undefined ? {} : { targetRoleSlug }),
    ...(rebindGroupMembers === undefined ? {} : { rebindGroupMembers }),
    ...(rebindWatches === undefined ? {} : { rebindWatches }),
    ...(expectedGroupMember === undefined ? {} : { expectedGroupMember }),
  });
  chatHandoff.onHandoffCompleted?.(sourceSessionId, result);

  const targetId = result.sessionId as SessionId;
  if (isMainSession(sourceSessionId) && continueSession !== undefined) {
    await continueSession(sourceSessionId, targetId);
  } else {
    openSession(targetId);
  }
  return result;
}

export function loadHandoffModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const modelDirectories = ctx.get("modelDirectories" as never) as
    { loadCatalog?: () => Promise<ModelCatalog> } | undefined;
  if (typeof modelDirectories?.loadCatalog === "function") {
    return modelDirectories.loadCatalog();
  }
  return ctx.remote.session.modelCatalog(undefined).then((response) => {
    if (!response.ok) throw new Error(response.error.message);
    return response.value;
  });
}

interface SidebarHandoffMenuInjected {
  readonly hasHandoff: () => boolean;
  readonly openHandoff: (sessionId: SessionId) => void;
}

type SidebarHandoffMenuItemProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  InjectFace<SidebarHandoffMenuInjected> &
  PropsLocale<typeof NS>;

function SidebarHandoffMenuItem({
  sessionId,
  useMenuOpenState,
  useSessions,
  useWorkspaces,
  hasHandoff,
  openHandoff,
  t,
}: SidebarHandoffMenuItemProps) {
  const [, setMenuOpen] = useMenuOpenState();
  const session = useSessions(
    (snapshot) => snapshot.byId[sessionId] as SidebarHandoffSessionSummaryLike | undefined,
  );
  const archived = useWorkspaces((snapshot) => snapshot.archivedSessionIds.includes(sessionId));
  if (!canHandoffSessionFromSidebar({ archived, hasHandoff: hasHandoff(), session })) {
    return null;
  }
  return (
    <MenuItemButton
      icon={<HandoffSwapIcon size={15} />}
      onSelect={() => {
        setMenuOpen(false);
        openHandoff(sessionId);
      }}
    >
      {t("handoff.sidebarMenu")}
    </MenuItemButton>
  );
}

interface SidebarHandoffOverlayInjected {
  readonly hooks: {
    readonly activeSessionId: ObservableSnapshot<SessionId | null>;
    readonly sessionsList: Context["sessions"]["list"];
  };
  readonly loadModelCatalog: () => Promise<ModelCatalog>;
  readonly loadRoles: () =>
    Promise<readonly import("@codexhost/shared-contracts").AgentRole[]> | undefined;
  readonly hasRoles: () => boolean;
  readonly groupBindingsState: (sessionId: SessionId) => ChatHandoffGroupBindingsState;
  readonly loadGroupBindings: (
    sessionId: SessionId,
  ) => Promise<readonly ChatHandoffGroupBinding[]> | undefined;
  readonly hasLoadGroupBindings: () => boolean;
  readonly submitHandoff: (sessionId: SessionId, input: ChatHandoffInput) => Promise<void>;
  readonly closeModal: () => void;
}

type SidebarHandoffOverlayProps = PropsRuntime<"shell.overlay"> &
  InjectFace<SidebarHandoffOverlayInjected> &
  PropsLocale<typeof NS>;

function SidebarHandoffOverlay({
  useActiveSessionId,
  useSessionsList,
  loadModelCatalog,
  loadRoles,
  hasRoles,
  groupBindingsState,
  loadGroupBindings,
  hasLoadGroupBindings,
  submitHandoff,
  closeModal,
  t,
}: SidebarHandoffOverlayProps) {
  const activeSessionId = useActiveSessionId((value) => value);
  const session = useSessionsList((snapshot) =>
    activeSessionId === null
      ? undefined
      : (snapshot.byId[activeSessionId] as SidebarHandoffSessionSummaryLike | undefined),
  );
  const currentHarnessId = session?.projectionValues?.harnessIdentity?.id;

  const onSubmit = useCallback(
    (input: ChatHandoffInput) => {
      if (activeSessionId === null) return Promise.resolve();
      return submitHandoff(activeSessionId, input);
    },
    [activeSessionId, submitHandoff],
  );
  const loadRolesForModal = useMemo(
    () => (hasRoles() ? async () => (await loadRoles()) ?? [] : undefined),
    [hasRoles, loadRoles],
  );
  const loadGroupBindingsForModal = useMemo(
    () =>
      activeSessionId !== null && hasLoadGroupBindings()
        ? async () => (await loadGroupBindings(activeSessionId)) ?? []
        : undefined,
    [activeSessionId, hasLoadGroupBindings, loadGroupBindings],
  );

  if (activeSessionId === null) return null;
  return (
    <HandoffModal
      key={`sidebar:${activeSessionId}`}
      open
      currentHarnessId={currentHarnessId}
      initialHarnessId={currentHarnessId}
      groupBindingsState={groupBindingsState(activeSessionId)}
      loadGroupBindings={loadGroupBindingsForModal}
      loadModelCatalog={loadModelCatalog}
      loadRoles={loadRolesForModal}
      onSubmit={onSubmit}
      onClose={closeModal}
      t={t}
    />
  );
}

export interface SidebarHandoffController {
  readonly runHandoff: (sourceSessionId: SessionId, input: ChatHandoffInput) => Promise<void>;
}

export function registerSidebarHandoffAction(ctx: Context): SidebarHandoffController {
  const activeSessionStore = createSnapshotStore<SessionId | null>(null);

  const runHandoff = async (sourceSessionId: SessionId, input: ChatHandoffInput): Promise<void> => {
    const chatHandoff = ctx.get("chatHandoff");
    if (chatHandoff === undefined) {
      throw new Error("Context handoff is unavailable");
    }
    await executeChatHandoff({
      sourceSessionId,
      input,
      chatHandoff,
      isMainSession: (id) =>
        (ctx.sessions.list.getSnapshot().byId[id]?.retainedBy.mainView ?? 0) > 0,
      continueSession:
        ctx.uiWorkspace.continueSession === undefined
          ? undefined
          : (sourceId, targetId) => ctx.uiWorkspace.continueSession!(sourceId, targetId),
      openSession: (id) => {
        ctx.uiWorkspace.openSession(id);
      },
    });
  };

  ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.handoff-session",
        order: 310,
        locale: NS,
        inject: (): SidebarHandoffMenuInjected => ({
          hasHandoff: () => ctx.get("chatHandoff") !== undefined,
          openHandoff: (sessionId) => {
            activeSessionStore.set(sessionId);
          },
        }),
      },
      SidebarHandoffMenuItem,
    ),
  );

  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.sidebar-handoff-modal",
        order: 520,
        locale: NS,
        inject: (): SidebarHandoffOverlayInjected => ({
          hooks: {
            activeSessionId: activeSessionStore,
            sessionsList: ctx.sessions.list,
          },
          loadModelCatalog: () => loadHandoffModelCatalog(ctx),
          loadRoles: () => ctx.get("chatHandoff")?.loadRoles?.(),
          hasRoles: () => ctx.get("chatHandoff")?.loadRoles !== undefined,
          groupBindingsState: (sessionId) =>
            ctx.get("chatHandoff")?.groupMemberships?.(sessionId) ?? {
              status: "ready",
              bindings: [],
            },
          loadGroupBindings: (sessionId) =>
            ctx.get("chatHandoff")?.loadGroupMemberships?.(sessionId),
          hasLoadGroupBindings: () => ctx.get("chatHandoff")?.loadGroupMemberships !== undefined,
          submitHandoff: runHandoff,
          closeModal: () => {
            activeSessionStore.set(null);
          },
        }),
      },
      SidebarHandoffOverlay,
    ),
  );

  return { runHandoff };
}

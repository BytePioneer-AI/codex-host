import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import { workspaceDisplayTitle } from "@deepseek-ai/dsh-api-workspace-controller/default-workspace";
import type {
  ConversationContentProps,
  ConversationViewsProps,
  InputZone,
} from "../contract/slots.ts";
import { HeroShell, WorkspaceChip, workspaceLabel } from "./EmptyHero.tsx";
import { ThreadReferenceDropTarget } from "./ThreadReferenceDropTarget.tsx";
import { trackTranscriptSelectionDrag } from "./transcript-selection-drag.ts";
import css from "./ConversationRoot.module.css";

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot("conversation.session", {});
}

function ConversationInputDock({
  session,
  useInput,
  renderSlot,
}: Pick<ConversationContentProps, "useInput" | "renderSlot"> & {
  session: InputZone["session"] | undefined;
}) {
  const input = useInput((snapshot) => snapshot);
  if (session === undefined || input === undefined) return null;
  return renderSlot("conversation.input.dock", { session, input });
}

function NoConversationWidthControls() {
  return null;
}

/** Transient workspace bridge held only until workspace state includes the newly created session. */
export interface PendingWorkspaceBridge {
  readonly workspaceId: WorkspaceId;
  readonly fromSessionId: SessionId | undefined;
  readonly toSessionId: SessionId | undefined;
}

/**
 * Bridge a just-created or just-switched session's workspace target during the
 * brief window after creation completes and before workspaceStateStream delivers
 * the new sessionId in workspace.sessionIds.
 */
export function advancePendingWorkspaceBridge(
  current: PendingWorkspaceBridge | null,
  input: {
    readonly activeTargetWorkspaceId: WorkspaceId | null | undefined;
    readonly sessionId: SessionId | undefined;
    readonly hasSessionWorkspace: boolean;
  },
): {
  readonly next: PendingWorkspaceBridge | null;
  readonly targetWorkspaceId: WorkspaceId | null | undefined;
} {
  const { activeTargetWorkspaceId, sessionId, hasSessionWorkspace } = input;
  if (activeTargetWorkspaceId === null) {
    return { next: null, targetWorkspaceId: null };
  }
  if (activeTargetWorkspaceId !== undefined) {
    const next: PendingWorkspaceBridge =
      current !== null && current.workspaceId === activeTargetWorkspaceId
        ? sessionId !== undefined && sessionId !== current.fromSessionId
          ? { ...current, toSessionId: sessionId }
          : current
        : {
            workspaceId: activeTargetWorkspaceId,
            fromSessionId: sessionId,
            toSessionId: undefined,
          };
    return { next, targetWorkspaceId: activeTargetWorkspaceId };
  }
  if (sessionId === undefined || hasSessionWorkspace || current === null) {
    return { next: null, targetWorkspaceId: undefined };
  }
  if (current.toSessionId === undefined) {
    if (sessionId !== current.fromSessionId) {
      const bound: PendingWorkspaceBridge = { ...current, toSessionId: sessionId };
      return { next: bound, targetWorkspaceId: bound.workspaceId };
    }
    return { next: null, targetWorkspaceId: undefined };
  }
  if (current.toSessionId === sessionId) {
    return { next: current, targetWorkspaceId: current.workspaceId };
  }
  return { next: null, targetWorkspaceId: undefined };
}

/**
 * Render the shared Conversation body and its occurrence-selected local Components.
 * @param props - Factory input, standard Session sources, and Conversation seats.
 * @returns the Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId,
    phase,
    hero,
    useSession,
    useSessions,
    useSessionStatus,
    useWorkspaces,
    useInput,
    useComposerBlock,
    useSessionCreation,
    renderSlot,
    renderSlotChain,
    selectWorkspace,
    retrySessionCreation,
    referenceEditor,
    t,
    useFactorySlot,
  } = props;
  const session = useSession((snapshot) => snapshot);
  const Views = useFactorySlot("views", ConversationSessionView);
  const WidthControls = useFactorySlot("widthControls", NoConversationWidthControls);
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const pendingInteraction = useSessionStatus((snapshot) =>
    sessionId === undefined ? undefined : snapshot.get(sessionId)?.pendingInteraction,
  );
  const cwd = useSessions((s) => (sessionId === undefined ? undefined : s.byId[sessionId]?.cwd));
  const workspaces = useWorkspaces((s) => s);
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const composerBlock = useComposerBlock((block) => block);
  const sessionCreation = useSessionCreation((state) => state);
  const creatingWorkspaceId =
    sessionId === undefined && sessionCreation.state !== "idle"
      ? sessionCreation.workspaceId
      : undefined;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [workspacePick, setWorkspacePick] = useState<{ id: WorkspaceId | null }>();
  const pickerAnchor = useRef<HTMLButtonElement>(null);
  const pendingWorkspaceRef = useRef<PendingWorkspaceBridge | null>(null);

  // Publishes the two live measurements floating View chrome reads off the
  // scroll body: the seat's height as --dsh-composer-height, so controls clear
  // the composer as it grows, and the scrollport's own height as
  // --dsh-conversation-viewport-height, so a control can sit in the band the
  // seat leaves visible. Callback ref, not an effect; stable identity prevents
  // observer churn while the first blank session fills the resident body
  // outlet.
  const seatObserver = useRef<ResizeObserver | null>(null);
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatObserver.current?.disconnect();
    seatObserver.current = null;
    const scroller = seat?.parentElement ?? null;
    if (seat === null || scroller === null) return;
    seatObserver.current = new ResizeObserver(() => {
      scroller.style.setProperty("--dsh-composer-height", `${seat.offsetHeight}px`);
      scroller.style.setProperty(
        "--dsh-conversation-viewport-height",
        `${scroller.clientHeight}px`,
      );
    });
    seatObserver.current.observe(seat);
    seatObserver.current.observe(scroller);
  }, []);

  useEffect(() => {
    const scroller = body?.querySelector<HTMLElement>(":scope > [data-conversation-scroll]");
    return scroller == null ? undefined : trackTranscriptSelectionDrag(scroller);
  }, [body]);

  const sessionWorkspace =
    sessionId === undefined
      ? undefined
      : workspaces.items.find((workspace) => workspace.sessionIds.includes(sessionId));
  const workspaceBridge = advancePendingWorkspaceBridge(pendingWorkspaceRef.current, {
    activeTargetWorkspaceId: workspacePick ? workspacePick.id : creatingWorkspaceId,
    sessionId,
    hasSessionWorkspace: sessionWorkspace !== undefined,
  });
  pendingWorkspaceRef.current = workspaceBridge.next;
  const targetWorkspaceId = workspaceBridge.targetWorkspaceId;
  const targetWorkspace = workspaces.items.find(
    (workspace) => workspace.workspaceId === targetWorkspaceId,
  );

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked or creating workspace → its title;
  //   2. cold start, no session yet → placeholder ("Choose workspace");
  //   3. the blank session's workspace is in the list → its title;
  //   4. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   5. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  // A title still automatic reads in the reader's language, matching the
  // sidebar row the same Workspace has there.
  const storedChipTitle =
    (targetWorkspaceId === null ? undefined : targetWorkspace?.title) ??
    (targetWorkspaceId === null || sessionId === undefined
      ? undefined
      : (sessionWorkspace?.title ??
        (workspaces.phase === "ready" || cwd === undefined || cwd === ""
          ? undefined
          : workspaceLabel(cwd))));
  const chipTitle =
    storedChipTitle === undefined
      ? undefined
      : workspaceDisplayTitle(storedChipTitle, t("workspace.defaultName"));

  const heroTopBar = (
    <div className={css.heroTopBarInner}>
      {renderSlot(
        "conversation.hero.workspace",
        {
          open: pickerOpen,
          anchorRef: pickerAnchor,
          selectedId:
            targetWorkspaceId === null
              ? undefined
              : (targetWorkspaceId ?? sessionWorkspace?.workspaceId),
          fallbackLabel: chipTitle,
          onOpenChange: setPickerOpen,
          onPick: (workspaceId) => {
            setPickerOpen(false);
            const pick = { id: workspaceId };
            setWorkspacePick(pick);
            const finish = () =>
              setWorkspacePick((current) => (current === pick ? undefined : current));
            void selectWorkspace(workspaceId).then(finish, finish);
          },
          onClose: () => {
            setPickerOpen(false);
          },
        },
        {
          fallback: (
            <WorkspaceChip
              buttonRef={pickerAnchor}
              label={
                chipTitle ?? (workspaces.canStartProjectless ? t("hero.noWorkspace") : undefined)
              }
              projectless={workspaces.canStartProjectless === true && chipTitle === undefined}
              menuOpen={pickerOpen}
              onClick={() => {
                setPickerOpen((open) => !open);
              }}
              t={t}
            />
          ),
        },
      )}
      <div className={css.heroAgentPresetSeat}>
        {renderSlot("conversation.hero.agentPreset", {})}
      </div>
    </div>
  );

  // Only a confirmed workspace prerequisite opens the picker. A missing Session
  // during startup can instead mean its draft/model configuration is still loading.
  // Keep the resident textarea mounted across both states.
  const workspaceRequired =
    workspaces.phase === "ready" && !workspaces.canStartProjectless && chipTitle === undefined;
  const pendingCreation = sessionId === undefined && sessionCreation.state !== "idle";
  const preparingBlankSession =
    sessionId !== undefined && hero && session?.openState === "loading" && !workspaceRequired;
  // The workspace chip already shows the pending location while the old Session
  // still owns the composer and its draft.
  const switchingWorkspace = hero && workspacePick !== undefined;
  const sessionLoadFailed =
    !switchingWorkspace && sessionId !== undefined && session?.openState === "error";
  const sessionUnsupported = sessionLoadFailed && session?.openError?.code === "remote/unsupported";
  const preparingSession =
    switchingWorkspace ||
    (!sessionLoadFailed &&
      (sessionId === undefined || session?.openState !== "open") &&
      !workspaceRequired);
  const inert =
    switchingWorkspace ||
    sessionId === undefined ||
    session?.openState !== "open" ||
    (hero && workspaceRequired);
  // A raised block is the same inert posture with the blocker's own reason:
  // one disabled textarea, never a second tree. The no-workspace state wins
  // when both hold — picking a workspace is the earlier prerequisite.
  const blocked = !inert && composerBlock !== undefined;
  const inputBar = renderSlot("conversation.composer.bar", {
    variant: hero ? "hero" : "composer",
    ...(hero ? { topBar: heroTopBar } : {}),
    ...(pendingCreation
      ? {
          sessionCreation,
          onRetrySessionCreation: retrySessionCreation,
          placeholder: t("placeholder.hero"),
        }
      : preparingBlankSession
        ? {
            disabled: true,
            preparingDraft: true,
            placeholder: t("placeholder.hero"),
          }
        : inert
          ? sessionLoadFailed
            ? {
                disabled: true,
                placeholder: t(
                  sessionUnsupported ? "placeholder.loadUnsupported" : "placeholder.loadFailed",
                ),
              }
            : {
                disabled: true,
                placeholder: t(
                  preparingSession ? "placeholder.preparing" : "placeholder.workspace",
                ),
                ...(!preparingSession
                  ? {
                      workspacePickerOpen: pickerOpen,
                      onRequestWorkspace: () => {
                        setPickerOpen(true);
                      },
                    }
                  : {}),
              }
          : blocked
            ? // `blocked`, not `disabled`: the bar refuses input either way, but a
              // block keeps the model seat live because choosing a model is how the
              // user clears it.
              { blocked: composerBlock, placeholder: composerBlock.reason }
            : hero
              ? { placeholder: t("placeholder.hero") }
              : {}),
  });

  const composerBar = (
    <div className={clsx(css.composerStack, hero && css.composerHero)}>
      {hero && <HeroShell t={t} renderSlot={renderSlot} />}
      <ConversationInputDock session={session} useInput={useInput} renderSlot={renderSlot} />
      {inputBar}
    </div>
  );

  const composer = renderSlotChain(
    "conversation.composer",
    {
      sessionId,
      session,
      pendingInteraction: session?.openState === "open" ? pendingInteraction : undefined,
    },
    { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true },
  );

  // Sticky wraps the whole chain output (fallback + elected overlay), not
  // only `.composerStack`: overlay:true renders those as siblings, and sticky
  // on the fallback alone would leave a business-owned takeover at the content
  // end off-screen when the user is not pinned to the floor.
  const composerSeat = (
    <div
      ref={seatResizeRef}
      className={css.composerSeat}
      data-composer-seat=""
      data-conversation-region="composer"
    >
      {composer}
    </div>
  );

  return (
    <div
      ref={setBody}
      className={clsx(css.body, props.variant === "embedded" && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={phase}
    >
      <div className={css.scrollBody} data-conversation-scroll="">
        {sessionId === undefined ? null : <Views />}
        {composerSeat}
      </div>
      <WidthControls container={body} phase={phase} />
      <ThreadReferenceDropTarget
        key={sessionId}
        container={body}
        editor={referenceEditor}
        useSessions={useSessions}
        t={t}
      />
    </div>
  );
}

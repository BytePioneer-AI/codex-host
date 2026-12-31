import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  WEB_INITIAL_HISTORY_PROJECTION,
  isAcceptedInitialHistory,
} from "@codexhost/shared-contracts/constants";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { layoutMotionFor, readResizeObserverBoxSize } from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import { workspaceDisplayTitle } from "@deepseek-ai/dsh-api-workspace-controller/default-workspace";
import type { InputState } from "../contract/input.ts";
import type {
  ConversationContentProps,
  ConversationViewsProps,
  InputZone,
} from "../contract/slots.ts";
import {
  canDescendantConsumeWheel,
  ConversationScrollHostContext,
  forwardConversationWheel,
  registerConversationScrollHostElement,
  resolveConversationScrollport,
  setConversationInnerScrollport,
  type ConversationHostGeometry,
  type ConversationScrollHostHandle,
} from "./conversation-scrollport.ts";
import {
  applyInitialConversationWidths,
  publishConversationWidths,
} from "./ConversationWidthControls.tsx";
import { HeroShell, WorkspaceChip, workspaceLabel } from "./EmptyHero.tsx";
import { ThreadReferenceDropTarget } from "./ThreadReferenceDropTarget.tsx";
import { trackTranscriptSelectionDrag } from "./transcript-selection-drag.ts";
import { useSplitPaneContext } from "../split/context.ts";
import css from "./ConversationRoot.module.css";

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot("conversation.session", {});
}

function sameDockInput(prev: InputState | undefined, next: InputState | undefined): boolean {
  if (prev === next) return true;
  if (prev === undefined || next === undefined) return false;
  return (
    prev.phase === next.phase &&
    prev.queue === next.queue &&
    prev.attachmentIds === next.attachmentIds &&
    prev.responseAnnotations === next.responseAnnotations &&
    prev.claim === next.claim &&
    prev.primaryAction === next.primaryAction
  );
}

function ConversationInputDock({
  session,
  useInput,
  renderSlot,
}: Pick<ConversationContentProps, "useInput" | "renderSlot"> & {
  session: InputZone["session"] | undefined;
}) {
  const input = useInput((snapshot) => snapshot, sameDockInput);
  if (session === undefined || input === undefined) return null;
  return renderSlot("conversation.input.dock", { session, input });
}

function NoConversationWidthControls() {
  return null;
}

function ConversationWidthBootstrap({ enabled }: { readonly enabled: boolean }) {
  const probeRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (!enabled) return;
    const body = probeRef.current?.parentElement;
    if (
      body instanceof HTMLDivElement &&
      body.style.getPropertyValue("--dsh-conversation-column-width") === "" &&
      !applyInitialConversationWidths(body)
    ) {
      publishConversationWidths(body);
    }
  }, [enabled]);
  return enabled ? <span ref={probeRef} hidden /> : null;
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
    useProjection,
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
    t,
    useFactorySlot,
  } = props;
  const session = useSession((snapshot) => snapshot);
  const splitContext = useSplitPaneContext();
  const Views = useFactorySlot("views", ConversationSessionView);
  const WidthControls = useFactorySlot("widthControls", NoConversationWidthControls);
  const hasWidthControls = WidthControls !== NoConversationWidthControls;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollportRef = useRef<{
    scrollport: HTMLElement | null;
    onReaderIntent?: ((deltaY: number) => void) | undefined;
  } | null>(null);
  const [geometryStore] = useState(() =>
    createSnapshotStore<ConversationHostGeometry>({
      composerHeight: 0,
      viewportHeight: 0,
      headerInset: 0,
    }),
  );
  const scrollHostHandle = useMemo<ConversationScrollHostHandle>(
    () => ({
      geometry: geometryStore,
      registerScrollport: (scrollport, onReaderIntent) => {
        pendingScrollportRef.current = { scrollport, onReaderIntent };
        const host = hostRef.current;
        if (host !== null) {
          setConversationInnerScrollport(host, scrollport, onReaderIntent);
        }
      },
    }),
    [geometryStore],
  );
  const hostElementRef = useCallback((host: HTMLDivElement | null): void => {
    hostRef.current = host;
    if (host === null) return;
    registerConversationScrollHostElement(host);
    const pending = pendingScrollportRef.current;
    if (pending !== null) {
      setConversationInnerScrollport(host, pending.scrollport, pending.onReaderIntent);
    }
  }, []);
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

  // Publishes live composer/viewport/header measurements for floating chrome
  // (CSS variables on the host) and virtualized views (numeric geometry store),
  // and forwards unconsumed wheel events over the composer seat to an active
  // inner transcript scrollport.
  const seatCleanup = useRef<(() => void) | null>(null);
  const seatResizeRef = useCallback(
    (seat: HTMLDivElement | null): void => {
      seatCleanup.current?.();
      seatCleanup.current = null;
      const scroller = seat?.parentElement ?? null;
      if (seat === null || scroller === null) return;
      const motion = layoutMotionFor(scroller);
      const setVarIfChanged = (name: string, px: number): void => {
        const next = `${Math.round(px)}px`;
        if (scroller.style.getPropertyValue(name) !== next) {
          scroller.style.setProperty(name, next);
        }
      };
      const resolveFloatingHeader = (): HTMLElement | null => {
        const root = scroller.closest<HTMLElement>("[data-phase]");
        if (root === null) return null;
        return (
          root.querySelector<HTMLElement>(':scope > [data-slot="conversation.header"] > header') ??
          root.querySelector<HTMLElement>(":scope > header") ??
          (root.firstElementChild instanceof HTMLElement ? root.firstElementChild : null)
        );
      };
      let observedHeader: HTMLElement | null = null;
      let observer: ResizeObserver | null = null;
      let lastSeatHeight = -1;
      let lastScrollerHeight = -1;
      let lastHeaderHeight = -1;
      const measure = (): void => {
        const composerHeight = Math.round(seat.offsetHeight);
        const viewportHeight = Math.round(scroller.clientHeight);
        lastSeatHeight = composerHeight;
        lastScrollerHeight = viewportHeight;
        let headerInset = 0;
        const header = resolveFloatingHeader();
        if (header !== observedHeader) {
          if (observedHeader !== null) observer?.unobserve(observedHeader);
          observedHeader = header;
          if (header !== null) observer?.observe(header);
        }
        if (header !== null && typeof getComputedStyle === "function") {
          lastHeaderHeight = Math.round(header.offsetHeight);
          if (getComputedStyle(header).position === "absolute") {
            headerInset = Math.max(
              0,
              Math.round(
                header.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top,
              ),
            );
          }
        }
        setVarIfChanged("--dsh-composer-height", composerHeight);
        setVarIfChanged("--dsh-conversation-viewport-height", viewportHeight);
        const prev = geometryStore.getSnapshot();
        if (
          prev.composerHeight !== composerHeight ||
          prev.viewportHeight !== viewportHeight ||
          prev.headerInset !== headerInset
        ) {
          geometryStore.set({ composerHeight, viewportHeight, headerInset });
        }
      };
      observer = new ResizeObserver((entries) => {
        if (motion.active) {
          let heightChanged = false;
          for (const entry of entries) {
            const box = readResizeObserverBoxSize(
              entry,
              entry.target === scroller ? "content-box" : "border-box",
            );
            if (box === null) {
              heightChanged = true;
              break;
            }
            const nextH = Math.round(box.blockSize);
            if (
              (entry.target === seat && nextH !== lastSeatHeight) ||
              (entry.target === scroller && nextH !== lastScrollerHeight) ||
              (entry.target === observedHeader && nextH !== lastHeaderHeight)
            ) {
              heightChanged = true;
              break;
            }
          }
          if (!heightChanged) return;
        }
        measure();
      });
      observer.observe(seat);
      observer.observe(scroller);
      measure();

      // When an active inner scrollport owns scrolling, `.composerSeat` is an
      // absolute sibling rather than sticky inside the scrolling element.
      // Forward unconsumed wheel events over the seat to the inner scrollport
      // so wheeling over the footer continues to scroll the transcript.
      const onSeatWheel = (event: WheelEvent): void => {
        if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
        const activeScrollport = resolveConversationScrollport(seat);
        if (activeScrollport === null || activeScrollport === scroller) return;
        if (canDescendantConsumeWheel(event.target, seat, event.deltaY)) return;
        if (forwardConversationWheel(seat, event)) {
          event.preventDefault();
        }
      };
      seat.addEventListener("wheel", onSeatWheel, { passive: false });
      seatCleanup.current = () => {
        observer.disconnect();
        seat.removeEventListener("wheel", onSeatWheel);
      };
    },
    [geometryStore],
  );

  useEffect(() => {
    const host = hostRef.current;
    return host == null ? undefined : trackTranscriptSelectionDrag(host);
  }, []);

  const sessionWorkspace =
    sessionId === undefined
      ? undefined
      : workspaces.items.find((workspace) => workspace.sessionIds.includes(sessionId));
  const targetWorkspaceId = workspacePick ? workspacePick.id : creatingWorkspaceId;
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
  const initialHistory = useProjection(WEB_INITIAL_HISTORY_PROJECTION);
  const awaitingHistory = isAcceptedInitialHistory(session?.openError?.code, initialHistory);
  const sessionUnsupported = sessionLoadFailed && session?.openError?.code === "remote/unsupported";
  const preparingSession =
    switchingWorkspace || (!sessionLoadFailed && sessionId === undefined && !workspaceRequired);
  const inert =
    switchingWorkspace ||
    sessionId === undefined ||
    sessionLoadFailed ||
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
                  awaitingHistory
                    ? "placeholder.preparing"
                    : sessionUnsupported
                      ? "placeholder.loadUnsupported"
                      : "placeholder.loadFailed",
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
      {hero && <HeroShell t={t} />}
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
      ref={bodyRef}
      className={clsx(css.body, props.variant === "embedded" && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-variant={props.variant}
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={phase}
    >
      <ConversationWidthBootstrap enabled={hasWidthControls} />
      <ConversationScrollHostContext.Provider value={scrollHostHandle}>
        <div
          ref={hostElementRef}
          className={css.scrollBody}
          data-conversation-scroll-host=""
          data-conversation-scroll=""
        >
          {sessionId === undefined ? null : <Views />}
          {composerSeat}
        </div>
      </ConversationScrollHostContext.Provider>
      <WidthControls container={null} containerRef={bodyRef} phase={phase} />
      <ThreadReferenceDropTarget
        key={sessionId}
        container={null}
        containerRef={bodyRef}
        editor={props.referenceEditor}
        useSessions={useSessions}
        t={t}
        suppressed={splitContext.splitDropActive}
      />
    </div>
  );
}

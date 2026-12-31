/** Stable process container; display policy changes visibility, never member parents. */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  IconAgentPresetOutlineRegular,
  IconApiOutlineRegular,
  IconBrowseOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCodeOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconPlanOutlineRegular,
  IconQuestionOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconThinkOutlineRegular,
  RowRunningFocusProvider,
  SUPPRESSED_ROW_RUNNING_FOCUS,
  TextShimmer,
  focusWithoutRing,
  pointerModality,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupKey, NodeReference } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ProcessActivity, ProcessCategory } from "../contract/process-groups.ts";
import type { ChatStoreState } from "../contract/store.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { storedTurnProcessEntry } from "../stores.ts";
import { computeGroupOuterHidden } from "./chat-row-visibility.ts";
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { useNearViewport } from "./near-viewport.ts";
import { chatRenderKey } from "./render-entry.ts";
import { useChatRunningFocus } from "./running-focus-context.tsx";
import { processTitle } from "./step-process.ts";
import { useDisclosure } from "./use-disclosure.ts";
import { useProcessScroll } from "./use-process-scroll.ts";
import {
  useChatVirtualState,
  type GroupVisibleWindowAnchor,
  type GroupVisibleWindowState,
} from "./virtual-state-context.tsx";
import css from "./ChatGroupSeat.module.css";

type SeatProps = Omit<
  ComponentProps<typeof ChatNodeSeat>,
  "nodeKey" | "groupPart" | "actionsReveal"
>;
type ChatGroupSeatProps = SeatProps & {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
};
const PROCESS_TITLE_MINIMUM_MS = 150;
const NOOP_SUBSCRIBE = (): (() => void) => () => {};

export const GROUP_MEMBER_INITIAL_VISIBLE = 24;
export const GROUP_MEMBER_CHUNK_STEP = 24;

export type GroupMemberSliceAnchor = GroupVisibleWindowAnchor;
export type { GroupVisibleWindowState };

export interface GroupMemberSlice {
  readonly visibleMembers: readonly NodeReference[];
  readonly hiddenCount: number;
  readonly nextStepCount: number;
  readonly anchor: GroupMemberSliceAnchor;
  readonly startIndex: number;
  readonly endIndex: number;
}

function normalizeVisibleCount(visibleCount: number): number {
  if (!Number.isFinite(visibleCount)) return GROUP_MEMBER_INITIAL_VISIBLE;
  return Math.max(GROUP_MEMBER_INITIAL_VISIBLE, Math.floor(visibleCount));
}

/**
 * Create the initial visible window state when a group opens or first mounts expanded.
 * Running groups (`closed === false`) lock to `"tail"` with `pinnedStartKey` at the earliest
 * initially mounted member; closed groups lock to `"head"`.
 */
export function createGroupVisibleWindow(
  members: readonly NodeReference[],
  closed: boolean | undefined,
): GroupVisibleWindowState {
  const anchor: GroupMemberSliceAnchor = closed === false ? "tail" : "head";
  const pinnedStartKey =
    anchor === "tail"
      ? members[Math.max(0, members.length - GROUP_MEMBER_INITIAL_VISIBLE)]?.key
      : undefined;
  return {
    anchor,
    ...(pinnedStartKey === undefined ? {} : { pinnedStartKey }),
    visibleCount: GROUP_MEMBER_INITIAL_VISIBLE,
  };
}

/**
 * Compute the currently mounted slice of a process group's members.
 * When given a `GroupVisibleWindowState`, honors its locked `anchor` and `pinnedStartKey`
 * so closing a running group never flips anchors and appending live steps never evicts
 * earlier mounted members.
 */
export function computeGroupMemberSlice(
  members: readonly NodeReference[],
  windowOrVisibleCount: GroupVisibleWindowState | number,
  closed?: boolean | undefined,
): GroupMemberSlice {
  const total = members.length;
  const windowState: GroupVisibleWindowState =
    typeof windowOrVisibleCount === "number"
      ? {
          anchor: closed === false ? "tail" : "head",
          visibleCount: normalizeVisibleCount(windowOrVisibleCount),
        }
      : {
          anchor: windowOrVisibleCount.anchor,
          ...(windowOrVisibleCount.pinnedStartKey === undefined
            ? {}
            : { pinnedStartKey: windowOrVisibleCount.pinnedStartKey }),
          visibleCount: normalizeVisibleCount(windowOrVisibleCount.visibleCount),
        };
  const { anchor, pinnedStartKey } = windowState;
  const effectiveVisible = windowState.visibleCount;

  if (anchor === "tail") {
    let startIndex = Math.max(0, total - effectiveVisible);
    if (pinnedStartKey !== undefined) {
      const pinnedIndex = members.findIndex((member) => member.key === pinnedStartKey);
      if (pinnedIndex !== -1) {
        startIndex = Math.min(pinnedIndex, startIndex);
      }
    }
    if (startIndex === 0) {
      return {
        visibleMembers: members,
        hiddenCount: 0,
        nextStepCount: 0,
        anchor,
        startIndex: 0,
        endIndex: total,
      };
    }
    const hiddenCount = startIndex;
    const nextStepCount = Math.min(GROUP_MEMBER_CHUNK_STEP, hiddenCount);
    return {
      visibleMembers: members.slice(startIndex, total),
      hiddenCount,
      nextStepCount,
      anchor,
      startIndex,
      endIndex: total,
    };
  }

  if (total <= effectiveVisible) {
    return {
      visibleMembers: members,
      hiddenCount: 0,
      nextStepCount: 0,
      anchor,
      startIndex: 0,
      endIndex: total,
    };
  }
  const hiddenCount = total - effectiveVisible;
  const nextStepCount = Math.min(GROUP_MEMBER_CHUNK_STEP, hiddenCount);
  return {
    visibleMembers: members.slice(0, effectiveVisible),
    hiddenCount,
    nextStepCount,
    anchor,
    startIndex: 0,
    endIndex: effectiveVisible,
  };
}

/** Advance visible count by one chunk, clamping to the total member count. */
export function computeNextGroupVisibleCount(
  currentVisibleCount: number,
  totalCount: number,
): number {
  const effective = normalizeVisibleCount(currentVisibleCount);
  if (totalCount <= effective) return totalCount;
  return Math.min(totalCount, effective + GROUP_MEMBER_CHUNK_STEP);
}

/** Expand a locked `GroupVisibleWindowState` by one chunk in its locked anchor direction. */
export function computeNextGroupVisibleWindow(
  members: readonly NodeReference[],
  currentWindow: GroupVisibleWindowState,
): GroupVisibleWindowState {
  const slice = computeGroupMemberSlice(members, currentWindow);
  if (currentWindow.anchor === "tail") {
    const nextStartIndex = Math.max(0, slice.startIndex - GROUP_MEMBER_CHUNK_STEP);
    const nextPinnedStartKey = members[nextStartIndex]?.key;
    const nextVisibleCount = Math.max(
      normalizeVisibleCount(currentWindow.visibleCount),
      members.length - nextStartIndex,
    );
    return {
      anchor: "tail",
      ...(nextPinnedStartKey === undefined ? {} : { pinnedStartKey: nextPinnedStartKey }),
      visibleCount: nextVisibleCount,
    };
  }
  return {
    anchor: "head",
    visibleCount: computeNextGroupVisibleCount(currentWindow.visibleCount, members.length),
  };
}

/**
 * Return the expanded `GroupVisibleWindowState` needed so `revealNodeKey` is mounted
 * without dropping currently mounted members, or `null` when absent or already mounted.
 */
export function computeExpandedGroupVisibleWindowForReveal(
  members: readonly NodeReference[],
  revealNodeKey: string | undefined,
  currentWindow: GroupVisibleWindowState | undefined,
  closed: boolean | undefined,
): GroupVisibleWindowState | null {
  if (revealNodeKey === undefined) return null;
  const targetIndex = members.findIndex((member) => member.key === revealNodeKey);
  if (targetIndex === -1) return null;
  const baseWindow = currentWindow ?? createGroupVisibleWindow(members, closed);
  const slice = computeGroupMemberSlice(members, baseWindow);
  if (targetIndex >= slice.startIndex && targetIndex < slice.endIndex) return null;
  if (baseWindow.anchor === "tail") {
    const nextPinnedStartKey = members[targetIndex]?.key;
    return {
      anchor: "tail",
      ...(nextPinnedStartKey === undefined ? {} : { pinnedStartKey: nextPinnedStartKey }),
      visibleCount: Math.max(
        normalizeVisibleCount(baseWindow.visibleCount),
        members.length - targetIndex,
      ),
    };
  }
  return {
    anchor: "head",
    visibleCount: Math.max(normalizeVisibleCount(baseWindow.visibleCount), targetIndex + 1),
  };
}

/**
 * Return the minimum visible count needed so `revealNodeKey` is mounted in the active slice,
 * or `null` when the target is absent or already mounted.
 */
export function computeRequiredVisibleCountForReveal(
  members: readonly NodeReference[],
  revealNodeKey: string | undefined,
  currentVisibleCount: number,
  closed: boolean | undefined,
): number | null {
  if (revealNodeKey === undefined) return null;
  const targetIndex = members.findIndex((member) => member.key === revealNodeKey);
  if (targetIndex === -1) return null;
  const effective = normalizeVisibleCount(currentVisibleCount);
  const anchor: GroupMemberSliceAnchor = closed === false ? "tail" : "head";
  const required = anchor === "tail" ? members.length - targetIndex : targetIndex + 1;
  return required > effective ? required : null;
}

type ProcessTitleActivity = ProcessActivity | "thinking";

interface LiveProcessTitle {
  readonly activity: ProcessTitleActivity;
  readonly detail: string;
  readonly preparing: boolean;
}

const PROCESS_ICONS: Record<ProcessTitleActivity, ReactNode> &
  Partial<Record<ProcessCategory, ReactNode>> = {
  thinking: <IconThinkOutlineRegular />,
  read: <IconBrowseOutlineRegular size={14} />,
  readImage: <IconBrowseOutlineRegular size={14} />,
  search: <IconSearchOutlineRegular size={14} />,
  edit: <IconEditOutlineRegular size={14} />,
  write: <IconEditOutlineRegular size={14} />,
  commands: <IconApiOutlineRegular />,
  code: <IconCodeOutlineRegular size={14} />,
  webSearch: <IconGlobeOutlineRegular />,
  webFetch: <IconBrowseOutlineRegular size={14} />,
  subagents: <IconAgentPresetOutlineRegular size={14} />,
  plan: <IconPlanOutlineRegular />,
  questions: <IconQuestionOutlineRegular />,
  tools: <IconSparkleRegular size={14} />,
};

function sameLiveProcessTitle(left: LiveProcessTitle, right: LiveProcessTitle): boolean {
  return (
    left.activity === right.activity &&
    left.detail === right.detail &&
    left.preparing === right.preparing
  );
}

function useStableLiveProcessTitle(desired: LiveProcessTitle, active: boolean): LiveProcessTitle {
  const [displayed, setDisplayed] = useState(desired);
  const displayedRef = useRef(displayed);
  const desiredRef = useRef(desired);
  const displayedAtRef = useRef(Date.now());
  useEffect(() => {
    desiredRef.current = desired;
    if (!active || sameLiveProcessTitle(displayedRef.current, desired)) return;
    const remaining = PROCESS_TITLE_MINIMUM_MS - (Date.now() - displayedAtRef.current);
    const commit = (): void => {
      const next = desiredRef.current;
      displayedRef.current = next;
      displayedAtRef.current = Date.now();
      setDisplayed(next);
    };
    if (remaining <= 0) {
      commit();
      return;
    }
    const timer = setTimeout(commit, remaining);
    return () => {
      clearTimeout(timer);
    };
  }, [active, desired.activity, desired.detail, desired.preparing]);
  return active ? displayed : desired;
}

const GroupMembers = memo(function GroupMembers({
  members,
  ...props
}: SeatProps & {
  readonly members: readonly NodeReference[];
}) {
  return members.map((member) => (
    <ChatNodeSeat
      {...props}
      key={chatRenderKey(member)}
      nodeKey={member.key}
      {...(member.groupPart === undefined ? {} : { groupPart: member.groupPart })}
    />
  ));
});

const ProcessGroupHeader = memo(function ProcessGroupHeader({
  groupKey,
  useChatGroup,
  usePresentation,
  t,
  open,
  bodyId,
  toggle,
  shimmer,
  trailingMeta,
}: {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly usePresentation: ChatViewSlotProps["usePresentation"];
  readonly t: ChatViewSlotProps["t"];
  readonly open: boolean;
  readonly bodyId: string;
  readonly toggle: () => void;
  readonly shimmer: boolean;
  readonly trailingMeta?: ReactNode | undefined;
}) {
  const data = useChatGroup(groupKey, (group) => group?.data);
  const detailed = usePresentation((policy) => data?.closed === false && policy.liveProcessDetail);
  const live = useStableLiveProcessTitle(
    {
      activity: data?.summary.running ?? "thinking",
      detail: data?.summary.runningDetail ?? "",
      preparing: data?.summary.preparing === true,
    },
    data !== undefined && !data.closed,
  );
  if (data === undefined) return null;
  const label = data.closed
    ? processTitle(data.summary, t)
    : live.preparing
      ? t(`message.stepProcess.prepare.${live.activity === "thinking" ? "tools" : live.activity}`)
      : t(`message.stepProcess.${live.activity}`);
  const detail = detailed && !data.closed ? live.detail : "";
  const title = detail === "" ? label : `${label}${t("message.turnProcess.separator")}${detail}`;
  const activity = data.closed ? (data.summary.counts[0]?.kind ?? "thinking") : live.activity;
  return (
    <button
      type="button"
      className={css.title}
      aria-expanded={open}
      aria-controls={bodyId}
      data-process-activity={activity}
      onClick={(event) => {
        const button = event.currentTarget;
        const body = button.ownerDocument.getElementById(bodyId);
        if (open && body?.contains(button.ownerDocument.activeElement)) {
          if (event.detail !== 0 || pointerModality()) {
            focusWithoutRing(button, { preventScroll: true });
          } else {
            button.focus({ preventScroll: true });
          }
        }
        toggle();
      }}
    >
      <span className={css.leading} aria-hidden="true">
        <span className={css.activityIcon} data-step-process-icon>
          {PROCESS_ICONS[activity] ?? PROCESS_ICONS.commands}
        </span>
        <span className={css.chevron} data-step-process-chevron>
          {open ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
        </span>
      </span>
      <TextShimmer active={!data.closed && shimmer} className={css.shimmer}>
        <TextShimmer className={css.label}>{title}</TextShimmer>
      </TextShimmer>
      {!data.closed && shimmer ? trailingMeta : null}
    </button>
  );
});

/** Mounted interior of a process group; owns body scroll refs cleanly. */
const ChatGroupBody = memo(function ChatGroupBody({
  groupKey,
  useChatGroup,
  members,
  closed,
  grouped,
  open,
  setOpen,
  visibleWindow,
  setVisibleWindow,
  ...props
}: SeatProps & {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly members: readonly NodeReference[];
  readonly closed: boolean | undefined;
  readonly grouped: boolean;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly visibleWindow: GroupVisibleWindowState | undefined;
  readonly setVisibleWindow: (next: GroupVisibleWindowState | undefined) => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const { edges, events, initialize, preserveAnchorOnNextResize } = useProcessScroll(
    bodyRef,
    contentRef,
    open,
    grouped,
  );
  const toggle = useCallback(() => {
    if (!open) initialize(closed === false ? "bottom" : "top");
    setOpen(!open);
  }, [closed, initialize, open, setOpen]);
  const classes = [
    css.body,
    !grouped ? css.expandedBody : "",
    grouped && edges.canScrollUp ? css.fadeTop : "",
    grouped && edges.canScrollDown ? css.fadeBottom : "",
  ];
  const shouldMountMembers = !grouped || open;
  const effectiveWindow = useMemo(
    () => visibleWindow ?? createGroupVisibleWindow(members, closed),
    [closed, members, visibleWindow],
  );
  const slice = useMemo(
    () => computeGroupMemberSlice(members, effectiveWindow),
    [effectiveWindow, members],
  );
  const loadMore = useCallback(() => {
    if (effectiveWindow.anchor === "tail") {
      preserveAnchorOnNextResize();
    }
    setVisibleWindow(computeNextGroupVisibleWindow(members, effectiveWindow));
  }, [effectiveWindow, members, preserveAnchorOnNextResize, setVisibleWindow]);
  const loadMoreLabel =
    slice.hiddenCount === 0
      ? ""
      : slice.anchor === "tail"
        ? slice.nextStepCount < slice.hiddenCount
          ? props.t("message.stepProcess.showEarlierChunk", {
              count: slice.nextStepCount,
              remaining: slice.hiddenCount,
            })
          : props.t("message.stepProcess.showEarlier", {
              remaining: slice.hiddenCount,
            })
        : slice.nextStepCount < slice.hiddenCount
          ? props.t("message.stepProcess.showMoreChunk", {
              count: slice.nextStepCount,
              remaining: slice.hiddenCount,
            })
          : props.t("message.stepProcess.showMore", {
              remaining: slice.hiddenCount,
            });
  const loadMoreButton =
    slice.hiddenCount > 0 ? (
      <button
        type="button"
        className={css.loadMore}
        data-step-process-load-more={slice.anchor}
        data-remaining-count={slice.hiddenCount}
        onClick={loadMore}
      >
        <span className={css.loadMoreIcon} aria-hidden="true">
          {slice.anchor === "tail" ? (
            <IconChevronUpOutlineRegular />
          ) : (
            <IconChevronDownOutlineRegular />
          )}
        </span>
        <span className={css.loadMoreLabel}>{loadMoreLabel}</span>
      </button>
    ) : null;
  const chatFocus = useChatRunningFocus();
  const isGroupFocus =
    grouped &&
    chatFocus !== null &&
    chatFocus.focus.kind === "group" &&
    chatFocus.focus.groupKey === groupKey;
  const headerShimmer = grouped && (chatFocus === null ? closed === false : isGroupFocus);
  const memberElements = (
    <div ref={contentRef} className={css.content} data-step-process-content data-chat-flow="">
      {slice.anchor === "tail" ? loadMoreButton : null}
      <GroupMembers {...props} members={slice.visibleMembers} />
      {slice.anchor === "head" ? loadMoreButton : null}
    </div>
  );
  return (
    <>
      <div hidden={!grouped}>
        <ProcessGroupHeader
          groupKey={groupKey}
          useChatGroup={useChatGroup}
          usePresentation={props.usePresentation}
          t={props.t}
          open={open}
          bodyId={bodyId}
          toggle={toggle}
          shimmer={headerShimmer}
          trailingMeta={isGroupFocus ? chatFocus.elapsedMeta : undefined}
        />
        {isGroupFocus ? chatFocus.heartbeatNote : null}
      </div>
      <div
        ref={bodyRef}
        id={bodyId}
        hidden={grouped && !open}
        className={classes.join(" ")}
        data-step-process-body
        data-process-scroll-reversed={(grouped && open) || undefined}
        data-scroll-up={edges.canScrollUp || undefined}
        data-scroll-down={edges.canScrollDown || undefined}
        {...events}
      >
        {shouldMountMembers ? (
          grouped ? (
            <RowRunningFocusProvider value={SUPPRESSED_ROW_RUNNING_FOCUS}>
              {memberElements}
            </RowRunningFocusProvider>
          ) : (
            memberElements
          )
        ) : null}
      </div>
    </>
  );
});

/** Render a process group with preserved disclosure state and outer-Turn visibility. */
export const ChatGroupSeat = memo(function ChatGroupSeat({
  groupKey,
  useChatGroup,
  ...props
}: ChatGroupSeatProps) {
  const virtualState = useChatVirtualState();
  const members = useChatGroup(groupKey, (group) => group?.members);
  const turn = useChatGroup(groupKey, (group) => group?.data.turn);
  const closed = useChatGroup(groupKey, (group) => group?.data.closed);
  const groupKind = useChatGroup(groupKey, (group) => group?.data.groupKind);
  const revision = useChatGroup(groupKey, (group) => group?.data.revision ?? 0);
  const foldCompleted = props.usePresentation((policy) => policy.foldCompletedTurns);

  const localDisclosure = useDisclosure();
  const hoistedOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeGroupOpen(groupKey, listener),
      [virtualState, groupKey],
    ),
    useCallback(
      () => (virtualState === null ? false : virtualState.isGroupEffectivelyOpen(groupKey)),
      [virtualState, groupKey],
    ),
    () => false,
  );
  const searchTurnForcedOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null || turn === undefined
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeTurnSearchReveal(turn, listener),
      [virtualState, turn],
    ),
    useCallback(
      () => virtualState !== null && virtualState.isTurnSearchRevealed(turn),
      [virtualState, turn],
    ),
    () => false,
  );
  const [localVisibleWindowState, setLocalVisibleWindowState] = useState<{
    readonly groupKey: GroupKey;
    readonly window: GroupVisibleWindowState | undefined;
  }>(() => ({ groupKey, window: undefined }));
  const localVisibleWindow =
    localVisibleWindowState.groupKey === groupKey ? localVisibleWindowState.window : undefined;
  const hoistedVisibleWindow = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeGroupVisibleWindow(groupKey, listener),
      [virtualState, groupKey],
    ),
    useCallback(
      () => (virtualState === null ? undefined : virtualState.getGroupVisibleWindow(groupKey)),
      [virtualState, groupKey],
    ),
    () => undefined,
  );
  const visibleWindow = virtualState !== null ? hoistedVisibleWindow : localVisibleWindow;
  const searchMemberKey = useSyncExternalStore(
    useCallback(
      (listener) => virtualState?.subscribeSearchReveal(listener) ?? NOOP_SUBSCRIBE(),
      [virtualState],
    ),
    useCallback(() => {
      const reveal = virtualState?.getSearchReveal();
      return reveal?.groupKey === groupKey ? reveal.groupMemberKey : undefined;
    }, [groupKey, virtualState]),
    () => undefined,
  );
  // Reveal a hit outside the normal chunk without changing the user's saved window.
  const searchWindow = useMemo(
    () =>
      members === undefined || searchMemberKey === undefined
        ? undefined
        : computeExpandedGroupVisibleWindowForReveal(
            members,
            searchMemberKey,
            visibleWindow,
            closed,
          ),
    [closed, members, searchMemberKey, visibleWindow],
  );
  const setVisibleWindow = useCallback(
    (next: GroupVisibleWindowState | undefined) => {
      if (virtualState !== null) {
        virtualState.setGroupVisibleWindow(groupKey, next);
      } else {
        setLocalVisibleWindowState({ groupKey, window: next });
      }
    },
    [groupKey, virtualState],
  );

  const open = virtualState !== null ? hoistedOpen : localDisclosure.expanded;
  const setOpen = useCallback(
    (next: boolean) => {
      if (next) {
        if (members !== undefined) {
          if (virtualState !== null) {
            if (virtualState.getGroupVisibleWindow(groupKey) === undefined) {
              virtualState.setGroupVisibleWindow(
                groupKey,
                createGroupVisibleWindow(members, closed),
              );
            }
          } else {
            setLocalVisibleWindowState((prev) =>
              prev.groupKey === groupKey && prev.window !== undefined
                ? prev
                : { groupKey, window: createGroupVisibleWindow(members, closed) },
            );
          }
        }
      } else if (virtualState !== null) {
        virtualState.clearGroupVisibleWindow(groupKey);
      } else {
        setLocalVisibleWindowState({ groupKey, window: undefined });
      }
      if (virtualState !== null) {
        virtualState.setGroupOpen(groupKey, next);
      } else {
        localDisclosure.setExpanded(next);
      }
    },
    [closed, groupKey, localDisclosure, members, virtualState],
  );

  const firstKey = members?.[0]?.key ?? "";
  const presentation = props.useChatNodeProcess(firstKey);
  const turnLocation = props.useChatNode(firstKey, (node) => {
    const location = node?.location;
    return location?.kind === "turn" || location?.kind === "step" ? location.turn : undefined;
  });
  const grouped = props.usePresentation(
    (policy) =>
      policy.stepGrouping === "collapsed" ||
      (policy.stepGrouping === "history" && turnLocation?.status !== "open"),
  );
  const alwaysOpen = presentation?.alwaysOpen === true;
  const spec = presentation?.spec;
  const selectStored = useCallback(
    (state: Readonly<ChatStoreState>) =>
      turn === undefined ? undefined : storedTurnProcessEntry(state, turn),
    [turn],
  );
  const stored = props.useStore(selectStored);
  const outerHidden = computeGroupOuterHidden(
    presentation,
    stored,
    foldCompleted,
    searchTurnForcedOpen,
  );
  const revealOuter = useCallback(() => {
    if (spec !== undefined && !alwaysOpen) {
      props.actions.setTurnProcessOpen(spec.turn, spec.answerStep ?? 0, true);
    }
  }, [props.actions, spec, alwaysOpen]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  useNearViewport(rootRef, members !== undefined && !outerHidden);

  const isSubagentGroup = groupKind === "subagent";
  const shouldMountMembers = !grouped || open;
  const prevShouldMountRef = useRef(shouldMountMembers);
  const containsRevealTarget =
    props.revealNodeKey !== undefined &&
    members !== undefined &&
    members.some((member) => member.key === props.revealNodeKey);

  // Lock initial visible window when mounting expanded (or opened externally) and clear on collapse.
  useLayoutEffect(() => {
    const wasMounted = prevShouldMountRef.current;
    prevShouldMountRef.current = shouldMountMembers;
    if (isSubagentGroup || members === undefined || outerHidden) return;
    if (shouldMountMembers) {
      if (visibleWindow === undefined) {
        setVisibleWindow(createGroupVisibleWindow(members, closed));
      } else if (
        visibleWindow.anchor === "tail" &&
        visibleWindow.pinnedStartKey === undefined &&
        members.length > 0
      ) {
        const firstMountedKey =
          members[Math.max(0, members.length - visibleWindow.visibleCount)]?.key;
        if (firstMountedKey !== undefined) {
          setVisibleWindow({ ...visibleWindow, pinnedStartKey: firstMountedKey });
        }
      }
    } else if (wasMounted && visibleWindow !== undefined) {
      setVisibleWindow(undefined);
    }
  }, [
    closed,
    isSubagentGroup,
    members,
    outerHidden,
    setVisibleWindow,
    shouldMountMembers,
    visibleWindow,
  ]);

  useLayoutEffect(() => {
    if (!containsRevealTarget || members === undefined) return;
    if (outerHidden) revealOuter();
    const baseWindow = visibleWindow ?? createGroupVisibleWindow(members, closed);
    if (grouped && !open) setOpen(true);
    if (!isSubagentGroup) {
      const expanded = computeExpandedGroupVisibleWindowForReveal(
        members,
        props.revealNodeKey,
        baseWindow,
        closed,
      );
      if (expanded !== null) {
        setVisibleWindow(expanded);
      } else if (visibleWindow === undefined) {
        setVisibleWindow(baseWindow);
      }
    }
  }, [
    closed,
    containsRevealTarget,
    grouped,
    isSubagentGroup,
    members,
    open,
    outerHidden,
    props.revealNodeKey,
    revealOuter,
    setOpen,
    setVisibleWindow,
    visibleWindow,
  ]);

  useEffect(() => {
    if (!outerHidden || virtualState?.isGroupSearchRevealed(groupKey)) return;
    if (open) setOpen(false);
    else if (visibleWindow !== undefined) setVisibleWindow(undefined);
  }, [groupKey, outerHidden, open, setOpen, setVisibleWindow, virtualState, visibleWindow]);

  const chatFocus = useChatRunningFocus();
  const isSubagentGroupFocus =
    isSubagentGroup &&
    chatFocus !== null &&
    chatFocus.focus.kind === "group" &&
    chatFocus.focus.groupKey === groupKey;
  const subagentRowFocus = useMemo(
    () =>
      chatFocus === null
        ? null
        : isSubagentGroupFocus
          ? { shimmer: true, trailingMeta: chatFocus.elapsedMeta }
          : SUPPRESSED_ROW_RUNNING_FOCUS,
    [chatFocus, isSubagentGroupFocus],
  );

  if (members === undefined || outerHidden) return null;
  return (
    <div
      ref={rootRef}
      className={css.root}
      data-chat-group-key={groupKey}
      data-chat-flow-key={groupKey}
      data-chat-anchor-key={`group:${groupKey}`}
      data-chat-turn={turn}
      data-step-process
      data-subagent-group={isSubagentGroup || undefined}
      data-group-expanded-mode={(!grouped && !isSubagentGroup) || undefined}
    >
      {isSubagentGroup ? (
        <>
          <RowRunningFocusProvider value={subagentRowFocus}>
            {props.renderSlot(
              "conversation.chat.subagentGroup",
              {
                groupKey,
                turn: turn ?? 0,
                closed: closed === true,
                revision,
                members,
                nodeStore: props.nodeStore,
                open,
                setOpen,
              },
              {
                fallback: <GroupMembers {...props} members={members} />,
              },
            )}
          </RowRunningFocusProvider>
          {isSubagentGroupFocus ? chatFocus.heartbeatNote : null}
        </>
      ) : (
        <ChatGroupBody
          {...props}
          groupKey={groupKey}
          useChatGroup={useChatGroup}
          members={members}
          closed={closed}
          grouped={grouped}
          open={open}
          setOpen={setOpen}
          visibleWindow={searchWindow ?? visibleWindow}
          setVisibleWindow={setVisibleWindow}
        />
      )}
    </div>
  );
});

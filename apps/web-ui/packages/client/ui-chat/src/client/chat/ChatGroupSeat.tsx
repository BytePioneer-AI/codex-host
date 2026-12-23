/** Stable process container; display policy changes visibility, never member parents. */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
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
  TextShimmer,
  focusWithoutRing,
  pointerModality,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupKey, NodeReference } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ProcessActivity } from "../contract/process-groups.ts";
import type { ChatStoreState } from "../contract/store.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { storedTurnProcessEntry } from "../stores.ts";
import { computeGroupOuterHidden } from "./chat-row-visibility.ts";
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { useNearViewport } from "./near-viewport.ts";
import { chatRenderKey } from "./render-entry.ts";
import { processTitle } from "./step-process.ts";
import { useDisclosure } from "./use-disclosure.ts";
import { useProcessScroll } from "./use-process-scroll.ts";
import { useChatVirtualState } from "./virtual-state-context.tsx";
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

type ProcessTitleActivity = ProcessActivity | "thinking";

interface LiveProcessTitle {
  readonly activity: ProcessTitleActivity;
  readonly detail: string;
  readonly preparing: boolean;
}

const PROCESS_ICONS: Record<ProcessTitleActivity, ReactNode> = {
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
}: {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly usePresentation: ChatViewSlotProps["usePresentation"];
  readonly t: ChatViewSlotProps["t"];
  readonly open: boolean;
  readonly bodyId: string;
  readonly toggle: () => void;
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
          {PROCESS_ICONS[activity]}
        </span>
        <span className={css.chevron} data-step-process-chevron>
          {open ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
        </span>
      </span>
      <TextShimmer active={!data.closed}>
        <TextShimmer className={css.label}>{title}</TextShimmer>
      </TextShimmer>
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
  ...props
}: SeatProps & {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly members: readonly NodeReference[];
  readonly closed: boolean | undefined;
  readonly grouped: boolean;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const { edges, events, initialize } = useProcessScroll(bodyRef, contentRef, open, grouped);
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
        />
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
          <div ref={contentRef} className={css.content} data-step-process-content data-chat-flow="">
            <GroupMembers {...props} members={members} />
          </div>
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
  const searchForcedTurnOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null || turn === undefined
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeTurnSearchReveal(turn, listener),
      [virtualState, turn],
    ),
    useCallback(
      () => virtualState !== null && turn !== undefined && virtualState.isTurnSearchRevealed(turn),
      [virtualState, turn],
    ),
    () => false,
  );
  const open = virtualState !== null ? hoistedOpen : localDisclosure.expanded;
  const setOpen = useCallback(
    (next: boolean) => {
      if (virtualState !== null) {
        virtualState.setGroupOpen(groupKey, next);
      } else {
        localDisclosure.setExpanded(next);
      }
    },
    [groupKey, localDisclosure, virtualState],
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
    searchForcedTurnOpen,
  );
  const revealOuter = useCallback(() => {
    if (spec !== undefined && !alwaysOpen) {
      props.actions.setTurnProcessOpen(spec.turn, spec.answerStep ?? 0, true);
    }
  }, [props.actions, spec, alwaysOpen]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  useNearViewport(rootRef, members !== undefined && !outerHidden);

  const containsRevealTarget =
    props.revealNodeKey !== undefined &&
    members !== undefined &&
    members.some((member) => member.key === props.revealNodeKey);

  useLayoutEffect(() => {
    if (!containsRevealTarget) return;
    if (outerHidden) revealOuter();
    if (grouped && !open) setOpen(true);
  }, [containsRevealTarget, grouped, open, outerHidden, revealOuter, setOpen]);

  useEffect(() => {
    const manualOpen =
      virtualState === null ? localDisclosure.expanded : virtualState.isGroupOpen(groupKey);
    if (outerHidden && manualOpen) setOpen(false);
  }, [groupKey, localDisclosure.expanded, outerHidden, setOpen, virtualState]);

  if (members === undefined || outerHidden) return null;
  const isSubagentGroup = groupKind === "subagent";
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
        props.renderSlot(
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
        )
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
        />
      )}
    </div>
  );
});

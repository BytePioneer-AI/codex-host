/** Stable process container; display policy changes visibility, never member parents. */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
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
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { useNearViewport } from "./near-viewport.ts";
import { chatRenderKey } from "./render-entry.ts";
import { processTitle } from "./step-process.ts";
import {
  isSearchableHiddenSupported,
  useDeferredSearchableMount,
  useSearchableHidden,
} from "./searchable-hidden.ts";
import { useDisclosure } from "./use-disclosure.ts";
import { useProcessScroll } from "./use-process-scroll.ts";
import css from "./ChatGroupSeat.module.css";

type SeatProps = Omit<
  ComponentProps<typeof ChatNodeSeat>,
  "nodeKey" | "groupPart" | "hiddenByAncestor" | "deferParentHydrated"
>;
type ChatGroupSeatProps = SeatProps & {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
};
const PROCESS_TITLE_MINIMUM_MS = 150;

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
  hiddenByAncestor,
  hydrateFirstMemberWithParent,
  ...props
}: SeatProps & {
  readonly members: readonly NodeReference[];
  readonly hiddenByAncestor?: boolean | undefined;
  readonly hydrateFirstMemberWithParent?: boolean | undefined;
}) {
  return members.map((member, index) => (
    <ChatNodeSeat
      {...props}
      key={chatRenderKey(member)}
      nodeKey={member.key}
      hiddenByAncestor={hiddenByAncestor}
      deferParentHydrated={hydrateFirstMemberWithParent === true && index === 0}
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

/** Mounted interior of a process group; owns body hidden/scroll refs so remounts rebind cleanly. */
const ChatGroupBody = memo(function ChatGroupBody({
  groupKey,
  useChatGroup,
  members,
  closed,
  grouped,
  outerHidden,
  outerHydrated,
  open,
  setOpen,
  ...props
}: SeatProps & {
  readonly groupKey: GroupKey;
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly members: readonly NodeReference[];
  readonly closed: boolean | undefined;
  readonly grouped: boolean;
  readonly outerHidden: boolean;
  readonly outerHydrated?: boolean | undefined;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}) {
  const [everOpened, setEverOpened] = useState(open);
  if (open && !everOpened) {
    setEverOpened(true);
  }
  const searchableHidden = isSearchableHiddenSupported();
  const reveal = useCallback(() => {
    setOpen(true);
  }, [setOpen]);
  const bodyRef = useSearchableHidden(grouped && !open, reveal);
  const searchableReady = useDeferredSearchableMount(
    grouped && !open,
    bodyRef,
    outerHydrated === true,
  );
  const desiredMounted = !outerHidden && (!grouped || open || everOpened);
  const [mountedWhileVisible, setMountedWhileVisible] = useState(desiredMounted);
  if (desiredMounted && !mountedWhileVisible) {
    setMountedWhileVisible(true);
  }
  const shouldMountMembers = desiredMounted || searchableReady || mountedWhileVisible;
  const membersHiddenByAncestor = outerHidden || (grouped && !open);
  const hydrateFirstMemberWithParent =
    membersHiddenByAncestor && (outerHydrated === true || (grouped && !open && searchableReady));
  useLayoutEffect(() => {
    if (desiredMounted || !mountedWhileVisible || searchableHidden) return;
    const element = bodyRef.current;
    if (element === null || !element.contains(element.ownerDocument.activeElement)) {
      setMountedWhileVisible(false);
      return;
    }
    const handleFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || !element.contains(next)) {
        setMountedWhileVisible(false);
      }
    };
    element.addEventListener("focusout", handleFocusOut);
    return () => {
      element.removeEventListener("focusout", handleFocusOut);
    };
  }, [bodyRef, desiredMounted, mountedWhileVisible, searchableHidden]);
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
        className={classes.join(" ")}
        data-step-process-body
        data-scroll-up={edges.canScrollUp || undefined}
        data-scroll-down={edges.canScrollDown || undefined}
        {...events}
      >
        {shouldMountMembers ? (
          <div ref={contentRef} className={css.content} data-step-process-content data-chat-flow="">
            <GroupMembers
              {...props}
              members={members}
              hiddenByAncestor={membersHiddenByAncestor}
              hydrateFirstMemberWithParent={hydrateFirstMemberWithParent}
            />
          </div>
        ) : null}
      </div>
    </>
  );
});

/** Render a process group with local disclosure and the existing outer-Turn visibility. */
export const ChatGroupSeat = memo(function ChatGroupSeat({
  groupKey,
  useChatGroup,
  ...props
}: ChatGroupSeatProps) {
  const members = useChatGroup(groupKey, (group) => group?.members);
  const turn = useChatGroup(groupKey, (group) => group?.data.turn);
  const closed = useChatGroup(groupKey, (group) => group?.data.closed);
  const groupKind = useChatGroup(groupKey, (group) => group?.data.groupKind);
  const revision = useChatGroup(groupKey, (group) => group?.data.revision ?? 0);
  const foldCompleted = props.usePresentation((policy) => policy.foldCompletedTurns);
  const { expanded: open, setExpanded: setOpen } = useDisclosure();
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
  const reason = turnLocation?.end?.data.reason.kind;
  const alwaysOpen =
    presentation?.turnClosed === false ||
    presentation?.hasInterleavedInput === true ||
    turnLocation?.end?.data.finalAssistantStep === null ||
    reason === "aborted" ||
    reason === "error";
  const spec = presentation?.spec;
  const selectStored = useCallback(
    (state: Readonly<ChatStoreState>) =>
      turn === undefined ? undefined : storedTurnProcessEntry(state, turn),
    [turn],
  );
  const stored = props.useStore(selectStored);
  const outerHidden =
    foldCompleted &&
    presentation?.turnClosed === true &&
    spec !== undefined &&
    !alwaysOpen &&
    stored?.answerStep !== (spec.answerStep ?? 0);
  const revealOuter = useCallback(() => {
    if (spec !== undefined && !alwaysOpen)
      props.actions.setTurnProcessOpen(spec.turn, spec.answerStep ?? 0, true);
  }, [props.actions, spec, alwaysOpen]);
  const rootRef = useSearchableHidden(outerHidden, revealOuter);
  const searchableHidden = isSearchableHiddenSupported();
  const outerSearchableReady = useDeferredSearchableMount(outerHidden, rootRef);
  const [bodyMountedWhileVisible, setBodyMountedWhileVisible] = useState(!outerHidden);
  if (!outerHidden && !bodyMountedWhileVisible) {
    setBodyMountedWhileVisible(true);
  }
  useNearViewport(rootRef, members !== undefined && !outerHidden);
  const containsRevealTarget =
    props.revealNodeKey !== undefined &&
    members !== undefined &&
    members.some((member) => member.key === props.revealNodeKey);
  const shouldMountBody =
    !outerHidden || containsRevealTarget || outerSearchableReady || bodyMountedWhileVisible;
  useLayoutEffect(() => {
    if (!containsRevealTarget) return;
    if (outerHidden) revealOuter();
    if (grouped && !open) setOpen(true);
  }, [containsRevealTarget, grouped, open, outerHidden, revealOuter, setOpen]);
  useLayoutEffect(() => {
    if (!outerHidden || !bodyMountedWhileVisible || searchableHidden) return;
    const element = rootRef.current;
    if (element === null || !element.contains(element.ownerDocument.activeElement)) {
      setBodyMountedWhileVisible(false);
      return;
    }
    const handleFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget;
      if (!(next instanceof Node) || !element.contains(next)) {
        setBodyMountedWhileVisible(false);
      }
    };
    element.addEventListener("focusout", handleFocusOut);
    return () => {
      element.removeEventListener("focusout", handleFocusOut);
    };
  }, [bodyMountedWhileVisible, outerHidden, rootRef, searchableHidden]);
  useEffect(() => {
    if (outerHidden && rootRef.current?.hasAttribute("hidden")) setOpen(false);
  }, [outerHidden, rootRef, setOpen]);
  if (members === undefined) return null;
  const isSubagentGroup = groupKind === "subagent";
  return (
    <div
      ref={rootRef}
      className={css.root}
      data-chat-group-key={groupKey}
      data-chat-flow-key={groupKey}
      data-chat-anchor-key={`group:${groupKey}`}
      data-chat-turn={turn}
      data-chat-paging-anchor={(grouped && !open) || undefined}
      data-step-process
      data-subagent-group={isSubagentGroup || undefined}
      data-group-expanded-mode={(!grouped && !isSubagentGroup) || undefined}
    >
      {shouldMountBody ? (
        isSubagentGroup ? (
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
              fallback: (
                <GroupMembers
                  {...props}
                  members={members}
                  hiddenByAncestor={outerHidden}
                  hydrateFirstMemberWithParent={outerHidden && outerSearchableReady}
                />
              ),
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
            outerHidden={outerHidden}
            outerHydrated={outerHidden && outerSearchableReady}
            open={open}
            setOpen={setOpen}
          />
        )
      ) : null}
    </div>
  );
});

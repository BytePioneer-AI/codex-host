import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  JsonBlock,
  RowRunningFocusProvider,
  SUPPRESSED_ROW_RUNNING_FOCUS,
  useRowRunningFocus,
  type RowRunningFocusValue,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  ConversationLocationDataStore,
  ConversationTurnDataMap,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {
  ChatNodeHookContext,
  ChatNodeOwnerProps,
  ChatViewSlotProps,
  UsePresentation,
} from "../contract/slots.ts";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import { storedTurnProcessEntry } from "../stores.ts";
import { computeNodeProcessState, messageIdOfNode } from "./chat-row-visibility.ts";
import { useNearViewport } from "./near-viewport.ts";
import { useChatRunningFocus } from "./running-focus-context.tsx";
import { useTurnAnnotations } from "./turn-annotations.ts";
import { useChatVirtualState } from "./virtual-state-context.tsx";
import css from "./ChatView.module.css";

const NOOP_SUBSCRIBE = (): (() => void) => () => {};

interface ChatNodeSeatProps extends Omit<ChatNodeOwnerProps, "responseAnnotations"> {
  readonly nodeKey: string;
  /** Optional node key targeted by an active response-annotation jump so folded process seats auto-expand. */
  readonly revealNodeKey?: string | undefined;
  /** Explicit actions reveal mode supplied by the virtual row model (`"hover"` for earlier user rows). */
  readonly actionsReveal?: "hover" | undefined;
  /** A replaced Builder must rebind keyed hooks even when references and keys survive. */
  readonly nodeStore: ChatNodeStore;
  readonly useChatNode: ChatViewSlotProps["useChatNode"];
  readonly useChatNodeProcess: ChatViewSlotProps["useChatNodeProcess"];
  readonly usePresentation: UsePresentation;
  readonly useStore: ChatViewSlotProps["useStore"];
  readonly actions: ChatViewSlotProps["actions"];
  readonly renderSlot: ChatViewSlotProps["renderSlot"];
  readonly t: ChatViewSlotProps["t"];
}

type RoutedChatNodeOwner = {
  [Kind in ChatNode["kind"]]: ChatNodeOwnerProps & { readonly node: ChatNode<Kind> };
}[ChatNode["kind"]];

function turnDataOf(
  node: ChatNode | undefined,
): ConversationLocationDataStore<ConversationTurnDataMap> | undefined {
  const location = node?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn.data : undefined;
}

function turnOf(node: ChatNode | undefined): number | undefined {
  const location = node?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn.turn : undefined;
}

const CHAT_NODE_SLOT_NAME = "conversation.chat.node";
const CHAT_EMPTY_ATTRIBUTE = "data-chat-empty";

function seatSlotOf(wrapper: Element): Element | null {
  for (let child = wrapper.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child.getAttribute("data-slot") === CHAT_NODE_SLOT_NAME) return child;
  }
  return null;
}

function isElementEmpty(element: Element): boolean {
  for (let node = element.firstChild; node !== null; node = node.nextSibling) {
    if (node.nodeType === Node.ELEMENT_NODE) return false;
    if (
      (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) &&
      (node.nodeValue?.length ?? 0) > 0
    ) {
      return false;
    }
  }
  return true;
}

function syncSeatEmptyAttribute(wrapper: HTMLElement, slot: Element | null): void {
  const empty = slot !== null && isElementEmpty(slot);
  if (empty) {
    if (!wrapper.hasAttribute(CHAT_EMPTY_ATTRIBUTE)) {
      wrapper.setAttribute(CHAT_EMPTY_ATTRIBUTE, "");
    }
  } else if (wrapper.hasAttribute(CHAT_EMPTY_ATTRIBUTE)) {
    wrapper.removeAttribute(CHAT_EMPTY_ATTRIBUTE);
  }
}

/**
 * Subscribe, apply Turn-process visibility, and dispatch one stable Context key.
 * Policy reads select this seat's own conclusion, so a mode change re-renders
 * only seats whose visibility actually changes.
 */
export const ChatNodeSeat = memo(function ChatNodeSeat({
  nodeKey,
  revealNodeKey,
  actionsReveal,
  readOnly,
  groupPart,
  nodeStore,
  useChatNode,
  useChatNodeProcess,
  usePresentation,
  cwd,
  openFile,
  openSkill,
  inspectCall,
  forkAt,
  messageFork,
  handoffAt,
  bringToMain,
  loadTurnDiffs,
  messageEditing,
  messageRewind,
  loadImage,
  renderMessageImages,
  fileMentions,
  useStore,
  actions,
  renderSlot,
  t,
}: ChatNodeSeatProps) {
  const virtualState = useChatVirtualState();
  const node = useChatNode(nodeKey);
  const routedNode = node as ChatNode | undefined;
  const turn = turnOf(routedNode);
  const processPresentation = useChatNodeProcess(nodeKey);
  const processSpec = processPresentation?.spec;
  const specTurn = processSpec?.turn;
  const storedEntry = useStore((state) =>
    processSpec === undefined ? undefined : storedTurnProcessEntry(state, processSpec.turn),
  );
  const foldCompleted = usePresentation((policy) => policy.foldCompletedTurns);
  const searchForcedOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null || specTurn === undefined
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeTurnSearchReveal(specTurn, listener),
      [virtualState, specTurn],
    ),
    useCallback(
      () => virtualState !== null && virtualState.isTurnSearchRevealed(specTurn),
      [virtualState, specTurn],
    ),
    () => false,
  );
  const processState = computeNodeProcessState(
    routedNode,
    processPresentation,
    storedEntry,
    foldCompleted,
    groupPart,
    searchForcedOpen,
  );
  const { alwaysOpen, processOpen, foldable, compactAnswer, processMember, processHidden } =
    processState;
  const setOpen = useCallback(
    (open: boolean) => {
      if (processSpec !== undefined && !alwaysOpen) {
        if (!open && virtualState !== null) {
          virtualState.clearSearchRevealTurn(processSpec.turn);
        }
        actions.setTurnProcessOpen(processSpec.turn, processSpec.answerStep ?? 0, open);
      }
    },
    [actions, processSpec, alwaysOpen, virtualState],
  );
  const turnProcess = useMemo(
    () =>
      processSpec === undefined
        ? undefined
        : {
            spec: processSpec,
            foldable: foldable && !alwaysOpen,
            hasContent:
              processPresentation?.hasExternalProcess === true || processSpec.inlineReasoning,
            open: processOpen,
            setOpen,
          },
    [
      foldable,
      alwaysOpen,
      processOpen,
      processSpec,
      processPresentation?.hasExternalProcess,
      setOpen,
    ],
  );

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (revealNodeKey === nodeKey && foldable && !processOpen) {
      setOpen(true);
    }
  }, [foldable, nodeKey, processOpen, revealNodeKey, setOpen]);

  useNearViewport(wrapperRef, routedNode !== undefined && !processHidden);

  const flowKey =
    routedNode === undefined
      ? undefined
      : groupPart === undefined || groupPart === "response"
        ? routedNode.key
        : JSON.stringify([routedNode.key, groupPart]);
  const hasRow = routedNode !== undefined && flowKey !== undefined && !processHidden;

  // Keep empty slot wrappers collapsed in direct-flow layouts (Side Chat / group bodies).
  useLayoutEffect(() => {
    const element = wrapperRef.current;
    if (element === null || !hasRow) return;
    const slot = seatSlotOf(element);
    syncSeatEmptyAttribute(element, slot);
    if (slot === null || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      syncSeatEmptyAttribute(element, slot);
    });
    observer.observe(slot, { childList: true });
    return () => {
      observer.disconnect();
    };
  }, [hasRow, flowKey]);

  const [disclosureReset] = useState(() => createSnapshotStore(0));
  const responseAnnotations = useTurnAnnotations(nodeStore, turn);
  const turnData = turnDataOf(routedNode);
  const hookContext = useMemo<ChatNodeHookContext>(
    () => ({ turnData, disclosureReset }),
    [turnData, disclosureReset],
  );

  const owner = useMemo<ChatNodeOwnerProps | null>(
    () =>
      node === undefined
        ? null
        : {
            ...(readOnly === undefined ? {} : { readOnly }),
            ...(groupPart === undefined ? {} : { groupPart }),
            cwd,
            openFile,
            openSkill,
            inspectCall,
            forkAt,
            messageFork,
            handoffAt,
            bringToMain,
            loadTurnDiffs,
            messageEditing,
            messageRewind,
            loadImage,
            renderMessageImages,
            fileMentions,
            turnProcess,
            responseAnnotations,
          },
    [
      node,
      readOnly,
      groupPart,
      cwd,
      openFile,
      openSkill,
      inspectCall,
      forkAt,
      messageFork,
      handoffAt,
      bringToMain,
      loadTurnDiffs,
      messageEditing,
      messageRewind,
      loadImage,
      renderMessageImages,
      fileMentions,
      turnProcess,
      responseAnnotations,
    ],
  );

  const chatFocus = useChatRunningFocus();
  const inheritedFocus = useRowRunningFocus();
  const isNodeFocus =
    inheritedFocus === null &&
    chatFocus !== null &&
    routedNode !== undefined &&
    chatFocus.focus.kind === "node" &&
    chatFocus.focus.nodeKey === routedNode.key &&
    (chatFocus.focus.groupPart === undefined || chatFocus.focus.groupPart === groupPart);
  const attachElapsed =
    isNodeFocus &&
    chatFocus.focus.kind === "node" &&
    chatFocus.focus.nodeKind !== "model-retry" &&
    chatFocus.focus.nodeKind !== "ui-card";
  const rowFocus = useMemo<RowRunningFocusValue | null>(() => {
    if (inheritedFocus !== null) return inheritedFocus;
    if (chatFocus === null) return null;
    if (!isNodeFocus) return SUPPRESSED_ROW_RUNNING_FOCUS;
    return {
      shimmer: true,
      ...(attachElapsed ? { trailingMeta: chatFocus.elapsedMeta } : {}),
      ...(chatFocus.focus.kind === "node" && chatFocus.focus.callId !== undefined
        ? { focusCallId: chatFocus.focus.callId }
        : {}),
    };
  }, [attachElapsed, chatFocus, inheritedFocus, isNodeFocus]);

  if (routedNode === undefined || owner === null || flowKey === undefined || processHidden) {
    return null;
  }

  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner;
  const messageId = messageIdOfNode(routedNode);
  const slotContent = renderSlot("conversation.chat.node", routedOwner, {
    entryKey: routedNode.kind,
    hookContext,
    fallback: (
      <JsonBlock
        label={t("message.unknownSurface", { type: routedNode.kind })}
        payload={routedNode.data}
        truncatedLabel={(total) => t("json.truncated", { total })}
      />
    ),
  });

  return (
    <div
      ref={wrapperRef}
      className={css.flowItem}
      data-chat-anchor-key={flowKey}
      data-chat-flow-key={flowKey}
      data-chat-node-key={routedNode.key}
      data-chat-seq={routedNode.anchorSeq}
      data-message-id={messageId}
      data-chat-group-part={groupPart}
      data-chat-flow-kind={routedNode.kind}
      data-chat-turn={turn}
      data-actions-reveal={actionsReveal}
      data-turn-process-member={processMember || undefined}
      data-turn-process-answer={compactAnswer || undefined}
    >
      {rowFocus === null ? (
        slotContent
      ) : (
        <RowRunningFocusProvider value={rowFocus}>{slotContent}</RowRunningFocusProvider>
      )}
      {isNodeFocus ? chatFocus.heartbeatNote : null}
    </div>
  );
});

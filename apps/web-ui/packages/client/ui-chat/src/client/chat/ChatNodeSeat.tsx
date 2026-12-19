import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { JsonBlock } from "@deepseek-ai/dsh-client-ui-primitives";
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
import {
  TURN_PROCESS_INDEPENDENT_KINDS,
  isIndependentProcessTool,
} from "../contract/turn-process.ts";
import { storedTurnProcessEntry } from "../stores.ts";
import { useNearViewport } from "./near-viewport.ts";
import {
  isSearchableHiddenSupported,
  useDeferredSearchableMount,
  useSearchableHidden,
} from "./searchable-hidden.ts";
import { useTurnAnnotations } from "./turn-annotations.ts";
import { syncFirstVisibleColumnChild } from "./use-chat-viewport.ts";
import css from "./ChatView.module.css";

interface ChatNodeSeatProps extends Omit<ChatNodeOwnerProps, "responseAnnotations"> {
  readonly nodeKey: string;
  /** Optional node key targeted by an active response-annotation jump so folded process seats auto-expand. */
  readonly revealNodeKey?: string | undefined;
  /** True when an ancestor collapsed group currently hides this member from view. */
  readonly hiddenByAncestor?: boolean | undefined;
  /** True only for a single lead member piggybacking on a freshly idle-hydrated parent group. */
  readonly deferParentHydrated?: boolean | undefined;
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

/** File diffs and compaction stay visible; ordinary tools fold into work details. */
function isIndependentProcessToolNode(node: ChatNode | undefined): boolean {
  return node?.kind === "tool-call" && isIndependentProcessTool(node.data.root.name);
}

const CHAT_NODE_SLOT_NAME = "conversation.chat.node";
const CHAT_EMPTY_ATTRIBUTE = "data-chat-empty";
const SEAT_OBSERVER_COMPACT_MIN_OBSERVED = 128;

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

function syncSeatEmptyAttribute(
  wrapper: HTMLElement,
  slot: Element | null,
  forceSyncFirstVisible = false,
): void {
  const empty = slot !== null && isElementEmpty(slot);
  let changed = false;
  if (empty) {
    if (!wrapper.hasAttribute(CHAT_EMPTY_ATTRIBUTE)) {
      wrapper.setAttribute(CHAT_EMPTY_ATTRIBUTE, "");
      changed = true;
    }
  } else if (wrapper.hasAttribute(CHAT_EMPTY_ATTRIBUTE)) {
    wrapper.removeAttribute(CHAT_EMPTY_ATTRIBUTE);
    changed = true;
  }
  if ((changed || forceSyncFirstVisible) && wrapper.parentElement?.hasAttribute("data-chat-flow")) {
    syncFirstVisibleColumnChild(wrapper.parentElement);
  }
}

interface SeatEmptyCoordinator {
  observe(wrapper: HTMLElement): void;
  unobserve(wrapper: HTMLElement): void;
}

const seatEmptyCoordinators = new WeakMap<Document, SeatEmptyCoordinator>();

/**
 * Share a single direct-child MutationObserver per document across all mounted
 * `ChatNodeSeat` shells so empty-slot tracking never spawns one observer per row
 * or runs synchronous DOM checks on unrelated React re-renders.
 */
function seatEmptyCoordinatorFor(doc: Document): SeatEmptyCoordinator | null {
  if (typeof MutationObserver === "undefined") return null;
  const existing = seatEmptyCoordinators.get(doc);
  if (existing !== undefined) return existing;

  const activeSeats = new Map<HTMLElement, Element | null>();
  const slotToWrapper = new WeakMap<Element, HTMLElement>();
  let observedNodes = new WeakSet<Node>();
  let observedCount = 0;
  let compactScheduled = false;

  const observeNode = (obs: MutationObserver, node: Node): void => {
    if (observedNodes.has(node)) return;
    obs.observe(node, { childList: true });
    observedNodes.add(node);
    observedCount += 1;
  };

  let observer!: MutationObserver;

  const processRecords = (records: readonly MutationRecord[]): void => {
    const dirtyWrappers = new Set<HTMLElement>();
    const wrapperChanged = new Set<HTMLElement>();
    for (const record of records) {
      const target = record.target;
      if (activeSeats.has(target as HTMLElement)) {
        const wrapper = target as HTMLElement;
        dirtyWrappers.add(wrapper);
        wrapperChanged.add(wrapper);
      } else if (target.nodeType === 1) {
        const wrapper = slotToWrapper.get(target as Element);
        if (wrapper !== undefined && activeSeats.has(wrapper)) {
          dirtyWrappers.add(wrapper);
        }
      }
    }
    for (const wrapper of dirtyWrappers) {
      let slot = activeSeats.get(wrapper) ?? null;
      let slotTransitioned = false;
      if (wrapperChanged.has(wrapper)) {
        const nextSlot = seatSlotOf(wrapper);
        if (nextSlot !== slot) {
          if (slot !== null) slotToWrapper.delete(slot);
          activeSeats.set(wrapper, nextSlot);
          if (nextSlot !== null) {
            slotToWrapper.set(nextSlot, wrapper);
            observeNode(observer, nextSlot);
          }
          slotTransitioned = (slot === null) !== (nextSlot === null);
          slot = nextSlot;
        }
      }
      syncSeatEmptyAttribute(wrapper, slot, slotTransitioned);
    }
  };

  observer = new MutationObserver(processRecords);

  const compact = (): void => {
    compactScheduled = false;
    if (activeSeats.size === 0) {
      observer.disconnect();
      observedNodes = new WeakSet<Node>();
      observedCount = 0;
      return;
    }
    if (observedCount <= Math.max(SEAT_OBSERVER_COMPACT_MIN_OBSERVED, activeSeats.size * 4)) {
      return;
    }
    const pending = observer.takeRecords();
    if (pending.length > 0) {
      processRecords(pending);
    }
    observer.disconnect();
    observedNodes = new WeakSet<Node>();
    observedCount = 0;
    for (const [wrapper, prevSlot] of activeSeats) {
      const nextSlot = seatSlotOf(wrapper);
      if (nextSlot !== prevSlot) {
        if (prevSlot !== null) slotToWrapper.delete(prevSlot);
        activeSeats.set(wrapper, nextSlot);
      }
      observeNode(observer, wrapper);
      if (nextSlot !== null) {
        slotToWrapper.set(nextSlot, wrapper);
        observeNode(observer, nextSlot);
      }
      syncSeatEmptyAttribute(wrapper, nextSlot);
    }
  };

  const scheduleCompact = (): void => {
    if (compactScheduled) return;
    compactScheduled = true;
    queueMicrotask(compact);
  };

  const coordinator: SeatEmptyCoordinator = {
    observe(wrapper) {
      const prevSlot = activeSeats.get(wrapper);
      const slot = seatSlotOf(wrapper);
      if (prevSlot !== undefined && prevSlot !== null && prevSlot !== slot) {
        slotToWrapper.delete(prevSlot);
      }
      activeSeats.set(wrapper, slot);
      observeNode(observer, wrapper);
      if (slot !== null) {
        slotToWrapper.set(slot, wrapper);
        observeNode(observer, slot);
      }
      // Always resync the column's first-visible marker when a deferred seat mounts its slot
      // so stale `data-chat-first-visible` marks on later siblings are cleared immediately.
      syncSeatEmptyAttribute(
        wrapper,
        slot,
        prevSlot === undefined || (prevSlot === null) !== (slot === null),
      );
    },
    unobserve(wrapper) {
      if (!activeSeats.has(wrapper)) return;
      const prevSlot = activeSeats.get(wrapper);
      if (prevSlot !== undefined && prevSlot !== null) {
        slotToWrapper.delete(prevSlot);
      }
      activeSeats.delete(wrapper);
      if (activeSeats.size === 0) {
        compactScheduled = false;
        observer.disconnect();
        observedNodes = new WeakSet<Node>();
        observedCount = 0;
      } else if (
        observedCount > Math.max(SEAT_OBSERVER_COMPACT_MIN_OBSERVED, activeSeats.size * 4)
      ) {
        scheduleCompact();
      }
    },
  };

  seatEmptyCoordinators.set(doc, coordinator);
  return coordinator;
}

/**
 * Subscribe, apply Turn-process visibility, and dispatch one stable Context key.
 * Policy reads select this seat's own conclusion, so a mode change re-renders
 * only seats whose visibility actually changes.
 */
export const ChatNodeSeat = memo(function ChatNodeSeat({
  nodeKey,
  revealNodeKey,
  hiddenByAncestor,
  deferParentHydrated,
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
  const node = useChatNode(nodeKey);
  const routedNode = node as ChatNode | undefined;
  const turn = turnOf(routedNode);
  const processPresentation = useChatNodeProcess(nodeKey);
  const processSpec = processPresentation?.spec;
  const storedEntry = useStore((state) =>
    processSpec === undefined ? undefined : storedTurnProcessEntry(state, processSpec.turn),
  );
  const processEntry =
    processSpec !== undefined && storedEntry?.answerStep === (processSpec.answerStep ?? 0)
      ? storedEntry
      : undefined;
  const liveProcess = processPresentation !== undefined && !processPresentation.turnClosed;
  const alwaysOpen = processPresentation?.alwaysOpen === true;
  const processOpen = alwaysOpen || processEntry !== undefined;
  const setOpen = useCallback(
    (open: boolean) => {
      if (processSpec !== undefined && !alwaysOpen) {
        actions.setTurnProcessOpen(processSpec.turn, processSpec.answerStep ?? 0, open);
      }
    },
    [actions, processSpec, alwaysOpen],
  );
  const foldCompleted = usePresentation((policy) => policy.foldCompletedTurns);
  // A loaded end makes a partial historical Turn eligible without its start.
  const processWindowReady =
    processSpec !== undefined &&
    processPresentation !== undefined &&
    foldCompleted &&
    processPresentation.turn === processSpec.turn &&
    (processPresentation.turnStarted || processPresentation.turnClosed);
  const answerResponse =
    routedNode !== undefined &&
    processWindowReady &&
    !liveProcess &&
    groupPart !== "reasoning" &&
    routedNode.kind === "assistant-step" &&
    processSpec.answerSteps.includes(routedNode.data.step);
  const lastAnswerResponse =
    answerResponse && routedNode !== undefined && routedNode.data.step === processSpec.answerStep;
  // Live rows retain their first-token anchor, not their later settlement seq.
  const processMember =
    routedNode !== undefined &&
    processWindowReady &&
    !answerResponse &&
    !TURN_PROCESS_INDEPENDENT_KINDS.has(routedNode.kind) &&
    !isIndependentProcessToolNode(routedNode) &&
    routedNode.anchorSeq >= processSpec.processStartSeq;
  const ownsDisclosure = routedNode?.kind === "turn-process" || lastAnswerResponse;
  const foldable =
    processWindowReady && (liveProcess || processMember || answerResponse || ownsDisclosure);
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
  const controllerInactive = routedNode?.kind === "turn-process" && foldCompleted && !foldable;
  const compactAnswer =
    lastAnswerResponse && foldable && processPresentation.compactAnswer && !processOpen;
  const processHidden = controllerInactive || (foldable && processMember && !processOpen);
  const searchableHidden = isSearchableHiddenSupported();
  const revealProcess = useCallback(() => {
    if (processMember) setOpen(true);
  }, [processMember, setOpen]);
  const wrapperRef = useSearchableHidden(processHidden, revealProcess);
  const deferredHidden = processHidden || (searchableHidden && hiddenByAncestor === true);
  const searchableReady = useDeferredSearchableMount(
    deferredHidden,
    wrapperRef,
    deferParentHydrated === true,
  );
  const [mountedWhileVisible, setMountedWhileVisible] = useState(!deferredHidden);
  if (!deferredHidden && !mountedWhileVisible) {
    setMountedWhileVisible(true);
  }
  const shouldRenderSlot = !deferredHidden || searchableReady || mountedWhileVisible;
  useLayoutEffect(() => {
    if (revealNodeKey === nodeKey && foldable && !processOpen) {
      setOpen(true);
      return;
    }
    if (processHidden && mountedWhileVisible && !searchableHidden) {
      const element = wrapperRef.current;
      if (element === null || !element.contains(element.ownerDocument.activeElement)) {
        setMountedWhileVisible(false);
      }
    }
  }, [
    foldable,
    mountedWhileVisible,
    nodeKey,
    processHidden,
    processOpen,
    revealNodeKey,
    searchableHidden,
    setOpen,
    wrapperRef,
  ]);
  useNearViewport(wrapperRef, node !== undefined && !processHidden);
  const flowKey =
    routedNode === undefined
      ? undefined
      : groupPart === undefined || groupPart === "response"
        ? routedNode.key
        : JSON.stringify([routedNode.key, groupPart]);
  const hasRow = routedNode !== undefined && flowKey !== undefined;
  const nodeKind = routedNode?.kind;
  // Reflect an empty direct `conversation.chat.node` slot onto the row shell so CSS
  // can collapse empty seats without `:has()` sibling selectors.
  useLayoutEffect(() => {
    const element = wrapperRef.current;
    if (element === null) return;
    if (!hasRow || !shouldRenderSlot) {
      if (element.hasAttribute(CHAT_EMPTY_ATTRIBUTE)) {
        element.removeAttribute(CHAT_EMPTY_ATTRIBUTE);
      }
      if (element.parentElement?.hasAttribute("data-chat-flow")) {
        syncFirstVisibleColumnChild(element.parentElement);
      }
      return;
    }
    const coordinator = seatEmptyCoordinatorFor(element.ownerDocument);
    if (coordinator === null) {
      syncSeatEmptyAttribute(element, seatSlotOf(element), true);
      return;
    }
    coordinator.observe(element);
    return () => {
      coordinator.unobserve(element);
    };
  }, [hasRow, shouldRenderSlot, flowKey, nodeKind, wrapperRef]);
  const [disclosureReset] = useState(() => createSnapshotStore(0));
  // A reply resolves its annotation citations against the message it answers.
  const responseAnnotations = useTurnAnnotations(nodeStore, turn);
  const turnData = turnDataOf(routedNode);
  const hookContext = useMemo<ChatNodeHookContext>(
    () => ({ turnData, disclosureReset }),
    [turnData, disclosureReset],
  );
  useEffect(() => {
    if (processMember && processHidden && wrapperRef.current?.hasAttribute("hidden")) {
      disclosureReset.set(disclosureReset.getSnapshot() + 1);
    }
  }, [processMember, processHidden, wrapperRef, disclosureReset]);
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
  if (routedNode === undefined || owner === null || flowKey === undefined) return null;
  // Runtime dispatch owns the correlation: every Node's discriminant is the
  // keyed-slot entry passed alongside that same Node. TypeScript does not
  // distribute an object containing a union into a union of objects itself.
  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner;
  const messageId =
    routedNode.kind === "user" || routedNode.kind === "steering"
      ? routedNode.id
      : routedNode.kind === "assistant-step"
        ? routedNode.data.finalNode?.messageId
        : undefined;
  return (
    <div
      ref={wrapperRef}
      className={css.flowItem}
      data-chat-anchor-key={flowKey}
      data-chat-flow-key={flowKey}
      data-chat-paging-anchor={routedNode.kind !== "turn-process" || undefined}
      data-chat-node-key={routedNode.key}
      data-message-id={messageId || undefined}
      data-chat-group-part={groupPart}
      data-chat-flow-kind={routedNode.kind}
      data-chat-turn={turn}
      data-turn-process-member={processMember || undefined}
      data-turn-process-hidden={processHidden || undefined}
      data-turn-process-answer={compactAnswer || undefined}
    >
      {shouldRenderSlot
        ? renderSlot("conversation.chat.node", routedOwner, {
            entryKey: routedNode.kind,
            hookContext,
            fallback: (
              <JsonBlock
                label={t("message.unknownSurface", { type: routedNode.kind })}
                payload={routedNode.data}
                truncatedLabel={(total) => t("json.truncated", { total })}
              />
            ),
          })
        : null}
    </div>
  );
});

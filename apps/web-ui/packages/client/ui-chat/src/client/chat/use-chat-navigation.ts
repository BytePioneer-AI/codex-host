/** Turn jumps and history-prepend anchoring, independent of DOM measurement. */
import { useLayoutEffect, useState } from "react";
import type { SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import type { TurnRailItem } from "./turn-rail-items.ts";
import type { ChatReading, ReadingSample } from "./use-chat-reading.ts";
import type { ChatViewport, ViewportLanding } from "./use-chat-viewport.ts";

/** History availability and loading operations for the committed Chat window. */
export interface ChatNavigationInput extends Pick<ChatViewSlotProps, "loadOlder" | "loadThrough"> {
  /** Only an authoritative window can admit history I/O. */
  readonly historyReady: boolean;
  readonly firstSeq: ChatNode["anchorSeq"] | null;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly olderFailed: boolean;
}

interface TurnJump {
  readonly turn: number;
  readonly seq: SessionSeq;
  phase: "loading" | "settled";
  landing: "pending" | "landed" | "interrupted";
  repageHead: ChatNavigationInput["firstSeq"];
}

const PREPEND_COOLDOWN_MS = 300;

/** Owns one replaceable turn jump and the anchor retained while history loads. */
export class ChatNavigation {
  private jump: TurnJump | null = null;
  private settleFrame: number | null = null;
  private prependCooldownFrame: number | null = null;
  private prependCooldownUntil = 0;
  private requestedHead: ChatNavigationInput["firstSeq"] | undefined;

  constructor(
    private readonly viewport: ChatViewport,
    private readonly reading: ChatReading,
    private input: ChatNavigationInput,
    private readonly onBusyTurn: (turn: number | null) => void,
  ) {}

  /**
   * Adopt committed history availability without starting a request.
   * @param input - history state from the latest committed render.
   */
  setInput(input: ChatNavigationInput): void {
    this.input = input;
  }

  /** Cancel navigation when opening a Chat view. */
  reset(): void {
    this.requestedHead = undefined;
    this.cancel();
  }

  /** Cancel local callbacks; late history completions cannot revive a task. */
  dispose(): void {
    this.clearTask();
  }

  /** Release the jump, paging anchor, and busy indicator without cancelling shared history I/O. */
  cancel(): void {
    this.clearTask();
    this.onBusyTurn(null);
  }

  private clearTask(): void {
    this.cancelFrame();
    this.cancelPrependCooldown();
    this.jump = null;
    this.viewport.stopPreserving();
  }

  /**
   * Replace the current jump with an explicit turn selection.
   * @param item - loaded anchor or unloaded turn to fetch before landing.
   */
  readonly navigateToTurn = (item: TurnRailItem): void => {
    if (item.anchor.kind === "loaded") {
      this.cancel();
      const landing = this.viewport.scrollToTurn(item.turn);
      if (landing === null) return;
      this.reading.acceptNavigation(landing);
      if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position);
      return;
    }
    if (!this.input.historyReady) return;
    this.cancel();
    this.viewport.beginPreserving();
    this.reading.pauseFollowing();
    const jump: TurnJump = {
      turn: item.turn,
      seq: item.anchor.seq,
      phase: "loading",
      landing: "pending",
      repageHead: null,
    };
    this.jump = jump;
    this.onBusyTurn(jump.turn);
    this.request(jump);
  };

  /** User scrolling, never startup/layout restoration, may request one page near
   * the top. Remember its boundary to prevent no-progress or in-flight loops.
   */
  readonly autoLoadEarlier = (): void => {
    if (
      this.jump !== null ||
      this.isPrependCooldownActive() ||
      this.input.olderFailed ||
      this.requestedHead === this.input.firstSeq
    )
      return;
    const scroll = this.viewport.readScroll();
    if (scroll === null || scroll.metrics.top > 240) return;
    this.loadEarlier();
  };

  /** Request one older page while retaining the current semantic position. */
  readonly loadEarlier = (): void => {
    if (!this.input.historyReady || !this.input.hasMore || this.input.loadingOlder) return;
    this.requestedHead = this.input.firstSeq;
    this.cancel();
    this.viewport.beginPaging();
    this.reading.pauseFollowing();
    this.input.loadOlder();
  };

  /**
   * Preserve reader ownership across pending history work.
   * @param sample - settled reader movement that can update or interrupt an anchor.
   */
  readerSampled(sample: ReadingSample): void {
    if (sample.movedByReader && this.jump?.landing === "landed") this.jump.landing = "interrupted";
    if (sample.followingTail) {
      this.viewport.stopPreserving();
    } else if (sample.movedByReader) {
      if (this.input.loadingOlder && this.jump === null) {
        if (!this.viewport.preserving) this.viewport.beginPreserving(sample.position);
      } else {
        this.viewport.stopPreserving();
      }
    }
  }

  /**
   * Preserve one paging anchor after a commit or a later size change, regardless of head identity.
   * @param historyPrepended - true when older history rows were just prepended above the current window.
   * @returns the resulting landing, or null if no anchor handled the layout change.
   */
  contentCommitted(historyPrepended = false): ViewportLanding | null {
    if (!this.viewport.preserving) return null;
    if (this.reading.pending && !historyPrepended) return null;
    const jump = this.landJump(false);
    if (jump !== null) return jump;
    const landing = this.viewport.preserve(historyPrepended);
    if (landing === null) return null;
    if (historyPrepended) this.startPrependCooldown();
    this.reading.preservePosition(landing);
    if (this.reading.followingTail) this.viewport.stopPreserving();
    return landing;
  }

  /** Retarget a still-loading page only after inner or outer reader scrolling ends. */
  readerSettled(): void {
    if (
      this.input.loadingOlder &&
      this.jump === null &&
      !this.viewport.preserving &&
      !this.reading.followingTail
    ) {
      this.viewport.beginPreserving();
    }
  }

  /** Land, retry, or complete the current jump against the committed window. */
  reconcile(): ViewportLanding | null {
    const jump = this.jump;
    if (!this.input.historyReady || jump === null || this.reading.pending) return null;
    if (jump.phase === "loading") {
      return jump.landing === "pending" ? this.landJump(false) : null;
    }
    if (this.input.loadingOlder) return null;
    if (jump.landing === "interrupted") {
      this.cancel();
      return null;
    }
    const landing = this.landJump(true);
    if (landing !== null) return landing;
    const uncovered = this.input.firstSeq === null || this.input.firstSeq > jump.seq;
    if (uncovered && this.input.hasMore && jump.repageHead !== this.input.firstSeq) {
      jump.repageHead = this.input.firstSeq;
      this.viewport.beginPreserving();
      this.request(jump);
      return null;
    }
    const fallback = this.viewport.scrollToTurnAtOrAfter(jump.turn);
    this.cancel();
    if (fallback !== null) this.reading.acceptNavigation(fallback);
    return fallback;
  }

  private landJump(settle: boolean): ViewportLanding | null {
    const jump = this.jump;
    if (jump === null || jump.landing === "interrupted") return null;
    const landing = this.viewport.scrollToTurn(jump.turn);
    if (landing === null) return null;
    this.reading.acceptNavigation(landing);
    if (settle) this.cancel();
    else {
      this.viewport.beginPreserving(landing.position);
      jump.landing = "landed";
    }
    return landing;
  }

  private request(jump: TurnJump): void {
    jump.phase = "loading";
    const settled = (): void => {
      if (this.jump !== jump) return;
      jump.phase = "settled";
      this.cancelFrame();
      if (typeof requestAnimationFrame !== "function") this.reconcile();
      else
        this.settleFrame = requestAnimationFrame(() => {
          this.settleFrame = null;
          if (this.jump === jump) this.reconcile();
        });
    };
    void this.input.loadThrough(jump.seq).then(settled, settled);
  }

  private cancelFrame(): void {
    if (this.settleFrame !== null && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(this.settleFrame);
    this.settleFrame = null;
  }

  private now(): number {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  private isPrependCooldownActive(): boolean {
    return this.prependCooldownFrame !== null || this.now() < this.prependCooldownUntil;
  }

  private startPrependCooldown(): void {
    this.cancelPrependCooldown();
    this.prependCooldownUntil = this.now() + PREPEND_COOLDOWN_MS;
    if (typeof requestAnimationFrame !== "function") return;
    this.prependCooldownFrame = requestAnimationFrame(() => {
      this.prependCooldownFrame = requestAnimationFrame(() => {
        this.prependCooldownFrame = null;
      });
    });
  }

  private cancelPrependCooldown(): void {
    if (this.prependCooldownFrame !== null && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(this.prependCooldownFrame);
    this.prependCooldownFrame = null;
    this.prependCooldownUntil = 0;
  }
}

/**
 * Retain one navigation owner for the component's lifetime.
 * @param viewport - turn-aware DOM operations.
 * @param reading - reading and follow policy receiving navigation landings.
 * @param input - committed history state and load operations.
 * @returns the navigation owner and its visible busy turn.
 */
export function useChatNavigation(
  viewport: ChatViewport,
  reading: ChatReading,
  input: ChatNavigationInput,
): { navigation: ChatNavigation; busyTurn: number | null } {
  const [busyTurn, setBusyTurn] = useState<number | null>(null);
  const [navigation] = useState(() => new ChatNavigation(viewport, reading, input, setBusyTurn));
  useLayoutEffect(() => {
    navigation.setInput(input);
  }, [navigation, input]);
  useLayoutEffect(
    () => () => {
      navigation.dispose();
    },
    [navigation],
  );
  return { navigation, busyTurn };
}

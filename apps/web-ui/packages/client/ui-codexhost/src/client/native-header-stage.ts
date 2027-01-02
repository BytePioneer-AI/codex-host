/** Keeps the iOS header buttons on the phone chat card while a drawer moves the card. */
import {
  observePhoneStageMotion,
  type PhoneStageMotion,
} from "@deepseek-ai/dsh-client-ui-primitives";

/** One card motion for the native shell, which plays it without further messages. */
export interface NativeHeaderStageMotion {
  /** `[x, scale, coveredFrom]`, evenly spaced over `duration` ms; see `PhoneStageFrame`. */
  readonly frames: readonly (readonly [number, number, number | null])[];
  readonly duration: number;
  /** `Date.now()` when the page started it, so the time this message takes does not add up. */
  readonly startedAt: number;
  /** Viewport y the card scales around. */
  readonly originY: number;
}

export interface NativeHeaderStageFollower {
  /** Viewport y of the card's middle, known once the header has been measured. */
  setOriginY: (y: number) => void;
  /** Sends where the card is now; native chrome that was hidden has missed the moves since. */
  resend: () => void;
  /** The card is back in place, whatever moved it. */
  rest: () => void;
  dispose: () => void;
}

const REST: PhoneStageMotion = {
  frames: [{ x: 0, scale: 1, coveredFrom: null }],
  duration: 0,
};

/** Sends at most one message per frame of a drag, and one for a whole slide. */
export function followPhoneStage(
  win: Window,
  move: (motion: NativeHeaderStageMotion) => void,
  isShown: () => boolean,
): NativeHeaderStageFollower {
  let motion = REST;
  let startedAt = 0;
  let originY = 0;
  let queued = false;
  let disposed = false;
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSent = "";

  const send = (force = false) => {
    const { duration } = motion;
    const frames = motion.frames.map((f) => [f.x, f.scale, f.coveredFrom] as const);
    const key = duration === 0 ? JSON.stringify([frames, originY]) : "";
    if (!force && key !== "" && key === lastSent) return;
    lastSent = key;
    move({ frames, duration, startedAt, originY });
  };
  const cancelFrame = () => {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    clearTimeout(timer);
  };
  const flush = () => {
    queued = false;
    if (disposed || !isShown()) return;
    cancelFrame();
    if (motion.duration === 0) {
      send();
      return;
    }
    // The page's slide counts from the next rendered frame, so the native copy does too.
    frame = win.requestAnimationFrame((time) => {
      frame = null;
      // Busy frames run their callbacks late; the page's own animation counts from the frame time.
      startedAt = Date.now() - Math.max(0, Math.round(win.performance.now() - time));
      // Sent once this frame is on its way, or the buttons would leave before the card does.
      timer = setTimeout(send, 0);
    });
  };
  const stop = observePhoneStageMotion((next) => {
    motion = next;
    startedAt = Date.now();
    if (queued) return;
    queued = true;
    // A slide paints its end position first; only the last motion of the task counts.
    queueMicrotask(flush);
  });

  return {
    setOriginY: (y) => {
      if (y === originY) return;
      originY = y;
      if (isShown()) send();
    },
    resend: () => {
      send(true);
    },
    rest: () => {
      const [first] = motion.frames;
      if (motion.duration === 0 && first?.x === 0 && first.coveredFrom === null) return;
      motion = REST;
      cancelFrame();
      if (isShown()) send();
    },
    dispose: () => {
      disposed = true;
      stop();
      cancelFrame();
    },
  };
}

export interface RestingRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Reads where a rect sits while the card is at rest; `stage` is null when the card already is. */
export function restingRectReader(
  phone: HTMLElement,
  stage: HTMLElement | null,
): { readonly read: (rect: DOMRectReadOnly) => RestingRect; readonly originY: number } {
  const frame = phone.getBoundingClientRect();
  if (stage === null) {
    return {
      read: ({ left, top, width, height }) => ({ x: left, y: top, width, height }),
      originY: frame.top + frame.height / 2,
    };
  }
  const card = stage.getBoundingClientRect();
  const scale = stage.offsetWidth > 0 && card.width > 0 ? card.width / stage.offsetWidth : 1;
  const originY = card.top + card.height / 2;
  const left = frame.left + stage.offsetLeft;
  return {
    read: (rect) => ({
      x: left + (rect.left - card.left) / scale,
      y: originY + (rect.top - originY) / scale,
      width: rect.width / scale,
      height: rect.height / scale,
    }),
    originY,
  };
}

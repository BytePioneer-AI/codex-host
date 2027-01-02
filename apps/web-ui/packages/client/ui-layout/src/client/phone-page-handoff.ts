/** Swaps the page on the phone card while the card itself is already sliding. */

/** Documented defaults from `--dsw-duration-*` / `--dsw-ease-*` in base.css. */
const FADE_OUT_FALLBACK_MS = 90;
const FADE_IN_FALLBACK_MS = 140;
const FADE_OUT_EASING = "cubic-bezier(0.4, 0, 1, 1)";
const FADE_IN_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
/** A hidden or throttled page withholds frames; the next page must not wait for one forever. */
const FRAME_TIMEOUT_MS = 80;
const DURATION_UNIT = /^([+-]?(?:\d+|\d*\.\d+))(ms|s)$/i;
const EASING_NUMBER = String.raw`[+-]?(?:\d+|\d*\.\d+)`;
const CUBIC_BEZIER = new RegExp(
  String.raw`^cubic-bezier\(\s*${EASING_NUMBER}\s*,\s*${EASING_NUMBER}\s*,\s*${EASING_NUMBER}\s*,\s*${EASING_NUMBER}\s*\)$`,
);

interface PhonePageFade {
  readonly outMs: number;
  readonly inMs: number;
  readonly easeIn: string;
  readonly easeOut: string;
}

const fadeByDocument = new WeakMap<Document, PhonePageFade>();

function parseDurationMs(raw: string, fallback: number): number {
  const match = DURATION_UNIT.exec(raw.trim());
  if (match === null) return fallback;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (!Number.isFinite(amount) || amount < 0 || (unit !== "ms" && unit !== "s")) return fallback;
  const ms = unit === "s" ? amount * 1000 : amount;
  return Number.isFinite(ms) ? Math.round(ms) : fallback;
}

function parseEasing(raw: string, fallback: string): string {
  const value = raw.trim();
  return CUBIC_BEZIER.test(value) ? value : fallback;
}

/** Custom properties inherit, so one read per document covers later handoffs. */
function readPhonePageFade(page: HTMLElement): PhonePageFade {
  const doc = page.ownerDocument;
  const cached = fadeByDocument.get(doc);
  if (cached !== undefined) return cached;
  const view = doc.defaultView;
  const target = page.isConnected ? page : (doc.documentElement ?? page);
  const style =
    view !== null && typeof view.getComputedStyle === "function"
      ? view.getComputedStyle(target)
      : null;
  const fade: PhonePageFade = {
    outMs: parseDurationMs(
      style?.getPropertyValue("--dsw-duration-instant") ?? "",
      FADE_OUT_FALLBACK_MS,
    ),
    inMs: parseDurationMs(
      style?.getPropertyValue("--dsw-duration-fast") ?? "",
      FADE_IN_FALLBACK_MS,
    ),
    easeIn: parseEasing(style?.getPropertyValue("--dsw-ease-in") ?? "", FADE_OUT_EASING),
    easeOut: parseEasing(style?.getPropertyValue("--dsw-ease-out") ?? "", FADE_IN_EASING),
  };
  fadeByDocument.set(doc, fade);
  return fade;
}

/**
 * Run `render` in its own task right after the next frame, so a slide started now is already with
 * the compositor. The old page fades out meanwhile, also on the compositor, because it would
 * otherwise ride along until `render` is done and then be replaced in full view.
 * @returns runs `render` at once if it is still pending.
 */
export function handOffPhonePage(page: HTMLElement | null, render: () => void): () => void {
  const fade = page !== null && typeof page.animate === "function" ? readPhonePageFade(page) : null;
  const leaving =
    fade !== null && page !== null
      ? page.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: fade.outMs,
          easing: fade.easeIn,
          fill: "forwards",
        })
      : null;
  const reveal = () => {
    if (page === null || leaving === null || fade === null) return;
    const elapsed = Number(leaving.currentTime ?? 0);
    const progress =
      fade.outMs > 0 && Number.isFinite(elapsed)
        ? Math.min(1, Math.max(0, elapsed) / fade.outMs)
        : 1;
    const opacity = 1 - progress;
    page.animate([{ opacity }, { opacity: 1 }], { duration: fade.inMs, easing: fade.easeOut });
    leaving.cancel();
  };
  let pending = true;
  const run = () => {
    if (!pending) return;
    pending = false;
    clearTimeout(timeout);
    try {
      render();
    } finally {
      // The next frame paints the new page; only then is the fade's clock current again.
      requestAnimationFrame(reveal);
    }
  };
  const timeout = setTimeout(run, FRAME_TIMEOUT_MS);
  requestAnimationFrame(() => setTimeout(run));
  return run;
}

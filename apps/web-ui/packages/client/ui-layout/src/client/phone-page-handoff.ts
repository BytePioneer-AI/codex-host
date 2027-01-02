/** Swaps the page on the phone card while the card itself is already sliding. */

const FADE_OUT_MS = 90;
const FADE_IN_MS = 160;
/** A hidden or throttled page withholds frames; the next page must not wait for one forever. */
const FRAME_TIMEOUT_MS = 80;

/**
 * Run `render` in its own task right after the next frame, so a slide started now is already with
 * the compositor. The old page fades out meanwhile, also on the compositor, because it would
 * otherwise ride along until `render` is done and then be replaced in full view.
 * @returns runs `render` at once if it is still pending.
 */
export function handOffPhonePage(page: HTMLElement | null, render: () => void): () => void {
  const leaving =
    typeof page?.animate === "function"
      ? page.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_OUT_MS, fill: "forwards" })
      : null;
  const reveal = () => {
    if (page === null || leaving === null) return;
    const opacity = 1 - Math.min(1, Number(leaving.currentTime ?? 0) / FADE_OUT_MS);
    page.animate([{ opacity }, { opacity: 1 }], { duration: FADE_IN_MS, easing: "ease-out" });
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

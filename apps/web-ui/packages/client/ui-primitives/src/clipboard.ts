// Host clipboard write shared by Web UI copy controls. Success feedback stays
// with each control; this helper reports whether the host accepted a write and
// leaves focus where it found it. A successful write is the one place every copy
// control passes through, so the success haptic lives here.

import { triggerMobileHapticNotification } from "./mobile-haptics.ts";

/**
 * Attempt the async Clipboard API write.
 * @param text - the exact text to place on the clipboard.
 * @returns true only when the host accepted the write.
 */
async function writeWithClipboardApi(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // A denied permission can block the async API while execCommand still works; the caller tries it below.
    return false;
  }
  return true;
}

/**
 * Write text to the host clipboard, preferring the async Clipboard API and
 * falling back to `execCommand('copy')` when that API is missing (jsdom,
 * insecure contexts) or refuses the write (for example, a denied clipboard
 * permission). The fallback replaces the page selection and succeeds only while
 * the triggering user gesture's transient activation is still valid.
 * @param text - the exact text to place on the clipboard.
 * @returns true only when the host accepted the write.
 */
export async function writeClipboard(text: string): Promise<boolean> {
  const copied = await writePlainText(text);
  if (copied) triggerMobileHapticNotification("success");
  return copied;
}

async function writePlainText(text: string): Promise<boolean> {
  // lib.dom types clipboard non-optional, but insecure contexts omit it —
  // that runtime gap is exactly what this guard detects.
  /* oxlint-disable-next-line typescript/no-unnecessary-condition */
  if (typeof navigator.clipboard?.writeText === "function") {
    if (await writeWithClipboardApi(text)) return true;
  }
  // execCommand('copy') is the only clipboard fallback where the async API
  // is missing or refused; deprecated but deliberately retained.
  /* oxlint-disable typescript/no-deprecated */
  const exec =
    typeof document.execCommand === "function" ? document.execCommand.bind(document) : undefined;
  if (exec === undefined) return false;
  // Selecting the textarea moves focus; return it so a keyboard user stays on the copy control.
  const focused = document.activeElement;
  const el = document.createElement("textarea");
  el.value = text;
  el.setAttribute("readonly", "");
  el.style.position = "fixed";
  el.style.left = "-9999px";
  try {
    document.body.appendChild(el);
    el.select();
    el.setSelectionRange?.(0, text.length);
    return exec("copy");
  } catch {
    return false;
  } finally {
    el.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
  /* oxlint-enable typescript/no-deprecated */
}

export type AsyncClipboardResult = "copied" | "failed" | "aborted";

/**
 * Write asynchronously resolved plain text to the host clipboard while
 * preserving browser transient user activation via a Promise-backed
 * `ClipboardItem` created synchronously in the caller's turn.
 *
 * When `options.signal` aborts (for example because a newer copy supersedes
 * this one), any pending `ClipboardItem` blob promise rejects immediately so
 * stale results cannot overwrite the clipboard, and the fallback writer is
 * skipped.
 */
export async function writeAsyncClipboard(
  loadText: () => Promise<string | undefined>,
  options?: {
    readonly signal?: AbortSignal;
    readonly fallbackWrite?: (text: string) => Promise<boolean>;
  },
): Promise<AsyncClipboardResult> {
  const signal = options?.signal;
  if (signal?.aborted) return "aborted";

  const fallbackWrite = options?.fallbackWrite ?? writeClipboard;
  let rawPromise: Promise<string | undefined>;
  try {
    rawPromise = loadText();
  } catch {
    rawPromise = Promise.resolve(undefined);
  }
  const resolved: Promise<string | undefined> = rawPromise.then(
    (text) => (typeof text === "string" && text.length > 0 ? text : undefined),
    () => undefined,
  );

  const createBlobPromise = (): Promise<Blob> =>
    new Promise<Blob>((resolve, reject) => {
      const onAbort = () => reject(new Error("Clipboard write aborted"));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      void resolved.then((text) => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          reject(new Error("Clipboard write aborted"));
          return;
        }
        if (text === undefined) {
          reject(new Error("No clipboard text available"));
          return;
        }
        resolve(new Blob([text], { type: "text/plain" }));
      });
    });

  /* oxlint-disable-next-line typescript/no-unnecessary-condition */
  if (
    typeof ClipboardItem === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  ) {
    try {
      const blobPromise = createBlobPromise();
      // Prevent unhandled rejections if clipboard.write rejects before consuming the promise.
      void blobPromise.catch(() => undefined);
      const item = new ClipboardItem({ "text/plain": blobPromise });
      await navigator.clipboard.write([item]);
      if (signal?.aborted) return "aborted";
      triggerMobileHapticNotification("success");
      return "copied";
    } catch {
      if (signal?.aborted) return "aborted";
      // Fall through to plain-text write using the same resolved text.
    }
  }

  const text = await resolved;
  if (signal?.aborted) return "aborted";
  if (text === undefined) return "failed";
  const copied = await fallbackWrite(text);
  if (signal?.aborted) return "aborted";
  return copied ? "copied" : "failed";
}

/**
 * Write both plain text and sanitized HTML representations to the host
 * clipboard so pasting into spreadsheets or rich-text editors preserves
 * structure while plain-text targets receive clean text. Falls back to
 * {@link writeClipboard} when `ClipboardItem` or `clipboard.write` is
 * unavailable or rejected.
 */
export async function writeRichClipboard(payload: {
  readonly text: string;
  readonly html: string;
}): Promise<boolean> {
  /* oxlint-disable-next-line typescript/no-unnecessary-condition */
  if (typeof navigator.clipboard?.write === "function" && typeof ClipboardItem === "function") {
    try {
      const item = new ClipboardItem({
        "text/plain": new Blob([payload.text], { type: "text/plain" }),
        "text/html": new Blob([payload.html], { type: "text/html" }),
      });
      await navigator.clipboard.write([item]);
      triggerMobileHapticNotification("success");
      return true;
    } catch {
      // Fall through to plain-text clipboard write.
    }
  }
  return writeClipboard(payload.text);
}

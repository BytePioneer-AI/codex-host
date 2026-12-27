// Host clipboard write shared by Web UI copy controls. Success feedback stays
// with each control; this helper reports whether the host accepted a write and
// leaves focus where it found it.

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
    return exec("copy");
  } catch {
    return false;
  } finally {
    el.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
  /* oxlint-enable typescript/no-deprecated */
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
      return true;
    } catch {
      // Fall through to plain-text clipboard write.
    }
  }
  return writeClipboard(payload.text);
}

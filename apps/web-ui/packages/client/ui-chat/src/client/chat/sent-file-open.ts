/** A file reference that may carry the path already stored for this session. */
interface SentFileRef {
  readonly nativePath?: unknown;
}

/** Live upload snapshot. Ready receipts may name the stored path; in-flight ones must not open. */
export interface SentFileUploadState {
  readonly status?: string;
  readonly file?: SentFileRef;
}

function openPath(file: SentFileRef | undefined): string | undefined {
  const path = file?.nativePath;
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) return undefined;
  return path;
}

/**
 * Path the existing workspace preview can open for one sent file card.
 * Uploading and failed echoes stay inert. A ready upload path wins, then the
 * durable history path. Callers must not treat this string as authority to read
 * an arbitrary local file; preview and download keep their current session checks.
 * @param file - durable or echoed file reference.
 * @param upload - live upload snapshot, when this card is still an echo.
 * @returns the stored path, or undefined when the card should not open.
 */
export function sentFileOpenPath(
  file: SentFileRef,
  upload: SentFileUploadState | undefined,
): string | undefined {
  if (upload?.status === "uploading" || upload?.status === "error") return undefined;
  const ready = upload?.status === "ready" ? openPath(upload.file) : undefined;
  return ready ?? openPath(file);
}

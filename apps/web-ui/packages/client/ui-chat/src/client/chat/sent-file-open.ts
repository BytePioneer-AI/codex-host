import { fileSizeText } from "@deepseek-ai/dsh-client-ui-primitives";

/** History cards carry `nativePath` as an extra field, not as part of the receipt type. */
export function fileNativePath(file: object): string | undefined {
  if (!("nativePath" in file) || typeof file.nativePath !== "string") return undefined;
  if (file.nativePath.length === 0 || file.nativePath.includes("\0")) return undefined;
  return file.nativePath;
}

/**
 * Ready upload path, otherwise the history path. Uploading and failed echoes stay closed.
 * Remote Peer cards stay closed too: the path lives on the Peer, the Hub has no media
 * proxy for it, and the Peer refuses uploads kept outside its workspace.
 */
export function sentFileOpenPath(
  file: object,
  upload: { readonly status?: string; readonly nativePath?: string } | undefined,
): string | undefined {
  if (upload?.status === "uploading" || upload?.status === "error") return undefined;
  if (
    "attachmentId" in file &&
    typeof file.attachmentId === "string" &&
    file.attachmentId.startsWith("peer-file:")
  )
    return undefined;
  if (upload?.status === "ready") {
    const ready = fileNativePath({ nativePath: upload.nativePath });
    if (ready !== undefined) return ready;
  }
  return fileNativePath(file);
}

/**
 * Hosted files show their real size, including `0B`.
 * Native history ids use `bytes: 0` because the size was never read.
 */
export function sentFileSizeLabel(file: {
  readonly attachmentId: string;
  readonly bytes: number;
}): string | undefined {
  if (file.attachmentId.startsWith("ch-file:") || file.attachmentId.startsWith("peer-file:")) {
    return undefined;
  }
  return fileSizeText(file.bytes);
}

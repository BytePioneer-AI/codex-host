/** Binary artifact reader (chunked base64 reassembly), browser download helper, and document format classifier. */
import {
  ARTIFACTS_READ_FILE_METHOD,
  type ArtifactReadFileResult,
} from "@codexhost/shared-contracts/artifacts";
import { callArtifactsRpc, normalizeHostId } from "../artifacts-api.ts";
import { decodeArtifactFileBytes } from "./web-sandbox.ts";

/** Hard ceiling for full binary artifact preview fetches (10 MiB). */
export const MAX_ARTIFACT_BINARY_READ_BYTES = 10 * 1024 * 1024;

/** Chunk size per RPC request (stays safely below the 5 MiB contract ceiling). */
export const DEFAULT_ARTIFACT_BINARY_CHUNK_BYTES = 2 * 1024 * 1024;

export type ArtifactDocumentFormat = "markdown" | "pdf" | "docx" | "pptx";

export interface ArtifactBinaryChunkParams {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly path?: string | undefined;
  readonly hostId?: string | undefined;
  readonly encoding: "base64";
  readonly offset: number;
  readonly limit: number;
  readonly signal?: AbortSignal | undefined;
}

export interface ReadArtifactFileBytesOptions {
  readonly version?: number | undefined;
  readonly path?: string | undefined;
  readonly hostId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly maxBytes?: number | undefined;
  readonly chunkBytes?: number | undefined;
  /** Optional chunk reader override for tests. */
  readonly readChunk?:
    ((params: ArtifactBinaryChunkParams) => Promise<ArtifactReadFileResult>) | undefined;
}

export interface ReadArtifactFileBytesResult {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly path: string;
  readonly version: number;
  readonly sha256: string;
}

function defaultReadChunk(params: ArtifactBinaryChunkParams): Promise<ArtifactReadFileResult> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactReadFileResult>(
    ARTIFACTS_READ_FILE_METHOD,
    {
      artifactId: params.artifactId,
      encoding: params.encoding,
      offset: params.offset,
      limit: params.limit,
      ...(params.version !== undefined ? { version: params.version } : {}),
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    params.signal,
  );
}

function concatUint8Arrays(
  chunks: readonly Uint8Array<ArrayBuffer>[],
  totalLength: number,
): Uint8Array<ArrayBuffer> {
  if (chunks.length === 1 && chunks[0]!.byteLength === totalLength) {
    return chunks[0]!;
  }
  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Fetch complete binary bytes for an artifact file by paging `ARTIFACTS_READ_FILE_METHOD`
 * with `encoding: "base64"` whenever `truncated: true` is returned.
 */
export async function readArtifactFileBytes(
  artifactId: string,
  options: ReadArtifactFileBytesOptions = {},
): Promise<ReadArtifactFileBytesResult> {
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? MAX_ARTIFACT_BINARY_READ_BYTES));
  const chunkBytes = Math.max(
    1,
    Math.min(
      5 * 1024 * 1024,
      Math.floor(options.chunkBytes ?? DEFAULT_ARTIFACT_BINARY_CHUNK_BYTES),
    ),
  );
  const readChunk = options.readChunk ?? defaultReadChunk;

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let totalRead = 0;
  let lastResult: ArtifactReadFileResult | null = null;
  let iterations = 0;
  const maxIterations = Math.ceil(maxBytes / chunkBytes) + 4;

  while (iterations < maxIterations) {
    options.signal?.throwIfAborted();
    iterations += 1;

    const remainingBudget = maxBytes - totalRead;
    if (remainingBudget <= 0) {
      throw new Error(`Artifact file exceeds ${formatArtifactByteSize(maxBytes)} preview limit.`);
    }

    const result = await readChunk({
      artifactId,
      version: options.version,
      path: options.path,
      hostId: options.hostId,
      encoding: "base64",
      offset,
      limit: Math.min(chunkBytes, remainingBudget),
      signal: options.signal,
    });
    options.signal?.throwIfAborted();

    if (result.byteLength > maxBytes) {
      throw new Error(
        `Artifact file (${formatArtifactByteSize(result.byteLength)}) exceeds ${formatArtifactByteSize(maxBytes)} preview limit.`,
      );
    }

    const decoded = decodeArtifactFileBytes(result);
    if (totalRead + decoded.byteLength > maxBytes) {
      throw new Error(`Artifact file exceeds ${formatArtifactByteSize(maxBytes)} preview limit.`);
    }

    if (decoded.byteLength > 0) {
      chunks.push(decoded);
      totalRead += decoded.byteLength;
      offset += decoded.byteLength;
    }
    lastResult = result;

    if (!result.truncated || decoded.byteLength === 0 || totalRead >= result.byteLength) {
      break;
    }
  }

  if (lastResult === null) {
    throw new Error("Artifact file response was empty.");
  }
  if (lastResult.truncated && totalRead < lastResult.byteLength) {
    throw new Error(`Artifact file exceeds ${formatArtifactByteSize(maxBytes)} preview limit.`);
  }

  const bytes = concatUint8Arrays(chunks, totalRead);
  return {
    bytes,
    mediaType: lastResult.mediaType,
    byteLength: Math.max(bytes.byteLength, lastResult.byteLength),
    path: lastResult.path,
    version: lastResult.version,
    sha256: lastResult.sha256,
  };
}

/** Trigger an offline browser download for raw bytes and automatically revoke its Blob URL. */
export function downloadArtifactBytes(
  bytes: Uint8Array<ArrayBuffer>,
  fileName: string,
  mediaType?: string,
): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const safeName = fileName.trim().replace(/[/\\]+/gu, "_") || "artifact";
  const blob = new Blob([bytes], { type: mediaType?.trim() || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    globalThis.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }
}

/** Format byte sizes concisely for document badges and status rows (e.g. `248 KB`, `1.4 MB`). */
export function formatArtifactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    const rounded = kb < 10 ? Number(kb.toFixed(1)) : Math.round(kb);
    return `${String(rounded)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    const rounded = mb < 100 ? Number(mb.toFixed(1)) : Math.round(mb);
    return `${String(rounded)} MB`;
  }
  const gb = mb / 1024;
  return `${String(Number(gb.toFixed(1)))} GB`;
}

/** Classify a document artifact entry into its dedicated offline viewer surface. */
export function classifyDocumentEntry(
  entryPath: string,
  mediaType?: string,
): ArtifactDocumentFormat {
  const cleanPath = entryPath.trim().split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  if (cleanPath.endsWith(".pdf")) return "pdf";
  if (cleanPath.endsWith(".docx")) return "docx";
  if (cleanPath.endsWith(".pptx")) return "pptx";

  const normalizedMime = (mediaType ?? "").trim().split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalizedMime === "application/pdf") return "pdf";
  if (
    normalizedMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (
    normalizedMime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  return "markdown";
}

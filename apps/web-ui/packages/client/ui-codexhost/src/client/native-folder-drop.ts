/**
 * Native desktop-shell folder drag-and-drop helpers for `RemoteWorkspaceDialog`.
 *
 * Uses the Desktop preload bridge (`window.__DSH_HOST_PATHS__.folderPath`) to
 * resolve dropped directory entries to absolute local paths while filtering out
 * regular files and enforcing workspace root deduplication and limits.
 */
import { workspaceRootPathKey } from "@codexhost/shared-contracts";

export interface HostPathsFolderBridge {
  readonly folderPath?: ((file: File) => Promise<string> | string) | undefined;
}

type HostPathsBridgeTarget = {
  readonly __DSH_HOST_PATHS__?: HostPathsFolderBridge | undefined;
};

interface DataTransferItemWithEntry extends DataTransferItem {
  webkitGetAsEntry?: (() => FileSystemEntry | null) | undefined;
}

function resolveHostPathsTarget(
  targetWindow?: HostPathsBridgeTarget,
): HostPathsBridgeTarget | undefined {
  if (targetWindow !== undefined) return targetWindow;
  return typeof window === "undefined" ? undefined : (window as unknown as HostPathsBridgeTarget);
}

/**
 * True when the desktop shell preload exposes `window.__DSH_HOST_PATHS__.folderPath`
 * so dropped folders can resolve directly to absolute local paths.
 */
export function canDropNativeFolder(targetWindow?: HostPathsBridgeTarget): boolean {
  return typeof resolveHostPathsTarget(targetWindow)?.__DSH_HOST_PATHS__?.folderPath === "function";
}

/** True when a drag event appears to carry filesystem entries. */
export function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (dataTransfer == null) return false;
  if (dataTransfer.types != null && dataTransfer.types.length > 0) {
    for (let i = 0; i < dataTransfer.types.length; i += 1) {
      if (dataTransfer.types[i] === "Files") return true;
    }
    return false;
  }
  return (dataTransfer.items?.length ?? 0) > 0 || (dataTransfer.files?.length ?? 0) > 0;
}

export interface ExtractedDroppedFolders {
  /** Promises initiated synchronously during the drop event for directory items. */
  readonly lookups: readonly Promise<string>[];
  /** Count of dropped items identified as non-directory files and ignored. */
  readonly ignoredNonDirectoryCount: number;
}

function invokeFolderPath(
  folderPath: (file: File) => Promise<string> | string,
  file: File,
): Promise<string> {
  try {
    return Promise.resolve(folderPath(file));
  } catch (cause: unknown) {
    return Promise.reject(cause);
  }
}

/**
 * Synchronously inspect `dataTransfer` during a `drop` event and request native
 * paths for directory entries via `window.__DSH_HOST_PATHS__.folderPath`.
 *
 * Must be called synchronously inside the `drop` handler because browser
 * `DataTransferItem` entries and Electron native drop hooks are scoped to the
 * live event dispatch.
 */
export function extractDroppedFolderLookups(
  dataTransfer: DataTransfer | null | undefined,
  targetWindow?: HostPathsBridgeTarget,
): ExtractedDroppedFolders {
  const folderPath = resolveHostPathsTarget(targetWindow)?.__DSH_HOST_PATHS__?.folderPath;
  if (dataTransfer == null || typeof folderPath !== "function") {
    return { lookups: [], ignoredNonDirectoryCount: 0 };
  }

  const lookups: Promise<string>[] = [];
  let ignoredNonDirectoryCount = 0;
  const files = dataTransfer.files;
  const items = dataTransfer.items;

  if (items != null && items.length > 0) {
    let fileIndex = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as DataTransferItemWithEntry | undefined;
      if (item === undefined || item.kind !== "file") continue;
      const fallbackFile = files?.[fileIndex];
      fileIndex += 1;

      if (typeof item.webkitGetAsEntry === "function") {
        const entry = item.webkitGetAsEntry();
        if (entry?.isDirectory !== true) {
          ignoredNonDirectoryCount += 1;
          continue;
        }
        const file =
          typeof item.getAsFile === "function" ? (item.getAsFile() ?? fallbackFile) : fallbackFile;
        if (file !== undefined && file !== null) {
          lookups.push(invokeFolderPath(folderPath, file));
        }
        continue;
      }

      const file =
        typeof item.getAsFile === "function" ? (item.getAsFile() ?? fallbackFile) : fallbackFile;
      if (file !== undefined && file !== null) {
        lookups.push(invokeFolderPath(folderPath, file));
      }
    }
    return { lookups, ignoredNonDirectoryCount };
  }

  if (files != null && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (file !== undefined) {
        lookups.push(invokeFolderPath(folderPath, file));
      }
    }
  }

  return { lookups, ignoredNonDirectoryCount };
}

/** Resolve initiated drop path lookups, filtering invalid or empty paths safely. */
export async function resolveDroppedFolderPaths(
  lookups: readonly Promise<string>[],
): Promise<string[]> {
  if (lookups.length === 0) return [];
  const settled = await Promise.allSettled(lookups);
  const paths: string[] = [];
  for (const outcome of settled) {
    if (outcome.status !== "fulfilled" || typeof outcome.value !== "string") continue;
    const trimmed = outcome.value.trim();
    if (trimmed.length === 0 || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
      continue;
    }
    paths.push(trimmed);
  }
  return paths;
}

export interface MergedWorkspaceFolders {
  readonly nextPaths: readonly string[];
  readonly addedPaths: readonly string[];
  readonly duplicateCount: number;
  readonly overflowCount: number;
}

/**
 * Merge newly dropped absolute folder paths into an existing list with the same
 * case/separator-aware deduplication and maximum root count used by manual/native pick.
 */
export function mergeDroppedWorkspaceFolders(
  existingPaths: readonly string[],
  incomingPaths: readonly string[],
  maxFolders: number,
): MergedWorkspaceFolders {
  const seen = new Set(existingPaths.map((entry) => workspaceRootPathKey(entry)));
  const nextPaths = [...existingPaths];
  const addedPaths: string[] = [];
  let duplicateCount = 0;
  let overflowCount = 0;

  for (const raw of incomingPaths) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = workspaceRootPathKey(trimmed);
    if (seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    if (nextPaths.length >= maxFolders) {
      overflowCount += 1;
      continue;
    }
    seen.add(key);
    nextPaths.push(trimmed);
    addedPaths.push(trimmed);
  }

  return { nextPaths, addedPaths, duplicateCount, overflowCount };
}

/** Pure inline-editing eligibility rules and optimistic-lock draft state machine. */
import type { DocumentLoadMode } from "./document/registry.ts";

/** Hard UTF-8 byte cap shared with `codexhost/workspaceFiles/write` (2 MiB). */
export const MAX_INLINE_EDIT_BYTES = 2 * 1024 * 1024;

/** Minimum container width (px) to offer side-by-side Markdown split preview in edit mode. */
export const SPLIT_PREVIEW_MIN_WIDTH = 840;

/** Minimum container width (px) to dock the TOC rail beside the document instead of floating it. */
export const DOCKED_TOC_MIN_WIDTH = 720;

export type DocumentPaneMode = "preview" | "edit";

export type EditSaveStatus = "idle" | "saving" | "saved" | "error";

export type EditConflictState =
  | {
      readonly kind: "external-change";
      readonly observedVersion: string;
    }
  | {
      readonly kind: "save-conflict";
      readonly currentVersion: string;
      readonly currentSha256: string;
      readonly currentContent?: string;
      readonly bytes: number;
      readonly mtimeMs: number;
    };

export interface EditSessionState {
  readonly mode: DocumentPaneMode;
  readonly splitPreview: boolean;
  readonly baseContent: string;
  readonly baseVersion: string | undefined;
  readonly baseSha256: string | undefined;
  readonly draftContent: string;
  readonly saveStatus: EditSaveStatus;
  readonly saveError: string | undefined;
  readonly conflict: EditConflictState | undefined;
}

export interface InlineEditEligibilityInput {
  readonly sessionId: string;
  readonly path: string;
  readonly unviewable: boolean;
  readonly isBinaryDocument: boolean;
  readonly loadMode: DocumentLoadMode | undefined;
  readonly sizeBytes?: number | undefined;
  readonly textBytes?: number | undefined;
  readonly remoteBlocked: boolean;
  readonly metaAvailable: boolean;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function isRemoteSessionId(sessionId: string): boolean {
  return sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:");
}

/** Determine whether a previewed file can switch into inline text editing. */
export function isFileInlineEditable(input: InlineEditEligibilityInput): boolean {
  if (!input.path || isRemoteSessionId(input.sessionId)) return false;
  if (input.remoteBlocked || !input.metaAvailable) return false;
  if (input.unviewable || input.isBinaryDocument) return false;
  if (input.loadMode !== "text-pages" && input.loadMode !== "bytes-complete") return false;
  if (
    input.sizeBytes !== undefined &&
    (!Number.isFinite(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      input.sizeBytes > MAX_INLINE_EDIT_BYTES)
  ) {
    return false;
  }
  if (
    input.textBytes !== undefined &&
    (!Number.isFinite(input.textBytes) ||
      input.textBytes < 0 ||
      input.textBytes > MAX_INLINE_EDIT_BYTES)
  ) {
    return false;
  }
  return true;
}

export function canEnableSplitPreview(isMarkdown: boolean, containerWidth: number): boolean {
  return isMarkdown && containerWidth >= SPLIT_PREVIEW_MIN_WIDTH;
}

export function createEditSession(): EditSessionState {
  return {
    mode: "preview",
    splitPreview: false,
    baseContent: "",
    baseVersion: undefined,
    baseSha256: undefined,
    draftContent: "",
    saveStatus: "idle",
    saveError: undefined,
    conflict: undefined,
  };
}

export function isEditDirty(state: EditSessionState): boolean {
  return state.mode === "edit" && state.draftContent !== state.baseContent;
}

export function enterEditMode(
  state: EditSessionState,
  snapshot: {
    readonly content: string;
    readonly version: string | undefined;
    readonly sha256?: string | undefined;
  },
): EditSessionState {
  return {
    ...state,
    mode: "edit",
    baseContent: snapshot.content,
    draftContent: snapshot.content,
    baseVersion: snapshot.version,
    baseSha256: snapshot.sha256,
    saveStatus: "idle",
    saveError: undefined,
    conflict: undefined,
  };
}

export function exitEditMode(state: EditSessionState): EditSessionState {
  return {
    ...state,
    mode: "preview",
    splitPreview: false,
    saveStatus: "idle",
    saveError: undefined,
    conflict: undefined,
  };
}

export function updateDraft(state: EditSessionState, nextContent: string): EditSessionState {
  if (state.mode !== "edit") return state;
  return {
    ...state,
    draftContent: nextContent,
    saveStatus:
      state.saveStatus === "saved" || state.saveStatus === "error" ? "idle" : state.saveStatus,
    saveError: undefined,
  };
}

export function beginSave(state: EditSessionState): EditSessionState {
  if (state.mode !== "edit") return state;
  return {
    ...state,
    saveStatus: "saving",
    saveError: undefined,
  };
}

export function applySaveSuccess(
  state: EditSessionState,
  result: {
    readonly savedContent: string;
    readonly version: string;
    readonly sha256: string;
  },
): EditSessionState {
  return {
    ...state,
    baseContent: result.savedContent,
    baseVersion: result.version,
    baseSha256: result.sha256,
    saveStatus: state.draftContent === result.savedContent ? "saved" : "idle",
    saveError: undefined,
    conflict: undefined,
  };
}

export function applySaveConflict(
  state: EditSessionState,
  conflict: {
    readonly currentVersion: string;
    readonly currentSha256: string;
    readonly currentContent?: string | undefined;
    readonly bytes: number;
    readonly mtimeMs: number;
  },
): EditSessionState {
  return {
    ...state,
    saveStatus: "idle",
    saveError: undefined,
    conflict: {
      kind: "save-conflict",
      currentVersion: conflict.currentVersion,
      currentSha256: conflict.currentSha256,
      ...(conflict.currentContent !== undefined ? { currentContent: conflict.currentContent } : {}),
      bytes: conflict.bytes,
      mtimeMs: conflict.mtimeMs,
    },
  };
}

export function applySaveError(state: EditSessionState, message: string): EditSessionState {
  return {
    ...state,
    saveStatus: "error",
    saveError: message,
  };
}

export function clearSavedBadge(state: EditSessionState): EditSessionState {
  if (state.saveStatus !== "saved") return state;
  return { ...state, saveStatus: "idle" };
}

/**
 * Reconcile an external file metadata version update while editing:
 * - Clean draft -> signal caller to auto-reload latest disk content.
 * - Dirty draft -> keep local edits intact and surface a gentle conflict notice.
 */
export function observeExternalVersion(
  state: EditSessionState,
  observedVersion: string | undefined,
): { readonly state: EditSessionState; readonly shouldAutoReload: boolean } {
  if (state.mode !== "edit" || observedVersion === undefined || state.saveStatus === "saving") {
    return { state, shouldAutoReload: false };
  }
  if (state.baseVersion === undefined || observedVersion === state.baseVersion) {
    return { state, shouldAutoReload: false };
  }
  if (!isEditDirty(state)) {
    return { state, shouldAutoReload: true };
  }
  if (
    state.conflict?.kind === "save-conflict" &&
    state.conflict.currentVersion === observedVersion
  ) {
    return { state, shouldAutoReload: false };
  }
  if (
    state.conflict?.kind === "external-change" &&
    state.conflict.observedVersion === observedVersion
  ) {
    return { state, shouldAutoReload: false };
  }
  return {
    state: {
      ...state,
      conflict: {
        kind: "external-change",
        observedVersion,
      },
    },
    shouldAutoReload: false,
  };
}

export function acceptDiskVersion(
  state: EditSessionState,
  snapshot: {
    readonly content: string;
    readonly version: string | undefined;
    readonly sha256?: string | undefined;
  },
): EditSessionState {
  return {
    ...state,
    baseContent: snapshot.content,
    draftContent: snapshot.content,
    baseVersion: snapshot.version,
    baseSha256: snapshot.sha256,
    saveStatus: "idle",
    saveError: undefined,
    conflict: undefined,
  };
}

export function discardDraft(state: EditSessionState): EditSessionState {
  return {
    ...state,
    draftContent: state.baseContent,
    saveStatus: "idle",
    saveError: undefined,
  };
}

export function toggleSplitPreview(state: EditSessionState, enabled?: boolean): EditSessionState {
  return {
    ...state,
    splitPreview: enabled ?? !state.splitPreview,
  };
}

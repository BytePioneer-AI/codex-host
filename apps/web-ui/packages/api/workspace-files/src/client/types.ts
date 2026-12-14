/**
 * The `file` protocol's resource metadata, navigation params, Client errors,
 * and internal change-feed notices.
 */
// Bring the base `ResourceProtocolMap` declaration into this program so the
// augmentation below merges into it instead of declaring a second interface.
import type {} from "@deepseek-ai/dsh-client-resources/client";
import type { WorkspaceFileStat } from "../types.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface ResourceProtocolMap {
    /**
     * One workspace file's metadata, addressed as
     * `dsh-resource://file/session/<sessionId>/<path>` (absolute or workspace-relative).
     */
    file: WorkspaceFileStat;
  }
}

/** What a `file` tab is asked to reveal on open or navigation; JSON-shaped. */
export interface WorkspaceFileParams {
  /** 1-based line to scroll into view; absent leaves the position alone. */
  readonly line?: number;
  /**
   * Diff evidence from the Chat entry that opened this file. This is transient
   * navigation data, not a Git working-tree or commit comparison.
   */
  readonly change?: WorkspaceFileChangeEvidence;
}

/** One file fragment from the originating Chat card's diff. */
export interface WorkspaceFileChangeHunk {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly stats?:
    | {
        readonly added: number;
        readonly removed: number;
        readonly bytes?: number | undefined;
      }
    | undefined;
}

/** One Chat card's original file diff, carried into a Sidebar preview. */
export interface WorkspaceFileChangeEvidence {
  /** The exact card that supplied these hunks. */
  readonly origin:
    | { readonly kind: "turn"; readonly turn: number }
    | { readonly kind: "tool-call"; readonly callId: string };
  /** Turn-summary revision used to refresh evidence when the Turn changes. */
  readonly revision?: string;
  /** Hunks for this file, in the order reported by that card. */
  readonly diffs: readonly WorkspaceFileChangeHunk[];
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    /**
     * The address is not a `dsh-resource://file/` address in a scope the
     * provider recognizes: `session/<sessionId>/<path>` or
     * `absolute/<absolute path>`. Raised by the Client provider; the Host never
     * emits it.
     */
    "workspace-file/unsupported-address": { readonly address: string };
    /**
     * An `absolute` address has no Session to authorize its Host call.
     * Raised by the Client provider; the Host never emits it. Session addresses
     * are resolved by the Host without a Client Session summary.
     */
    "workspace-file/unknown-workspace": { readonly address: string };
  }
}

/** One Host-reported target change in the Session's filesystem. */
export type WorkspaceFileEdit =
  { readonly kind: "changed"; readonly version: string } | { readonly kind: "absent" };

/** A target change or a request to restat after reconnection. */
export type WorkspaceFileNotice = WorkspaceFileEdit | { readonly kind: "refresh" };

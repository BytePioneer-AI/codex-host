/** Draft Git worktree RPC registration and pre-`thread/start` allocation helpers. */
import {
  WORKTREE_CREATE_METHOD,
  WORKTREE_DRAFT_INSPECT_METHOD,
  WORKTREE_DRAFT_SET_METHOD,
  WORKTREE_INSPECT_METHOD,
  draftWorktreeInspectParamsSchema,
  draftWorktreeSetParamsSchema,
  worktreeCreateResultSchema,
  worktreeInspectResultSchema,
  type DraftWorktreeSelection,
  type WorktreeCreateResult,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { invalidateSessionWorktreeCache } from "./ch-worktree.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry, type StreamSink } from "./transport.ts";

export interface DraftWorktreeState {
  readonly id: string;
  readonly cwd?: string;
  readonly canonicalId?: string;
  readonly creating?: Promise<string>;
  readonly started?: unknown;
  worktree?: DraftWorktreeSelection;
  createdWorktree?: WorktreeCreateResult;
  createdWorktreeSelection?: { readonly base?: string; readonly branch?: string };
}

/** True when a disconnect occurred after the request may have been sent to the Host. */
export function isUnknownHostDisconnect(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  return (
    error.code === "host/disconnected" &&
    !("requestNotSent" in error.details && error.details.requestNotSent === true)
  );
}

/** Decide whether a failed initial send should clear `draft.creating` and reopen the draft. */
export function shouldReopenDraftAfterStartError(
  draft: Pick<DraftWorktreeState, "started" | "worktree" | "createdWorktree">,
  error: unknown,
  threadStartAttempted: boolean,
): boolean {
  if (draft.started) return true;
  if (threadStartAttempted) return false;
  if (
    draft.worktree?.mode === "worktree" &&
    !draft.createdWorktree &&
    isUnknownHostDisconnect(error)
  ) {
    return false;
  }
  return true;
}

/** Ensure a draft configured for Worktree mode has an allocated managed checkout before `thread/start`. */
export async function ensureDraftWorktree(
  host: ChHostClient,
  draft: DraftWorktreeState,
  prompt: string,
): Promise<string | undefined> {
  if (draft.worktree?.mode !== "worktree") return draft.cwd;
  if (!draft.cwd) {
    throw new RpcError(
      "workspace/invalid-path",
      "Choose a local workspace folder before starting in a Git worktree.",
    );
  }
  if (!draft.createdWorktree) {
    const created = worktreeCreateResultSchema.parse(
      await host.request(WORKTREE_CREATE_METHOD, {
        cwd: draft.cwd,
        ...(draft.worktree.branch ? { branch: draft.worktree.branch } : {}),
        ...(draft.worktree.base ? { base: draft.worktree.base } : {}),
        autoInitGit: !draft.worktree.base,
        ...(prompt.trim() ? { promptHint: prompt.trim().slice(0, 120) } : {}),
      }),
    );
    draft.createdWorktree = created;
    draft.createdWorktreeSelection = {
      ...(draft.worktree.base ? { base: draft.worktree.base } : {}),
      ...(draft.worktree.branch ? { branch: draft.worktree.branch } : {}),
    };
    invalidateSessionWorktreeCache(created.path);
  }
  return draft.createdWorktree.path;
}

/** Register draft-level Git worktree inspect and selection RPC handlers. */
export function registerDraftWorktreeRpc<D extends DraftWorktreeState>(
  rpc: RpcRegistry,
  deps: {
    readonly host: ChHostClient;
    readonly drafts: ReadonlyMap<string, D>;
    readonly controls: Iterable<StreamSink>;
    readonly emitDraftUpdated: (draft: D) => Promise<void>;
  },
): void {
  rpc.register(WORKTREE_DRAFT_INSPECT_METHOD, async (args) => {
    const parsed = draftWorktreeInspectParamsSchema.safeParse(requestOf(args));
    if (!parsed.success) {
      throw new RpcError("session/invalid-request", "Invalid draft worktree inspect request.");
    }
    const draft = deps.drafts.get(parsed.data.sessionId);
    if (!draft || draft.canonicalId) {
      throw new RpcError(
        "session/not-found",
        "This conversation has already started or is no longer a draft.",
      );
    }
    if (!draft.cwd) {
      throw new RpcError(
        "workspace/invalid-path",
        "Choose a local workspace folder before inspecting Git worktree support.",
      );
    }
    return worktreeInspectResultSchema.parse(
      await deps.host.request(WORKTREE_INSPECT_METHOD, { cwd: draft.cwd }),
    );
  });
  rpc.register(WORKTREE_DRAFT_SET_METHOD, async (args) => {
    const parsed = draftWorktreeSetParamsSchema.safeParse(requestOf(args));
    if (!parsed.success) {
      throw new RpcError("session/invalid-request", "Invalid draft worktree selection.");
    }
    const { sessionId, mode } = parsed.data;
    const draft = deps.drafts.get(sessionId);
    if (!draft || draft.creating || draft.started || draft.canonicalId) {
      throw new RpcError(
        "session/busy",
        "This conversation has already started or is no longer a draft.",
      );
    }
    if (mode === "worktree" && !draft.cwd) {
      throw new RpcError(
        "workspace/invalid-path",
        "Choose a local workspace folder before enabling Worktree mode.",
      );
    }
    const base =
      parsed.data.base === undefined ? draft.worktree?.base : parsed.data.base?.trim() || undefined;
    const branch =
      parsed.data.branch === undefined
        ? draft.worktree?.branch
        : parsed.data.branch?.trim() || undefined;
    const nextSelection: DraftWorktreeSelection =
      mode === "local"
        ? { mode: "local" }
        : {
            mode: "worktree",
            ...(base ? { base } : {}),
            ...(branch ? { branch } : {}),
          };
    if (draft.createdWorktree) {
      const prev = draft.createdWorktreeSelection;
      const baseMatches = (nextSelection.base ?? undefined) === (prev?.base ?? undefined);
      const branchMatches =
        (nextSelection.branch ?? undefined) === (prev?.branch ?? undefined) ||
        (nextSelection.branch !== undefined &&
          nextSelection.branch === draft.createdWorktree.branch);
      if (nextSelection.mode !== "worktree" || !baseMatches || !branchMatches) {
        throw new RpcError(
          "session/busy",
          "A worktree has already been created for this draft. Retry sending to use it, or start a new conversation for a different branch.",
        );
      }
    }
    if (nextSelection.mode === "local") {
      delete draft.worktree;
    } else {
      draft.worktree = nextSelection;
    }
    const draftWorktree: DraftWorktreeSelection = draft.worktree ?? { mode: "local" };
    await deps.emitDraftUpdated(draft);
    for (const sink of deps.controls) {
      sink.push({
        type: "projection",
        sessionId: draft.id,
        key: "draftWorktree",
        value: draftWorktree,
        seq: 0,
      });
    }
    return { draftWorktree };
  });
}

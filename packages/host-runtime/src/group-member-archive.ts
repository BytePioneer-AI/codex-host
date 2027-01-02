import type { HarnessId, HostThreadId, JsonObject } from "@codexhost/shared-contracts";
import { DelegationControlError, type DelegationControlApi } from "./delegation-types.js";
import type { GroupRoomHost } from "./group-room-host.js";
import type { RemoteGroupMemberCoordinator } from "./group-remote-members.js";
import {
  isNoRolloutFoundError,
  recoverZeroTurnOfficialHandoffArchive,
} from "./native-handoff-zero-turn-archive.js";

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface GroupMemberArchiveResult {
  readonly archived: boolean;
  readonly discarded?: boolean;
  readonly alreadyArchived?: boolean;
  readonly busy?: boolean;
}

export interface ExternalDraftRecordLike {
  readonly hostThreadId: HostThreadId;
  readonly state?: string | undefined;
  readonly nativeSessionRef?: unknown;
  readonly importSourceRef?: unknown;
  readonly subagent?: unknown;
  readonly ephemeral?: unknown;
  readonly archived?: boolean | undefined;
  readonly roleSnapshot?: { readonly slug: string; readonly name: string } | undefined;
  readonly pendingInjectedText?: readonly unknown[] | undefined;
  readonly failedTurns?: readonly unknown[] | undefined;
  readonly turnMappings: readonly unknown[];
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function hasOnlyRoleStartupInstruction(record: ExternalDraftRecordLike): boolean {
  const pending = record.pendingInjectedText;
  if (!pending || pending.length === 0) return true;
  if (pending.length !== 1 || !record.roleSnapshot) return false;
  const entry = pending[0];
  if (typeof entry !== "string") return false;
  const prefix = `<codexhost_role slug="${record.roleSnapshot.slug}" name="${escapeXmlAttr(record.roleSnapshot.name)}">\n`;
  return entry.startsWith(prefix) && entry.endsWith("\n</codexhost_role>");
}

export interface ExternalLiveThreadLike<
  TRecord extends ExternalDraftRecordLike = ExternalDraftRecordLike,
> {
  record: TRecord;
  thread: unknown;
  readonly turns: readonly unknown[];
  readonly pendingIdentityTurns?: readonly unknown[] | undefined;
  readonly sessionId?: string | undefined;
  readonly session: {
    hasBackgroundWork?(): boolean;
  };
}

export interface DiscardExternalDraftContext<
  TRecord extends ExternalDraftRecordLike = ExternalDraftRecordLike,
  TLive extends ExternalLiveThreadLike<TRecord> = ExternalLiveThreadLike<TRecord>,
> {
  readonly findRecord: (threadId: HostThreadId) => Promise<TRecord | null | undefined>;
  readonly getLive: (threadId: HostThreadId) => TLive | undefined;
  readonly isExternalBusy: (live: TLive) => boolean;
  readonly hasOpenDetachedCommands?: (live: TLive) => boolean;
  readonly hasRunningSubagents?: (threadId: HostThreadId) => boolean;
  readonly isExternalQueued: (threadId: HostThreadId) => boolean;
  readonly deleteExternalThread: (threadId: HostThreadId) => Promise<boolean>;
  readonly diagnose: (error: unknown) => void;
  readonly forgetExternalState: (threadId: HostThreadId) => void;
  readonly notifyDeletedThread: (threadId: HostThreadId) => Promise<void>;
}

export async function discardUnstartedExternalDraft<
  TRecord extends ExternalDraftRecordLike,
  TLive extends ExternalLiveThreadLike<TRecord>,
>(
  ctx: DiscardExternalDraftContext<TRecord, TLive>,
  threadId: HostThreadId,
  options?: { readonly throwOnDeleteError?: boolean },
): Promise<boolean> {
  const record = await ctx.findRecord(threadId);
  if (
    !record ||
    record.state !== "creating" ||
    record.nativeSessionRef ||
    record.importSourceRef ||
    record.subagent ||
    record.ephemeral ||
    record.archived ||
    !hasOnlyRoleStartupInstruction(record) ||
    (record.failedTurns?.length ?? 0) > 0 ||
    record.turnMappings.length > 0
  )
    return false;
  const live = ctx.getLive(threadId);
  if (
    live &&
    (ctx.isExternalBusy(live) ||
      live.session.hasBackgroundWork?.() === true ||
      ctx.hasOpenDetachedCommands?.(live) === true ||
      live.turns.length > 0 ||
      (live.pendingIdentityTurns?.length ?? 0) > 0)
  )
    return false;
  if (ctx.hasRunningSubagents?.(threadId) === true || ctx.isExternalQueued(threadId)) return false;
  try {
    if (!(await ctx.deleteExternalThread(threadId))) return false;
  } catch (error) {
    ctx.diagnose(error);
    if (options?.throwOnDeleteError) throw error;
    return false;
  }
  ctx.forgetExternalState(threadId);
  await ctx.notifyDeletedThread(threadId);
  return true;
}

export interface GroupMemberArchiveContext<
  TRecord extends ExternalDraftRecordLike = ExternalDraftRecordLike,
  TLive extends ExternalLiveThreadLike<TRecord> = ExternalLiveThreadLike<TRecord>,
> extends DiscardExternalDraftContext<TRecord, TLive> {
  readonly externalOnly: boolean;
  readonly runDesktopRequest: <T>(threadId: HostThreadId, work: () => Promise<T>) => Promise<T>;
  readonly runExternalIdleOperation: <T>(
    threadId: HostThreadId,
    work: () => Promise<T>,
  ) => Promise<T>;
  readonly setExternalArchived: (threadId: HostThreadId, archived: boolean) => Promise<TRecord>;
  readonly buildExternalThread: (live: TLive, saved: TRecord) => unknown;
  readonly releaseArchivedLive: (live: TLive) => void;
  readonly hasActiveOfficialTurn: (threadId: HostThreadId) => boolean;
  readonly handleOfficialArchiveViaClient: (
    threadId: HostThreadId,
  ) => Promise<{ result?: unknown } | { error: { code: number; message: string } }>;
  readonly requestOfficial: (
    method: string,
    params: JsonObject,
    waitForReady?: boolean,
  ) => Promise<JsonObject>;
  readonly noteExternalThread?: (threadId: HostThreadId) => void;
  readonly emitThreadArchived: (threadId: HostThreadId) => Promise<void>;
  readonly confirmNativeThreadArchivedState: (
    threadId: HostThreadId,
  ) => Promise<{ confirmed: boolean }>;
  readonly forgetDeletedThread: (threadId: HostThreadId) => Promise<void>;
}

export async function archiveGroupMemberThread<
  TRecord extends ExternalDraftRecordLike,
  TLive extends ExternalLiveThreadLike<TRecord>,
>(
  ctx: GroupMemberArchiveContext<TRecord, TLive>,
  threadId: HostThreadId,
  harnessId: HarnessId,
): Promise<GroupMemberArchiveResult> {
  if (harnessId !== "codex") {
    return ctx.runDesktopRequest(threadId, () =>
      ctx.runExternalIdleOperation(threadId, async () => {
        const existing = await ctx.findRecord(threadId);
        if (!existing || existing.archived) return { archived: false, alreadyArchived: true };
        const live = ctx.getLive(threadId);
        if (
          (live &&
            (ctx.isExternalBusy(live) ||
              live.session.hasBackgroundWork?.() === true ||
              ctx.hasOpenDetachedCommands?.(live) === true)) ||
          ctx.hasRunningSubagents?.(threadId) === true ||
          ctx.isExternalQueued(threadId)
        ) {
          return { archived: false, busy: true };
        }
        if (await discardUnstartedExternalDraft(ctx, threadId, { throwOnDeleteError: true })) {
          return { archived: true, discarded: true };
        }
        const saved = await ctx.setExternalArchived(threadId, true);
        if (live) {
          live.record = saved;
          live.thread = ctx.buildExternalThread(live, saved);
        }
        ctx.noteExternalThread?.(saved.hostThreadId);
        await ctx.emitThreadArchived(saved.hostThreadId);
        if (live) ctx.releaseArchivedLive(live);
        return { archived: true };
      }),
    );
  }
  return ctx.runDesktopRequest(threadId, async () => {
    if (ctx.hasActiveOfficialTurn(threadId)) {
      return { archived: false, busy: true };
    }
    let archiveError: { code: number; message: string } | undefined;
    if (ctx.externalOnly) {
      const reply = await ctx.handleOfficialArchiveViaClient(threadId);
      if (!("error" in reply)) {
        if (isPlainRecord(reply.result) && reply.result.deleted === true) {
          return { archived: true, discarded: true };
        }
        return { archived: true };
      }
      archiveError = reply.error;
    } else {
      const official = await ctx.requestOfficial("thread/archive", { threadId }, false);
      if (!("error" in official)) {
        const result = isPlainRecord(official.result) ? official.result : undefined;
        if (result?.deleted === true) {
          return { archived: true, discarded: true };
        }
        await ctx.emitThreadArchived(threadId);
        return { archived: true };
      }
      const errObj = isPlainRecord(official.error) ? official.error : undefined;
      archiveError = {
        code: typeof errObj?.code === "number" ? errObj.code : -32603,
        message: typeof errObj?.message === "string" ? errObj.message : "Failed to archive Thread",
      };
    }
    if (isNoRolloutFoundError(threadId, archiveError)) {
      const confirmed = await ctx
        .confirmNativeThreadArchivedState(threadId)
        .catch(() => ({ confirmed: false }));
      if (confirmed.confirmed) {
        return { archived: false, alreadyArchived: true };
      }
      const recovered = await recoverZeroTurnOfficialHandoffArchive({
        threadId,
        archiveError,
        hasThreadHandoff: async () => true,
        confirmArchived: (id) => ctx.confirmNativeThreadArchivedState(id as HostThreadId),
        requestOfficial: (method, params) => ctx.requestOfficial(method, params, false),
        forgetDeletedThread: (id) => ctx.forgetDeletedThread(id as HostThreadId),
        notifyDeleted: (id) => ctx.notifyDeletedThread(id as HostThreadId),
      });
      if (recovered) {
        return { archived: true, discarded: true };
      }
    }
    throw new DelegationControlError(
      "DELEGATION_FAILED",
      archiveError.message || "Failed to archive Thread",
    );
  });
}

export function createDelegationGroupHandlers(
  groups: GroupRoomHost,
  waitForPlugins: () => Promise<void>,
  activeNativeThreadIds: () => string[],
): NonNullable<DelegationControlApi["groups"]> {
  return {
    listForThread: (threadId, callerThreadId) => groups.listForThread(threadId, callerThreadId),
    checkFromCli: (roomId, caller) =>
      waitForPlugins().then(() => groups.checkFromCli(roomId, caller)),
    createFromCli: (input, callerThreadId) =>
      waitForPlugins().then(() => groups.createFromCli(input, callerThreadId)),
    addMemberFromCli: (input) => waitForPlugins().then(() => groups.addMemberFromCli(input)),
    removeMemberFromCli: (input) => groups.removeMemberFromCli(input),
    deleteFromCli: (input) => groups.deleteFromCli(input),
    read: (input, callerThreadId) => groups.read(input, callerThreadId),
    readMemoryFromCli: (input, callerThreadId) => groups.readMemoryFromCli(input, callerThreadId),
    updateMemoryFromCli: (input, callerThreadId) =>
      groups.updateMemoryFromCli(input, callerThreadId),
    postFromCli: (input, handles, threadId) => groups.postFromCli(input, handles, threadId),
    rebindMemberFromCli: (input) => groups.rebindMemberFromCli(input),
    resetMemberFromCli: (input) => groups.resetMemberFromCli(input),
    resetMembers: (input) => groups.resetMembers(input),
    activeNativeThreadIds,
  };
}

export function createRemoteGroupMemberHooks(
  remoteGroupMembers: RemoteGroupMemberCoordinator,
  maintenanceOperation: <T>(work: () => Promise<T>) => Promise<T>,
) {
  return {
    isPeerKnownOffline: (...args: Parameters<RemoteGroupMemberCoordinator["isPeerKnownOffline"]>) =>
      remoteGroupMembers.isPeerKnownOffline(...args),
    getRemoteRole: (...args: Parameters<RemoteGroupMemberCoordinator["getRole"]>) =>
      remoteGroupMembers.getRole(...args),
    getRemoteThread: (...args: Parameters<RemoteGroupMemberCoordinator["getThread"]>) =>
      remoteGroupMembers.getThread(...args),
    createRemoteThread: (...args: Parameters<RemoteGroupMemberCoordinator["createThread"]>) =>
      maintenanceOperation(() => remoteGroupMembers.createThread(...args)),
    startRemoteTurn: (...args: Parameters<RemoteGroupMemberCoordinator["startTurn"]>) =>
      maintenanceOperation(() => remoteGroupMembers.startTurn(...args)),
    inspectRemoteCwd: (...args: Parameters<RemoteGroupMemberCoordinator["inspectCwd"]>) =>
      remoteGroupMembers.inspectCwd(...args),
    trackRemoteMember: (...args: Parameters<RemoteGroupMemberCoordinator["trackMember"]>) => {
      remoteGroupMembers.trackMember(...args);
    },
    untrackRemoteMember: (...args: Parameters<RemoteGroupMemberCoordinator["untrackMember"]>) => {
      remoteGroupMembers.untrackMember(...args);
    },
    cancelRemoteMonitor: (...args: Parameters<RemoteGroupMemberCoordinator["cancelMonitor"]>) => {
      remoteGroupMembers.cancelMonitor(...args);
    },
    cancelRemoteRoomMonitors: (
      ...args: Parameters<RemoteGroupMemberCoordinator["cancelRoomMonitors"]>
    ) => {
      remoteGroupMembers.cancelRoomMonitors(...args);
    },
  };
}

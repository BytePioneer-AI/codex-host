import type { WatchSetSnapshot } from "./delegation-watch-set.js";
import type {
  HarnessAccountInspectResult,
  HarnessModelRef,
  SessionsRecycleResult,
  ThreadHandoffReturnResult,
} from "@codexhost/shared-contracts";

import type { DelegationCliCommand } from "./delegation-cli-help.js";
import { formatDelegationModel } from "./delegation-model-argument.js";
import {
  type DelegationStartResult,
  type DelegationThreadListResult,
  type DelegationThreadSnapshot,
  type HarnessAccountCliListResult,
  type HarnessInspectResult,
  type ThreadAnswerResult,
  type ThreadCancelResult,
  type ThreadSendMailboxResult,
  type ThreadSendResult,
  type ThreadUnwatchResult,
  type ThreadWatchListResult,
  type ThreadWatchResult,
} from "./delegation-types.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import { remoteThreadLink } from "./remote-peer-delegation.js";

/** A Thread as a link; a synthetic origin (external client or remote peer) is shown as is. */
function targetLink(identifier: string, hostId?: string): string {
  return isSyntheticOrigin(identifier) ? identifier : threadLink(identifier, hostId);
}

export type DelegationCliFormat = "json" | "compact" | "text";

/** One readable Account line: unavailable, or the email (else label) with the plan. */
export function accountSummary(account: HarnessAccountInspectResult["account"]): string {
  if (!account) return "unavailable";
  return [
    account.email ?? account.label ?? "signed in",
    account.plan ? `plan ${account.plan}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function accountRow(inspection: HarnessAccountInspectResult): {
  harnessId: string;
  harnessName: string;
  account: string;
} {
  return {
    harnessId: inspection.harnessId,
    harnessName: inspection.harnessName,
    account: accountSummary(inspection.account),
  };
}

function threadLink(threadId: string, hostId?: string): string {
  return hostId && hostId !== "local"
    ? remoteThreadLink(threadId, hostId)
    : `codex://threads/${threadId}`;
}

function watchOutput(watch: DelegationStartResult["watch"] | ThreadSendMailboxResult["watch"]): {
  watch?: unknown;
} {
  if (!watch) return {};
  if (watch.state === "notRegistered") return { watch };
  return {
    watch: {
      state: watch.state,
      notify: targetLink(watch.notifyThreadId),
      timeoutMs: watch.timeoutMs,
      ...("pendingQuestions" in watch && watch.pendingQuestions?.length
        ? { pendingQuestions: watch.pendingQuestions }
        : {}),
    },
  };
}

export function jsonDelegationOutput(command: DelegationCliCommand, body: unknown): unknown {
  if (command !== "harness inspect") return body;
  const result = body as HarnessInspectResult;
  if (result.inspection.status !== "ready") return body;
  const { catalog } = result.inspection;
  const displayRef = (ref: HarnessModelRef) => ({ id: formatDelegationModel(ref) });
  return {
    ...result,
    inspection: {
      ...result.inspection,
      catalog: {
        ...catalog,
        models: catalog.models.map((model) => ({
          ...model,
          ref: displayRef(model.ref),
          ...(model.fastModel ? { fastModel: displayRef(model.fastModel) } : {}),
        })),
        ...(catalog.defaultModel ? { defaultModel: displayRef(catalog.defaultModel) } : {}),
      },
    },
  };
}

function inspectOutput({ harnessId, inspection }: HarnessInspectResult): unknown {
  if (inspection.status !== "ready") return { harnessId, ...inspection };
  const { catalog } = inspection;
  return {
    harnessId,
    status: inspection.status,
    models: catalog.models.flatMap(({ ref, label, fastModel, supportedThinkingOptionIds }) => [
      {
        id: formatDelegationModel(ref),
        label,
        ...(supportedThinkingOptionIds ? { thinking: supportedThinkingOptionIds } : {}),
      },
      ...(fastModel
        ? [
            {
              id: formatDelegationModel(fastModel),
              label: `${label} (Fast)`,
              ...(supportedThinkingOptionIds ? { thinking: supportedThinkingOptionIds } : {}),
            },
          ]
        : []),
    ]),
    ...(catalog.defaultModel ? { defaultModel: formatDelegationModel(catalog.defaultModel) } : {}),
    thinkingOptions: catalog.thinkingOptions,
    ...(catalog.thinkingOptionsScope === "activeModel"
      ? { thinkingOptionsScope: catalog.thinkingOptionsScope }
      : {}),
    ...(catalog.defaultThinkingOptionId
      ? { defaultThinkingOptionId: catalog.defaultThinkingOptionId }
      : {}),
    capabilities: inspection.capabilities,
  };
}

function snapshotOutput(
  snapshot: DelegationThreadSnapshot & { timedOut?: boolean },
  view: "result" | "messages",
): unknown {
  const common = {
    thread: snapshot.hostId
      ? `thread://${snapshot.threadId}?hostId=${encodeURIComponent(snapshot.hostId)}`
      : threadLink(snapshot.threadId),
    harnessId: snapshot.harnessId,
    status: snapshot.status,
    ...(snapshot.timedOut !== undefined ? { timedOut: snapshot.timedOut } : {}),
    ...(snapshot.pendingQuestions !== undefined
      ? { pendingQuestions: snapshot.pendingQuestions }
      : {}),
  };
  if (view === "messages") {
    return {
      ...common,
      totalTurns: snapshot.totalTurns,
      from: snapshot.from,
      to: snapshot.to,
      turns: (snapshot.turns ?? []).map(({ turnNumber, status, messages }) => ({
        turnNumber,
        status,
        messages: messages.map(({ role, phase, text }) => ({
          role,
          ...(phase ? { phase } : {}),
          text,
        })),
      })),
      ...(snapshot.result.message ? { error: snapshot.result.message } : {}),
    };
  }
  const progress = snapshot.progress.filter(({ text }) => text.trim()).at(-1)?.text;
  return {
    ...common,
    result: snapshot.result,
    ...(snapshot.status === "running" && progress ? { progress } : {}),
  };
}

export function compactDelegationOutput(
  command: DelegationCliCommand,
  body: unknown,
  view: "result" | "messages" = "result",
): unknown {
  switch (command) {
    case "host list":
    case "host info":
    case "project list":
    case "thread file":
    case "thread export":
    case "harness list":
      return body;
    case "harness inspect":
      return inspectOutput(body as HarnessInspectResult);
    case "harness recycle": {
      const result = body as SessionsRecycleResult;
      return result.accounts ? { ...result, accounts: result.accounts.map(accountRow) } : result;
    }
    case "harness account list": {
      const result = body as HarnessAccountCliListResult;
      return { accounts: result.accounts.map(accountRow) };
    }
    case "delegate start": {
      const result = body as DelegationStartResult;
      const effective = result.configuration?.effective;
      const model = effective?.effectiveModel
        ? formatDelegationModel(effective.effectiveModel)
        : effective?.resolvedModelLabel;
      return {
        thread: result.deepLink,
        harnessId: result.harnessId,
        status: result.status,
        ...(result.cwd ? { cwd: result.cwd } : {}),
        ...(result.worktree ? { worktree: result.worktree } : {}),
        ...(result.parentThreadId
          ? {
              parent: targetLink(result.parentThreadId),
            }
          : {}),
        ...(model ? { model } : {}),
        ...(effective?.effectiveThinkingOptionId
          ? { thinking: effective.effectiveThinkingOptionId }
          : {}),
        ...watchOutput(result.watch),
      };
    }
    case "thread handback": {
      const {
        threadId,
        handoffReturn,
        reboundGroups,
        groupRebindFailures,
        reboundWatches,
        inFlightWatches,
        watchRebindFailures,
      } = body as ThreadHandoffReturnResult;
      return {
        thread: threadLink(threadId),
        source: threadLink(handoffReturn.sourceThreadId),
        includedTurns: handoffReturn.includedTurns,
        omittedTurns: handoffReturn.omittedTurns,
        ...(reboundGroups ? { reboundGroups } : {}),
        ...(groupRebindFailures ? { groupRebindFailures } : {}),
        ...(reboundWatches ? { reboundWatches } : {}),
        ...(inFlightWatches ? { inFlightWatches } : {}),
        ...(watchRebindFailures ? { watchRebindFailures } : {}),
      };
    }
    case "thread send": {
      const result = body as ThreadSendResult | ThreadSendMailboxResult;
      return {
        thread: threadLink(result.threadId, result.hostId),
        harnessId: result.harnessId,
        status: result.status,
        ...(result.delivery ? { delivery: result.delivery } : {}),
        ...watchOutput(result.watch),
      };
    }
    case "thread cancel": {
      const result = body as ThreadCancelResult;
      return {
        thread: threadLink(result.threadId, result.hostId),
        harnessId: result.harnessId,
        cancelRequested: result.cancelled,
      };
    }
    case "thread read":
    case "thread wait":
      return snapshotOutput(body as DelegationThreadSnapshot, view);
    case "thread answer": {
      const result = body as ThreadAnswerResult;
      return {
        thread: threadLink(result.threadId, result.hostId),
        interaction: result.interactionId,
        turn: result.turnId,
        harnessId: result.harnessId,
        status: result.status,
      };
    }
    case "thread unwatch-all":
      return body;
    case "thread watch-all": {
      const { notifyThreadId, members, ...rest } = body as WatchSetSnapshot;
      return {
        ...rest,
        notify: targetLink(notifyThreadId),
        members: members.map(({ threadId, hostId, ...m }) => ({
          thread: threadLink(threadId, hostId),
          ...m,
        })),
      };
    }
    case "thread watch": {
      const result = body as ThreadWatchResult;
      return {
        thread: threadLink(result.threadId, result.hostId),
        notify: targetLink(result.notifyThreadId),
        state: result.state,
        status: result.status,
        timeoutMs: result.timeoutMs,
        ...(result.pendingQuestions?.length ? { pendingQuestions: result.pendingQuestions } : {}),
      };
    }
    case "thread unwatch": {
      const result = body as ThreadUnwatchResult;
      return {
        notify: targetLink(result.notifyThreadId),
        ...(result.threadId ? { thread: threadLink(result.threadId) } : {}),
        removed: result.removed.map(({ threadId, state }) => ({
          thread: threadLink(threadId),
          state,
        })),
        inFlight: result.inFlight.map(({ threadId }) => threadLink(threadId)),
      };
    }
    case "thread watches": {
      const result = body as ThreadWatchListResult;
      return {
        ...(result.watchSets ? { watchSets: result.watchSets } : {}),
        watches: result.watches.map(
          ({
            hostId,
            threadId,
            notifyThreadId,
            state,
            outcome,
            turnId,
            reason,
            interactionId,
            taskName,
            threadStatus,
            watchedForMs,
            message,
            from,
          }) => ({
            thread: threadLink(threadId, hostId),
            notify: targetLink(notifyThreadId),
            state,
            ...(outcome ? { outcome } : {}),
            ...(outcome === "needsInput" && turnId ? { turn: turnId } : {}),
            ...(outcome === "needsInput" && interactionId ? { interaction: interactionId } : {}),
            ...(reason ? { reason } : {}),
            ...(taskName ? { taskName } : {}),
            ...(threadStatus ? { threadStatus } : {}),
            ...(watchedForMs !== undefined ? { watchedForMs } : {}),
            ...(message !== undefined ? { message } : {}),
            ...(from ? { from: targetLink(from) } : {}),
          }),
        ),
      };
    }
    case "thread list": {
      const result = body as DelegationThreadListResult;
      return {
        threads: result.threads.map(
          ({
            hostId,
            deepLink,
            harnessId,
            status,
            title,
            cwd,
            parentThreadId,
            model,
            thinking,
            turnCount,
            turnStartedAt,
          }) => ({
            thread: deepLink,
            harnessId,
            status,
            ...(title ? { title } : {}),
            ...(cwd ? { cwd } : {}),
            ...(parentThreadId
              ? { parent: targetLink(parentThreadId, hostId ?? result.hostId) }
              : {}),
            ...(model ? { model } : {}),
            ...(thinking ? { thinking } : {}),
            ...(turnCount !== undefined ? { turnCount } : {}),
            ...(turnStartedAt ? { turnStartedAt } : {}),
          }),
        ),
        nextCursor: result.nextCursor,
      };
    }
  }
}

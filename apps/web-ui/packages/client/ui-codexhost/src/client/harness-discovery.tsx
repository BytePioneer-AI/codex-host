/** Web product discovery over the existing slash menu and shared Harness catalog. */
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-model-selection/client";
import type {} from "@deepseek-ai/dsh-client-ui-commands/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InputTriggerCandidate,
  InputTriggerCrumb,
  InputTriggerPick,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { formatDelegationMentionLink } from "@codexhost/shared-contracts/mentions";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts/remote-peers";
import type { HarnessCommandDescriptor, HarnessCommandCatalog } from "@codexhost/shared-contracts";
import {
  harnessIconSources,
  RemotePluginIcon,
  IconDataOutlineRegular,
  type IconProps,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { harnessCommandApi } from "./api.ts";
import { clearGroupModelCatalogCache } from "./groups/api.ts";
import { clearSideChatModelCatalogCache } from "./related-threads/related-threads-api.ts";
import { HARNESS_COMMAND_SOURCE, harnessCommandReference } from "./harness-command-reference.ts";
import {
  readPersistedHarnessCommandSnapshot,
  writePersistedHarnessCommandSnapshot,
} from "./harness-command-cache-storage.ts";
import {
  DEFAULT_MODEL_VALUE,
  DEFAULT_THINKING_VALUE,
  HarnessModelCatalogCache,
  MODEL_VALUE_PREFIX,
  RETRY_MODELS_VALUE,
  THINKING_VALUE_PREFIX,
  buildModelDrillCandidates,
  buildThinkingDrillCandidates,
  type DrillLocaleBindings,
  type DrillModelOption,
} from "./harness-model-drill.ts";
import { registerRemoteHostDelegation } from "./remote-host-delegation.tsx";
import { SessionCatalogCache } from "./session-catalog-cache.ts";
import type {} from "./HostConnectionStatus.tsx";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    nativeDiscovery: boolean | null;
  }
}
const AGENTS = "codexhost-delegation";
const AGENT_ROOT_CRUMB = "__agents_root__";
const AGENT_MODEL_CRUMB = "__agent_models__";
const AGENT_THINKING_CRUMB = "__agent_thinking__";

type AgentDrillState =
  | {
      readonly level: "model";
      readonly harnessId: string;
      readonly harnessName: string;
      readonly hostId: string;
      readonly cwd?: string;
    }
  | {
      readonly level: "thinking";
      readonly harnessId: string;
      readonly harnessName: string;
      readonly hostId: string;
      readonly cwd?: string;
      readonly model: DrillModelOption;
    };

type CommandSnapshot = {
  catalog: HarnessCommandCatalog;
  reserved: ReadonlySet<string>;
  reservedComplete?: boolean;
};

function commandSnapshotsEqual(left: CommandSnapshot, right: CommandSnapshot): boolean {
  if (left.reserved.size !== right.reserved.size) return false;
  for (const name of left.reserved) {
    if (!right.reserved.has(name)) return false;
  }
  const a = left.catalog;
  const b = right.catalog;
  if (a.source !== b.source) return false;
  const aWarnings = a.warnings ?? [];
  const bWarnings = b.warnings ?? [];
  if (aWarnings.length !== bWarnings.length) return false;
  for (let i = 0; i < aWarnings.length; i++) {
    if (aWarnings[i] !== bWarnings[i]) return false;
  }
  if (a.commands.length !== b.commands.length) return false;
  for (let i = 0; i < a.commands.length; i++) {
    const ca = a.commands[i];
    const cb = b.commands[i];
    if (
      ca?.id !== cb?.id ||
      ca?.invocation !== cb?.invocation ||
      ca?.label !== cb?.label ||
      ca?.description !== cb?.description ||
      ca?.argumentMode !== cb?.argumentMode ||
      ca?.kind !== cb?.kind
    ) {
      return false;
    }
  }
  return true;
}

export function registerHarnessDiscovery(ctx: Context): void {
  const connection = ctx.get("connection") as ConnectionHandle;
  const selected = new WeakMap<
    InputTriggerCandidate,
    { command: HarnessCommandDescriptor; token: object }
  >();
  const pending = new Set<SessionId>();
  const listeners = new Set<() => void>();
  const t = ctx.locale.bind("codexhostImport");
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const hostIdOf = (id: SessionId) =>
    ctx.sessions.list.getSnapshot().byId[id]?.projectionValues?.threadReference?.hostId ?? "local";
  const isLocal = (id: SessionId) => hostIdOf(id) === "local";
  const isRemotePeer = (id: SessionId) => hostIdOf(id).startsWith(REMOTE_PEER_HOST_ID_PREFIX);
  const harnessIdOf = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    return (
      (row?.blank ? row.projectionValues?.modelSelection?.next?.provider : undefined) ??
      row?.projectionValues?.harnessIdentity?.id
    );
  };
  const connectionStateOf = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    return (
      row?.projectionValues?.nativeConnection?.state ?? row?.projectionValues?.remoteHost?.state
    );
  };
  const isDirectCommand = (command: HarnessCommandDescriptor) =>
    command.argumentMode === "none" ||
    command.invocation === "/compact" ||
    command.invocation === "/compress";
  const supported = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    if (!row || ctx.sessions.subagentAddress(id) !== undefined) return false;
    if (!isLocal(id) && !isRemotePeer(id)) return false;
    // Drafts have no Thread yet; the Host reads static/cached commands (or official Codex Skills) for the draft's Harness and cwd.
    if (row.blank) return Boolean(harnessIdOf(id));
    return row.projectionValues?.nativeDiscovery === true;
  };
  const directoryOf = (id: SessionId) => {
    if (!ctx.sessions.scope(id) || !ctx.sessions.binding(id)) return undefined;
    try {
      return ctx.modelDirectories.directoryFor(id);
    } catch {
      return undefined;
    }
  };
  const delegationGroupsOf = (id: SessionId) => {
    if (isRemotePeer(id)) {
      return directoryOf(id)?.store.getSnapshot().harnesses ?? [];
    }
    return ctx.modelDirectories.harnessCatalog.getSnapshot().value?.groups ?? [];
  };
  const supportsDelegation = (id: SessionId) => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    if (!row || ctx.sessions.subagentAddress(id) !== undefined) return false;
    if (isRemotePeer(id)) {
      if (connectionStateOf(id) !== "connected") return false;
      return row.blank || row.projectionValues?.nativeDiscovery === true;
    }
    if (!isLocal(id)) return false;
    if (row.blank) return harnessIdOf(id) != null;
    return row.projectionValues?.nativeDiscovery === true;
  };
  const reason = (id: SessionId): string | undefined => {
    const row = ctx.sessions.list.getSnapshot().byId[id];
    if (
      !connection.generation.getSnapshot() ||
      row?.projectionValues?.nativeConnection?.state === "reconnecting" ||
      (isRemotePeer(id) && connectionStateOf(id) !== "connected")
    )
      return t("discovery.offline");
    if (row?.blank) return t("discovery.requiresConversation");
    if (pending.has(id)) return t("discovery.pending");
    if (row?.running) return t("discovery.busy");
    return undefined;
  };
  const input = (id: SessionId) => {
    const scope = ctx.sessions.scope(id);
    return scope?.get("conversation")?.input.for(scope);
  };
  const notify = (id: SessionId, text: string) => input(id)?.notify("error", text);
  const keyOf = (id: SessionId) => {
    const session = ctx.sessions.list.getSnapshot().byId[id];
    return `${hostIdOf(id)}\0${harnessIdOf(id) ?? ""}\0${session?.blank ? `draft:${session.cwd ?? ""}` : `thread:${session?.cwd ?? ""}`}`;
  };
  const hydrateSnapshot = (id: SessionId): CommandSnapshot | undefined => {
    const harnessId = harnessIdOf(id);
    if (!harnessId) return undefined;
    return readPersistedHarnessCommandSnapshot({
      hostId: hostIdOf(id),
      harnessId,
      cwd: sessionCwdOf(id),
    });
  };
  const cache = new SessionCatalogCache<CommandSnapshot>({
    keyOf,
    allowSwr: () => true,
    fetch: async (id) => {
      let reservedComplete = true;
      const [catalog, reserved] = await Promise.all([
        harnessCommandApi.inspect(id),
        ctx.commandUi.reservedNames({ sessionId: id }).catch(() => {
          reservedComplete = false;
          const localNames =
            typeof (ctx.commandUi as { localReservedNames?: unknown }).localReservedNames ===
            "function"
              ? (
                  ctx.commandUi as {
                    localReservedNames(session: { sessionId: SessionId }): ReadonlySet<string>;
                  }
                ).localReservedNames({ sessionId: id })
              : undefined;
          const prior = cache.get(id)?.resolved?.reserved ?? hydrateSnapshot(id)?.reserved;
          return new Set<string>([...(prior ?? []), ...(localNames ?? [])]);
        }),
      ]);
      return { catalog, reserved, reservedComplete };
    },
    equals: commandSnapshotsEqual,
    hydrate: hydrateSnapshot,
    persist: (id, snapshot) => {
      if (snapshot.reservedComplete === false) return;
      const harnessId = harnessIdOf(id);
      if (!harnessId) return;
      writePersistedHarnessCommandSnapshot(
        {
          hostId: hostIdOf(id),
          harnessId,
          cwd: sessionCwdOf(id),
        },
        snapshot,
      );
    },
    onChange: changed,
  });
  const subscribe = ({ sessionId }: { sessionId: SessionId }, listener: () => void) => {
    listeners.add(listener);
    const off = ctx.sessions.list.subscribe(listener);
    const catalogOff = isRemotePeer(sessionId)
      ? (directoryOf(sessionId)?.store.subscribe(listener) ?? (() => {}))
      : ctx.modelDirectories.harnessCatalog.subscribe(listener);
    return () => {
      listeners.delete(listener);
      off();
      catalogOff();
      cache.delete(sessionId);
    };
  };
  const modelCatalogCache = new HarnessModelCatalogCache();
  const drilledAgent = new Map<SessionId, AgentDrillState>();
  const sessionCwdOf = (id: SessionId): string | undefined => {
    const cwd = ctx.sessions.list.getSnapshot().byId[id]?.cwd;
    return typeof cwd === "string" && cwd.trim().length > 0 ? cwd : undefined;
  };
  const drillCopyFor = (agentName: string): DrillLocaleBindings => ({
    selectThinking: t("discovery.selectThinking"),
    defaultModel: t("discovery.defaultModel", { agent: agentName }),
    defaultModelDesc: t("discovery.defaultModelDesc"),
    defaultThinking: t("discovery.defaultThinking"),
    defaultThinkingDesc: t("discovery.defaultThinkingDesc"),
    defaultBadge: t("discovery.defaultBadge"),
    retryModels: t("discovery.retryModels"),
    noModels: t("discovery.noModels"),
  });
  ctx.effect(
    () =>
      connection.generation.subscribe(() => {
        cache.markAllStale();
        modelCatalogCache.clear();
        clearGroupModelCatalogCache();
        clearSideChatModelCatalogCache();
        changed();
      }),
    "ui-codexhost: browser connection generation",
  );
  ctx.effect(
    () =>
      ctx.remote.$on("codexhost/harness-inspection-changed", () => {
        clearGroupModelCatalogCache();
        clearSideChatModelCatalogCache();
      }),
    "ui-codexhost: invalidate model catalog caches on harness inspection change",
  );
  ctx.effect(
    () =>
      ctx.remote.$on("codexhost/skills/changed", () => {
        cache.markStale();
      }),
    "ui-codexhost: skills changed invalidation",
  );
  const lastConnectionStates = new Map<SessionId, string | undefined>();
  // Native Host reconnects, draft Harness switches, and draft-to-Thread transitions are projected independently of the browser transport.
  ctx.effect(
    () =>
      ctx.sessions.list.subscribe(() => {
        cache.reconcileKeys();
        let reconnected = false;
        const byId = ctx.sessions.list.getSnapshot().byId;
        for (const id of lastConnectionStates.keys()) {
          if (!(id in byId)) lastConnectionStates.delete(id);
        }
        for (const id of Object.keys(byId) as SessionId[]) {
          const nextState = connectionStateOf(id);
          const prevState = lastConnectionStates.get(id);
          if (prevState !== undefined && prevState !== nextState && nextState === "connected") {
            reconnected = true;
          }
          lastConnectionStates.set(id, nextState);
        }
        if (reconnected) cache.markAllStale();
      }),
    "ui-codexhost: discovery connection generation",
  );

  const execute = (pick: InputTriggerPick, commandId: string) => {
    const id = pick.session.sessionId;
    const disabled = reason(id);
    if (!supported(id) || disabled) {
      notify(id, disabled ?? t("discovery.stale"));
      return;
    }
    const scope = ctx.sessions.scope(id);
    const composer = input(id);
    if (!scope || composer?.state.getSnapshot().draftRev !== pick.span.draftRev) return;
    if (
      pick.span.start !== pick.span.end &&
      scope.bail(scope, "slash/input-consume-token", {
        guard: { kind: "span", span: pick.span },
      }) !== true
    )
      return;
    pending.add(id);
    changed();
    // Never resend after an uncertain write. Accepted is admission; the Thread renders progress.
    void harnessCommandApi
      .execute(id, commandId)
      .catch((error: unknown) =>
        notify(
          id,
          `${t("discovery.unconfirmed")} ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        pending.delete(id);
        changed();
      });
  };

  const buildCommandRows = (
    sessionId: SessionId,
    snapshot: CommandSnapshot,
    snapshotToken: object,
    query: string,
    revalidateError?: unknown,
  ): { rows: InputTriggerCandidate[]; matchCount: number } => {
    const { catalog, reserved } = snapshot;
    const codex = harnessIdOf(sessionId) === "codex";
    const rows: InputTriggerCandidate[] = catalog.commands
      .filter((command) =>
        `${command.invocation} ${command.label}`.toLocaleLowerCase().includes(query),
      )
      .map((command) => {
        const nativeCodexSkill = codex && command.kind === "skill";
        const disabledReason = reserved.has(command.invocation)
          ? t("discovery.conflict")
          : isDirectCommand(command)
            ? reason(sessionId)
            : undefined;
        const row: InputTriggerCandidate = {
          name: command.invocation,
          label: nativeCodexSkill ? command.label.replace(/^\/?skill:/iu, "") : command.label,
          showAlias: !nativeCodexSkill,
          value: command.id,
          section: t(nativeCodexSkill ? "discovery.skills" : "discovery.commands"),
          description: command.description,
          ...(disabledReason ? { disabledReason } : {}),
        };
        selected.set(row, { command, token: snapshotToken });
        return row;
      });
    const matchCount = rows.length;
    if (revalidateError !== undefined)
      rows.push({
        name: t("discovery.retry"),
        value: "retry",
        section: t("discovery.commands"),
        description: `${t("discovery.failed")} ${revalidateError instanceof Error ? revalidateError.message : String(revalidateError)}`,
      });
    if (catalog.warnings?.length && !query)
      rows.push({
        name: t("discovery.retry"),
        value: "retry",
        section: t("discovery.commands"),
        description: catalog.warnings.join("\n"),
      });
    if (catalog.source === "static" && !query)
      rows.push({
        name: t("discovery.static"),
        disabledReason: t("discovery.static"),
        section: t("discovery.commands"),
      });
    if (!catalog.commands.length && !query && catalog.source !== "static")
      rows.push({
        name: t("discovery.empty"),
        disabledReason: t("discovery.empty"),
        section: t("discovery.commands"),
      });
    return {
      rows: codex
        ? rows.toSorted(
            (a, b) =>
              Number(a.section === t("discovery.skills")) -
              Number(b.section === t("discovery.skills")),
          )
        : rows,
      matchCount,
    };
  };

  ctx.effect(
    () =>
      ctx.inputTriggers.registerSource({
        trigger: "/",
        aliases: ["#", "@"],
        name: HARNESS_COMMAND_SOURCE,
        codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
        launcher: "command",
        order: 20,
        showGroupTitle: false,
        warm: ({ sessionId }) => {
          if (!supported(sessionId) || !connection.generation.getSnapshot()) return;
          cache.warm(sessionId);
        },
        subscribeCandidates: subscribe,
        candidates: async ({ sessionId }, req) => {
          if (!supported(sessionId)) return [];
          const query = req.query.toLocaleLowerCase();
          const entry = cache.ensure(sessionId, req.menuEpoch);
          if (!connection.generation.getSnapshot()) {
            if (entry.resolved !== undefined && entry.snapshotToken !== undefined) {
              return buildCommandRows(sessionId, entry.resolved, entry.snapshotToken, query).rows;
            }
            return [
              {
                name: t("discovery.retry"),
                value: "retry",
                section: t("discovery.commands"),
                description: t("discovery.offline"),
              },
            ];
          }
          const shouldRevalidate = cache.needsRevalidation(entry, req.menuEpoch);
          if (entry.resolved !== undefined && entry.snapshotToken !== undefined) {
            const { rows, matchCount } = buildCommandRows(
              sessionId,
              entry.resolved,
              entry.snapshotToken,
              query,
              shouldRevalidate || entry.inFlight !== undefined ? undefined : entry.lastError?.error,
            );
            if (
              query.length > 0 &&
              matchCount === 0 &&
              (shouldRevalidate || entry.inFlight !== undefined)
            ) {
              try {
                const fresh = await cache.fetch(sessionId, entry, req.menuEpoch);
                if (cache.get(sessionId) !== entry || !supported(sessionId)) return [];
                return buildCommandRows(
                  sessionId,
                  fresh,
                  entry.snapshotToken ?? {},
                  query,
                  entry.lastError?.error,
                ).rows;
              } catch (error) {
                if (cache.get(sessionId) !== entry || !supported(sessionId)) return [];
                return buildCommandRows(
                  sessionId,
                  entry.resolved,
                  entry.snapshotToken,
                  query,
                  error,
                ).rows;
              }
            }
            if (shouldRevalidate) {
              void cache.fetch(sessionId, entry, req.menuEpoch, true).catch(() => undefined);
            } else if (entry.inFlight !== undefined) {
              cache.notifyOnSettle(entry);
            }
            return rows;
          }
          try {
            if (
              entry.lastError &&
              req.menuEpoch !== undefined &&
              entry.lastError.epoch === req.menuEpoch &&
              !entry.needsRevalidate
            ) {
              throw entry.lastError.error;
            }
            const fresh = await cache.fetch(sessionId, entry, req.menuEpoch);
            if (cache.get(sessionId) !== entry || !supported(sessionId)) return [];
            return buildCommandRows(sessionId, fresh, entry.snapshotToken ?? {}, query).rows;
          } catch (error) {
            if (cache.get(sessionId) !== entry) return [];
            return [
              {
                name: t("discovery.retry"),
                value: "retry",
                section: t("discovery.commands"),
                description: `${t("discovery.failed")} ${error instanceof Error ? error.message : String(error)}`,
              },
            ];
          }
        },
        onPick: (pick) => {
          const id = pick.session.sessionId;
          if (!supported(id)) {
            notify(id, t("discovery.stale"));
            return "handled";
          }
          if (pick.candidate.value === "retry") {
            cache.delete(id);
            return "refresh";
          }
          // Rows carry stable IDs. Re-read the exact snapshot synchronously before any edit or write.
          const commandId = pick.candidate.value;
          if (!commandId) return "handled";
          if (pick.candidate.disabledReason) return "handled";
          // Descriptor metadata is retained alongside the row, never guessed from its label.
          const snapshot = selected.get(pick.candidate);
          const command = cache.isCurrentToken(id, snapshot?.token) ? snapshot?.command : undefined;
          if (!command) {
            notify(id, t("discovery.stale"));
            return "handled";
          }
          if (isDirectCommand(command)) {
            execute(pick, commandId);
            return "handled";
          }
          try {
            return { insert: harnessCommandReference(command.invocation) };
          } catch {
            notify(id, t("discovery.stale"));
            return "handled";
          }
        },
      }),
    "ui-codexhost: native discovery",
  );

  ctx.effect(
    () =>
      ctx.inputTriggers.registerSource({
        trigger: "@",
        aliases: ["#"],
        name: AGENTS,
        launcher: "command",
        launcherOrder: 30,
        order: 10,
        showGroupTitle: false,
        drillExclusive: true,
        codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
        subscribeCandidates: subscribe,
        onClose: ({ sessionId }) => {
          drilledAgent.delete(sessionId);
        },
        header: ({ sessionId }): readonly InputTriggerCrumb[] | undefined => {
          const state = drilledAgent.get(sessionId);
          if (!state) return undefined;
          if (state.level === "model") {
            return [
              { label: t("discovery.agents"), value: AGENT_ROOT_CRUMB },
              { label: state.harnessName, value: AGENT_MODEL_CRUMB, current: true },
            ];
          }
          return [
            { label: t("discovery.agents"), value: AGENT_ROOT_CRUMB },
            { label: state.harnessName, value: AGENT_MODEL_CRUMB },
            { label: state.model.label, value: AGENT_THINKING_CRUMB, current: true },
          ];
        },
        candidates: async ({ sessionId }, req) => {
          if (!supportsDelegation(sessionId)) {
            drilledAgent.delete(sessionId);
            return [];
          }
          const remotePeer = isRemotePeer(sessionId);
          const iconHostId = remotePeer ? hostIdOf(sessionId) : undefined;
          const drillState = drilledAgent.get(sessionId);
          if (drillState !== undefined) {
            const icon = harnessAgentIcon(drillState.harnessId, iconHostId);
            const copy = drillCopyFor(drillState.harnessName);
            if (drillState.level === "thinking") {
              return buildThinkingDrillCandidates(drillState.model, req.query, icon, copy);
            }
            const result = await modelCatalogCache.load({
              hostId: drillState.hostId,
              harnessId: drillState.harnessId,
              ...(drillState.cwd !== undefined ? { cwd: drillState.cwd } : {}),
            });
            req.signal.throwIfAborted();
            if (!supportsDelegation(sessionId) || drilledAgent.get(sessionId) !== drillState) {
              return [];
            }
            return buildModelDrillCandidates(result, req.query, icon, copy);
          }

          let groups = delegationGroupsOf(sessionId);
          if (remotePeer) {
            const directory = directoryOf(sessionId);
            const snapshot = directory?.store.getSnapshot();
            if (
              directory &&
              snapshot &&
              snapshot.harnesses.length === 0 &&
              snapshot.status !== "error"
            ) {
              await directory.load().catch(() => null);
              req.signal.throwIfAborted();
              if (!supportsDelegation(sessionId)) return [];
              groups = directory.store.getSnapshot().harnesses;
            }
          }
          const query = req.query.toLocaleLowerCase();
          return groups
            .filter((group) => `${group.name} ${group.id}`.toLocaleLowerCase().includes(query))
            .map((group) => ({
              name: group.id,
              label: group.name,
              value: group.id,
              section: t("discovery.agents"),
              drill: true,
              drillLabel: t("discovery.selectModel"),
              icon: harnessAgentIcon(group.id, iconHostId),
            }));
        },
        onPick: (pick) => {
          const { sessionId } = pick.session;
          const value = pick.candidate.value ?? "";
          const trigger = pick.trigger === "#" ? "#" : "@";
          const drillTransition = () =>
            pick.launcher === undefined && pick.span.end - pick.span.start > 1
              ? ({ text: trigger, continue: true } as const)
              : ("refresh" as const);

          if (pick.action === "drill") {
            if (value === AGENT_ROOT_CRUMB) {
              drilledAgent.delete(sessionId);
              return drillTransition();
            }
            if (value === AGENT_MODEL_CRUMB) {
              const current = drilledAgent.get(sessionId);
              if (current?.level === "thinking") {
                drilledAgent.set(sessionId, {
                  level: "model",
                  harnessId: current.harnessId,
                  harnessName: current.harnessName,
                  hostId: current.hostId,
                  ...(current.cwd !== undefined ? { cwd: current.cwd } : {}),
                });
              }
              return drillTransition();
            }
            if (!supportsDelegation(sessionId)) {
              drilledAgent.delete(sessionId);
              notify(sessionId, t("discovery.stale"));
              return "handled";
            }
            const current = drilledAgent.get(sessionId);
            if (current === undefined) {
              const group = delegationGroupsOf(sessionId).find((item) => item.id === value);
              if (!group) {
                notify(sessionId, t("discovery.stale"));
                return "handled";
              }
              const hostId = hostIdOf(sessionId);
              const cwd = sessionCwdOf(sessionId);
              const inspectTarget = {
                hostId,
                harnessId: group.id,
                ...(cwd !== undefined ? { cwd } : {}),
              };
              if (modelCatalogCache.peek(inspectTarget)?.status === "error") {
                modelCatalogCache.invalidate(inspectTarget);
              }
              drilledAgent.set(sessionId, {
                level: "model",
                harnessId: group.id,
                harnessName: group.name,
                hostId,
                ...(cwd !== undefined ? { cwd } : {}),
              });
              void modelCatalogCache.load(inspectTarget);
              return drillTransition();
            }
            if (current.level === "model" && value.startsWith(MODEL_VALUE_PREFIX)) {
              const modelRef = value.slice(MODEL_VALUE_PREFIX.length);
              const cached = modelCatalogCache.peek({
                hostId: current.hostId,
                harnessId: current.harnessId,
                ...(current.cwd !== undefined ? { cwd: current.cwd } : {}),
              });
              const model =
                cached?.status === "ready"
                  ? cached.models.find((item) => item.ref === modelRef)
                  : undefined;
              if (!model || model.thinkingOptions.length === 0) return "handled";
              drilledAgent.set(sessionId, {
                level: "thinking",
                harnessId: current.harnessId,
                harnessName: current.harnessName,
                hostId: current.hostId,
                ...(current.cwd !== undefined ? { cwd: current.cwd } : {}),
                model,
              });
              return drillTransition();
            }
            return "handled";
          }

          if (!supportsDelegation(sessionId)) {
            drilledAgent.delete(sessionId);
            notify(sessionId, t("discovery.stale"));
            return "handled";
          }

          const current = drilledAgent.get(sessionId);
          if (current !== undefined) {
            if (value === RETRY_MODELS_VALUE && current.level === "model") {
              void modelCatalogCache.load(
                {
                  hostId: current.hostId,
                  harnessId: current.harnessId,
                  ...(current.cwd !== undefined ? { cwd: current.cwd } : {}),
                },
                { refresh: true },
              );
              return "refresh";
            }
            if (value === DEFAULT_MODEL_VALUE && current.level === "model") {
              drilledAgent.delete(sessionId);
              const ref = formatDelegationMentionLink({
                harnessId: current.harnessId,
                label: current.harnessName,
              });
              return {
                insert: {
                  source: AGENTS,
                  ref,
                  label: current.harnessName,
                  appearance: "session",
                  clipboardText: ref,
                },
              };
            }
            if (current.level === "model" && value.startsWith(MODEL_VALUE_PREFIX)) {
              const modelRef = value.slice(MODEL_VALUE_PREFIX.length);
              const cached = modelCatalogCache.peek({
                hostId: current.hostId,
                harnessId: current.harnessId,
                ...(current.cwd !== undefined ? { cwd: current.cwd } : {}),
              });
              const model =
                cached?.status === "ready"
                  ? cached.models.find((item) => item.ref === modelRef)
                  : undefined;
              drilledAgent.delete(sessionId);
              if (!model) {
                notify(sessionId, t("discovery.stale"));
                return "handled";
              }
              const chipLabel = `${current.harnessName} · ${model.label}`;
              const ref = formatDelegationMentionLink({
                harnessId: current.harnessId,
                model: model.ref,
                label: chipLabel,
              });
              return {
                insert: {
                  source: AGENTS,
                  ref,
                  label: chipLabel,
                  appearance: "session",
                  clipboardText: ref,
                },
              };
            }
            if (current.level === "thinking") {
              if (value === DEFAULT_THINKING_VALUE) {
                drilledAgent.delete(sessionId);
                const chipLabel = `${current.harnessName} · ${current.model.label}`;
                const ref = formatDelegationMentionLink({
                  harnessId: current.harnessId,
                  model: current.model.ref,
                  label: chipLabel,
                });
                return {
                  insert: {
                    source: AGENTS,
                    ref,
                    label: chipLabel,
                    appearance: "session",
                    clipboardText: ref,
                  },
                };
              }
              if (value.startsWith(THINKING_VALUE_PREFIX)) {
                const thinkingId = value.slice(THINKING_VALUE_PREFIX.length);
                const option = current.model.thinkingOptions.find((item) => item.id === thinkingId);
                drilledAgent.delete(sessionId);
                if (!option) {
                  notify(sessionId, t("discovery.stale"));
                  return "handled";
                }
                const chipLabel = `${current.harnessName} · ${current.model.label} · ${option.label}`;
                const ref = formatDelegationMentionLink({
                  harnessId: current.harnessId,
                  model: current.model.ref,
                  thinking: option.id,
                  label: chipLabel,
                });
                return {
                  insert: {
                    source: AGENTS,
                    ref,
                    label: chipLabel,
                    appearance: "session",
                    clipboardText: ref,
                  },
                };
              }
            }
            drilledAgent.delete(sessionId);
            return "handled";
          }

          const group = delegationGroupsOf(sessionId).find((item) => item.id === value);
          if (!group) {
            notify(sessionId, t("discovery.stale"));
            return "handled";
          }
          const ref = formatDelegationMentionLink({ harnessId: group.id, label: group.name });
          return {
            insert: {
              source: AGENTS,
              ref,
              label: group.name,
              appearance: "session",
              clipboardText: ref,
            },
          };
        },
      }),
    "ui-codexhost: delegation discovery",
  );

  registerRemoteHostDelegation(ctx, { hostIdOf, supportsDelegation, notify });
}

type AgentIconComponent = Exclude<InputTriggerCandidate["icon"], string | undefined>;
const agentIconCache = new Map<string, AgentIconComponent>();

/** Return a stable icon component per Harness icon identity so menu filtering never remounts icons. */
export function harnessAgentIcon(harnessId: string, hostId?: string): AgentIconComponent {
  const icon = harnessIconSources(harnessId, hostId);
  const key = `${harnessId}\0${hostId ?? ""}\0${icon.src ?? ""}\0${icon.presentationUrl ?? ""}`;
  const cached = agentIconCache.get(key);
  if (cached !== undefined) return cached;
  const HarnessAgentIcon: AgentIconComponent = (props: IconProps) => (
    <RemotePluginIcon
      id={harnessId}
      src={icon.src}
      presentationUrl={icon.presentationUrl}
      size={props.size ?? 14}
      fallback={<IconDataOutlineRegular size={props.size ?? 14} />}
    />
  );
  agentIconCache.set(key, HarnessAgentIcon);
  return HarnessAgentIcon;
}

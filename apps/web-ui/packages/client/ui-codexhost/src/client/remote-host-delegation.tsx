/** Two-level `@` / `#` trigger source for cross-host remote delegation. */
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-model-selection/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  InputTriggerCandidate,
  InputTriggerCrumb,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { formatDelegationMentionLink } from "@codexhost/shared-contracts/mentions";
import {
  REMOTE_PEERS_CHANGED_EVENT,
  resolveRemotePeerColor,
} from "@codexhost/shared-contracts/remote-peers";
import type {
  DelegationHostHarnessOption,
  DelegationRemoteHostOption,
  RemotePeerColor,
} from "@codexhost/shared-contracts";
import {
  harnessIconSources,
  IconDataOutlineRegular,
  IconGlobeOutlineRegular,
  IconInspectOutlineRegular,
  RemotePluginIcon,
  type IconProps,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { remoteDelegationApi } from "./api.ts";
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
import { REMOTE_PEERS_UPDATED_EVENT } from "./remote-peers-events.ts";

const REMOTE_HOSTS = "codexhost-remote-hosts";
const ROOT_CRUMB = "__root__";
const HOST_CRUMB = "__host__";
const MODEL_CRUMB = "__model__";
const THINKING_CRUMB = "__thinking__";
const HOST_PREFIX = "host:";
const HARNESS_PREFIX = "harness:";
const COMPUTER_PREFIX = "computer:";

type RemoteDrillState =
  | { readonly level: "harness"; readonly host: DelegationRemoteHostOption }
  | {
      readonly level: "model";
      readonly host: DelegationRemoteHostOption;
      readonly harness: DelegationHostHarnessOption;
    }
  | {
      readonly level: "thinking";
      readonly host: DelegationRemoteHostOption;
      readonly harness: DelegationHostHarnessOption;
      readonly model: DrillModelOption;
    };

const PEER_ACCENT_COLOR: Readonly<Record<RemotePeerColor, string>> = {
  blue: "#3b82f6",
  purple: "#8b5cf6",
  cyan: "#06b6d4",
  green: "#10b981",
  amber: "#f59e0b",
  rose: "#f43f5e",
  slate: "#64748b",
};

function RemoteHostIcon({ host, size }: { host: DelegationRemoteHostOption; size: number }) {
  const color = host.isLocal
    ? undefined
    : PEER_ACCENT_COLOR[resolveRemotePeerColor(host.hostId, host.color)];
  return (
    <span style={color ? { color, display: "inline-flex" } : { display: "inline-flex" }}>
      <IconGlobeOutlineRegular size={size} />
    </span>
  );
}

export interface RemoteHostDelegationDeps {
  hostIdOf(id: SessionId): string;
  supportsDelegation(id: SessionId): boolean;
  notify(id: SessionId, text: string): void;
}

export function registerRemoteHostDelegation(ctx: Context, deps: RemoteHostDelegationDeps): void {
  const connection = ctx.get("connection") as ConnectionHandle;
  const t = ctx.locale.bind("codexhostImport");
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const hostsInFlight = new Map<string, Promise<DelegationRemoteHostOption[]>>();
  const hostsData = new Map<string, DelegationRemoteHostOption[]>();
  const harnessesInFlight = new Map<string, Promise<DelegationHostHarnessOption[]>>();
  const harnessesData = new Map<string, DelegationHostHarnessOption[]>();
  const modelCatalogCache = new HarnessModelCatalogCache();
  const drillState = new Map<SessionId, RemoteDrillState>();

  const invalidate = () => {
    hostsInFlight.clear();
    hostsData.clear();
    harnessesInFlight.clear();
    harnessesData.clear();
    modelCatalogCache.clear();
    changed();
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

  const remoteHarnessIcon = (
    host: DelegationRemoteHostOption,
    harnessId: string,
  ): InputTriggerCandidate["icon"] => {
    const iconHostId = host.isLocal ? undefined : host.hostId;
    const icon = harnessIconSources(harnessId, iconHostId);
    return (props: IconProps) => (
      <RemotePluginIcon
        id={harnessId}
        src={icon.src}
        presentationUrl={icon.presentationUrl}
        size={props.size ?? 14}
        fallback={<IconDataOutlineRegular size={props.size ?? 14} />}
      />
    );
  };

  const displayNameOf = (host: DelegationRemoteHostOption): string =>
    host.isLocal ? t("discovery.localHost") : host.name;

  const loadHosts = (sessionHostId: string): Promise<DelegationRemoteHostOption[]> => {
    const cached = hostsData.get(sessionHostId);
    if (sessionHostId !== "local" && cached !== undefined) return Promise.resolve(cached);
    let request = hostsInFlight.get(sessionHostId);
    if (!request) {
      request = remoteDelegationApi
        .remoteHosts(sessionHostId)
        .then((res) => {
          if (hostsInFlight.get(sessionHostId) !== request) return [];
          hostsData.set(sessionHostId, res.hosts);
          hostsInFlight.delete(sessionHostId);
          return res.hosts;
        })
        .catch(() => {
          if (hostsInFlight.get(sessionHostId) === request) hostsInFlight.delete(sessionHostId);
          return [];
        });
      hostsInFlight.set(sessionHostId, request);
    }
    return request;
  };

  const loadHarnesses = (
    host: DelegationRemoteHostOption,
  ): Promise<DelegationHostHarnessOption[]> => {
    if (host.delegation === false) return Promise.resolve([]);
    if (host.isLocal) {
      const localGroups = ctx.modelDirectories.harnessCatalog.getSnapshot().value?.groups;
      if (localGroups && localGroups.length > 0) {
        const list = localGroups.map(({ id, name }) => ({ id, name }));
        harnessesData.set(host.hostId, list);
        return Promise.resolve(list);
      }
    }
    const cached = harnessesData.get(host.hostId);
    if (cached !== undefined) return Promise.resolve(cached);
    let request = harnessesInFlight.get(host.hostId);
    if (!request) {
      request = remoteDelegationApi
        .hostHarnesses(host.hostId)
        .then((res) => {
          harnessesData.set(host.hostId, res.harnesses);
          harnessesInFlight.delete(host.hostId);
          return res.harnesses;
        })
        .catch(() => {
          harnessesInFlight.delete(host.hostId);
          return [];
        });
      harnessesInFlight.set(host.hostId, request);
    }
    return request;
  };

  ctx.effect(
    () => connection.generation.subscribe(invalidate),
    "ui-codexhost: remote host delegation connection generation",
  );
  ctx.effect(
    () => ctx.remote.$on(REMOTE_PEERS_CHANGED_EVENT, invalidate),
    "ui-codexhost: remote host delegation peer changes",
  );
  ctx.effect(() => {
    if (typeof window === "undefined") return () => {};
    window.addEventListener(REMOTE_PEERS_UPDATED_EVENT, invalidate);
    return () => {
      window.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, invalidate);
    };
  }, "ui-codexhost: remote host delegation window peer updates");

  ctx.effect(
    () =>
      ctx.inputTriggers.registerSource({
        trigger: "@",
        aliases: ["#"],
        name: REMOTE_HOSTS,
        launcher: "command",
        launcherOrder: 31,
        order: 15,
        showGroupTitle: false,
        drillExclusive: true,
        codec: { clipboardText: (ref) => ref, serialize: async (ref) => ref },
        subscribeCandidates: (_session, listener) => {
          listeners.add(listener);
          const off = ctx.sessions.list.subscribe(listener);
          return () => {
            listeners.delete(listener);
            off();
          };
        },
        onClose: ({ sessionId }) => {
          drillState.delete(sessionId);
        },
        header: ({ sessionId }): readonly InputTriggerCrumb[] | undefined => {
          const active = drillState.get(sessionId);
          if (!active) return undefined;
          if (active.level === "harness") {
            return [
              { label: t("discovery.remoteHosts"), value: ROOT_CRUMB },
              { label: displayNameOf(active.host), value: HOST_CRUMB, current: true },
            ];
          }
          if (active.level === "model") {
            return [
              { label: t("discovery.remoteHosts"), value: ROOT_CRUMB },
              { label: displayNameOf(active.host), value: HOST_CRUMB },
              { label: active.harness.name, value: MODEL_CRUMB, current: true },
            ];
          }
          return [
            { label: t("discovery.remoteHosts"), value: ROOT_CRUMB },
            { label: displayNameOf(active.host), value: HOST_CRUMB },
            { label: active.harness.name, value: MODEL_CRUMB },
            { label: active.model.label, value: THINKING_CRUMB, current: true },
          ];
        },
        candidates: async ({ sessionId }, req) => {
          if (!deps.supportsDelegation(sessionId)) {
            drillState.delete(sessionId);
            return [];
          }
          const query = req.query.toLocaleLowerCase();
          const active = drillState.get(sessionId);
          if (active !== undefined) {
            if (active.level === "thinking") {
              return buildThinkingDrillCandidates(
                active.model,
                req.query,
                remoteHarnessIcon(active.host, active.harness.id),
                drillCopyFor(active.harness.name),
              );
            }
            if (active.level === "model") {
              const target = {
                hostId: active.host.isLocal ? "local" : active.host.hostId,
                harnessId: active.harness.id,
              };
              const result = await modelCatalogCache.load(target);
              req.signal.throwIfAborted();
              if (!deps.supportsDelegation(sessionId) || drillState.get(sessionId) !== active) {
                return [];
              }
              return buildModelDrillCandidates(
                result,
                req.query,
                remoteHarnessIcon(active.host, active.harness.id),
                drillCopyFor(active.harness.name),
              );
            }
            const activeHost = active.host;
            const harnesses = await loadHarnesses(activeHost);
            req.signal.throwIfAborted();
            if (!deps.supportsDelegation(sessionId) || drillState.get(sessionId) !== active) {
              return [];
            }
            const hostName = displayNameOf(activeHost);
            const rows: InputTriggerCandidate[] = [];
            const anyLabel = t("discovery.remoteHostAnyAgent", { host: hostName });
            const anyDesc = t("discovery.remoteHostAnyAgentDesc");
            if (
              activeHost.delegation !== false &&
              (query === "" ||
                `${anyLabel} ${anyDesc} ${hostName} default any`
                  .toLocaleLowerCase()
                  .includes(query))
            ) {
              rows.push({
                name: "__any__",
                label: anyLabel,
                showAlias: false,
                description: anyDesc,
                value: `${HOST_PREFIX}${activeHost.hostId}`,
                icon: (props: IconProps) => (
                  <RemoteHostIcon host={activeHost} size={props.size ?? 14} />
                ),
              });
            }
            const computerLabel = t("discovery.remoteHostComputer", { host: hostName });
            const computerDesc = t("discovery.remoteHostComputerDesc");
            if (
              activeHost.computerUse === true &&
              deps.hostIdOf(sessionId) === "local" &&
              `${computerLabel} ${computerDesc} computer desktop`
                .toLocaleLowerCase()
                .includes(query)
            ) {
              rows.push({
                name: "__computer__",
                label: computerLabel,
                showAlias: false,
                description: computerDesc,
                value: `${COMPUTER_PREFIX}${activeHost.hostId}`,
                icon: (props: IconProps) => <IconInspectOutlineRegular size={props.size ?? 14} />,
              });
            }
            for (const harness of harnesses) {
              if (!`${harness.name} ${harness.id}`.toLocaleLowerCase().includes(query)) continue;
              rows.push({
                name: harness.id,
                label: harness.name,
                value: `${HARNESS_PREFIX}${activeHost.hostId}:${harness.id}`,
                drill: true,
                drillLabel: t("discovery.selectModel"),
                icon: remoteHarnessIcon(activeHost, harness.id),
              });
            }
            if (activeHost.delegation !== false && harnesses.length === 0 && query === "") {
              rows.push({
                name: "empty",
                label: t("discovery.remoteHostNoAgents"),
                showAlias: false,
                disabledReason: t("discovery.remoteHostNoAgents"),
              });
            }
            return rows;
          }

          const sessionHostId = deps.hostIdOf(sessionId);
          const hosts = await loadHosts(sessionHostId);
          req.signal.throwIfAborted();
          if (!deps.supportsDelegation(sessionId)) return [];
          return hosts
            .filter((host) => {
              const label = displayNameOf(host);
              return `${label} ${host.name} ${host.hostname ?? ""} ${host.hostId}`
                .toLocaleLowerCase()
                .includes(query);
            })
            .map((host): InputTriggerCandidate => {
              const label = displayNameOf(host);
              const desc =
                host.hostname && host.hostname.toLowerCase() !== label.toLowerCase()
                  ? host.hostname
                  : undefined;
              return {
                name: host.hostId,
                label,
                showAlias: false,
                ...(desc === undefined ? {} : { description: desc }),
                value: `${HOST_PREFIX}${host.hostId}`,
                section: t("discovery.remoteHosts"),
                drill: true,
                drillLabel: t("discovery.selectAgent"),
                icon: (props: IconProps) => <RemoteHostIcon host={host} size={props.size ?? 14} />,
              };
            });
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
            if (value === ROOT_CRUMB) {
              drillState.delete(sessionId);
              return drillTransition();
            }
            if (value === HOST_CRUMB) {
              const current = drillState.get(sessionId);
              if (current && current.level !== "harness") {
                drillState.set(sessionId, { level: "harness", host: current.host });
              }
              return drillTransition();
            }
            if (value === MODEL_CRUMB) {
              const current = drillState.get(sessionId);
              if (current?.level === "thinking") {
                drillState.set(sessionId, {
                  level: "model",
                  host: current.host,
                  harness: current.harness,
                });
              }
              return drillTransition();
            }
            if (!deps.supportsDelegation(sessionId)) {
              drillState.delete(sessionId);
              deps.notify(sessionId, t("discovery.stale"));
              return "handled";
            }
            if (value.startsWith(HOST_PREFIX)) {
              const targetHostId = value.slice(HOST_PREFIX.length);
              const host = hostsData
                .get(deps.hostIdOf(sessionId))
                ?.find((item) => item.hostId === targetHostId);
              if (!host) {
                deps.notify(sessionId, t("discovery.stale"));
                return "handled";
              }
              drillState.set(sessionId, { level: "harness", host });
              void loadHarnesses(host);
              return drillTransition();
            }
            if (value.startsWith(HARNESS_PREFIX)) {
              const rest = value.slice(HARNESS_PREFIX.length);
              const sep = rest.lastIndexOf(":");
              if (sep <= 0) return "handled";
              const targetHostId = rest.slice(0, sep);
              const harnessId = rest.slice(sep + 1);
              const active = drillState.get(sessionId);
              const host =
                active?.host.hostId === targetHostId
                  ? active.host
                  : hostsData
                      .get(deps.hostIdOf(sessionId))
                      ?.find((item) => item.hostId === targetHostId);
              const harness = harnessesData
                .get(targetHostId)
                ?.find((item) => item.id === harnessId);
              if (!host || host.delegation === false || !harness) {
                deps.notify(sessionId, t("discovery.stale"));
                return "handled";
              }
              const inspectTarget = {
                hostId: host.isLocal ? "local" : host.hostId,
                harnessId: harness.id,
              };
              if (modelCatalogCache.peek(inspectTarget)?.status === "error") {
                modelCatalogCache.invalidate(inspectTarget);
              }
              drillState.set(sessionId, { level: "model", host, harness });
              void modelCatalogCache.load(inspectTarget);
              return drillTransition();
            }
            if (value.startsWith(MODEL_VALUE_PREFIX)) {
              const current = drillState.get(sessionId);
              if (current?.level !== "model") return "handled";
              const modelRef = value.slice(MODEL_VALUE_PREFIX.length);
              const cached = modelCatalogCache.peek({
                hostId: current.host.isLocal ? "local" : current.host.hostId,
                harnessId: current.harness.id,
              });
              const model =
                cached?.status === "ready"
                  ? cached.models.find((item) => item.ref === modelRef)
                  : undefined;
              if (!model || model.thinkingOptions.length === 0) return "handled";
              drillState.set(sessionId, {
                level: "thinking",
                host: current.host,
                harness: current.harness,
                model,
              });
              return drillTransition();
            }
            return "handled";
          }

          if (!deps.supportsDelegation(sessionId)) {
            drillState.delete(sessionId);
            deps.notify(sessionId, t("discovery.stale"));
            return "handled";
          }

          const current = drillState.get(sessionId);
          if (current?.level === "model") {
            const inspectTarget = {
              hostId: current.host.isLocal ? "local" : current.host.hostId,
              harnessId: current.harness.id,
            };
            if (value === RETRY_MODELS_VALUE) {
              void modelCatalogCache.load(inspectTarget, { refresh: true });
              return "refresh";
            }
            if (value === DEFAULT_MODEL_VALUE) {
              drillState.delete(sessionId);
              const chipLabel = `${displayNameOf(current.host)} · ${current.harness.name}`;
              const ref = formatDelegationMentionLink({
                hostId: current.host.hostId,
                harnessId: current.harness.id,
                label: chipLabel,
              });
              return {
                insert: {
                  source: REMOTE_HOSTS,
                  ref,
                  label: chipLabel,
                  appearance: "session",
                  clipboardText: ref,
                },
              };
            }
            if (value.startsWith(MODEL_VALUE_PREFIX)) {
              const modelRef = value.slice(MODEL_VALUE_PREFIX.length);
              const cached = modelCatalogCache.peek(inspectTarget);
              const model =
                cached?.status === "ready"
                  ? cached.models.find((item) => item.ref === modelRef)
                  : undefined;
              drillState.delete(sessionId);
              if (!model) {
                deps.notify(sessionId, t("discovery.stale"));
                return "handled";
              }
              const chipLabel = `${displayNameOf(current.host)} · ${current.harness.name} · ${model.label}`;
              const ref = formatDelegationMentionLink({
                hostId: current.host.hostId,
                harnessId: current.harness.id,
                model: model.ref,
                label: chipLabel,
              });
              return {
                insert: {
                  source: REMOTE_HOSTS,
                  ref,
                  label: chipLabel,
                  appearance: "session",
                  clipboardText: ref,
                },
              };
            }
          }

          if (current?.level === "thinking") {
            if (value === DEFAULT_THINKING_VALUE) {
              drillState.delete(sessionId);
              const chipLabel = `${displayNameOf(current.host)} · ${current.harness.name} · ${current.model.label}`;
              const ref = formatDelegationMentionLink({
                hostId: current.host.hostId,
                harnessId: current.harness.id,
                model: current.model.ref,
                label: chipLabel,
              });
              return {
                insert: {
                  source: REMOTE_HOSTS,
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
              drillState.delete(sessionId);
              if (!option) {
                deps.notify(sessionId, t("discovery.stale"));
                return "handled";
              }
              const chipLabel = `${displayNameOf(current.host)} · ${current.harness.name} · ${current.model.label} · ${option.label}`;
              const ref = formatDelegationMentionLink({
                hostId: current.host.hostId,
                harnessId: current.harness.id,
                model: current.model.ref,
                thinking: option.id,
                label: chipLabel,
              });
              return {
                insert: {
                  source: REMOTE_HOSTS,
                  ref,
                  label: chipLabel,
                  appearance: "session",
                  clipboardText: ref,
                },
              };
            }
          }

          if (value.startsWith(HOST_PREFIX)) {
            const targetHostId = value.slice(HOST_PREFIX.length);
            const activeHost = current?.host;
            const host =
              activeHost?.hostId === targetHostId
                ? activeHost
                : hostsData
                    .get(deps.hostIdOf(sessionId))
                    ?.find((item) => item.hostId === targetHostId);
            drillState.delete(sessionId);
            if (host?.delegation === false && host.computerUse === true) {
              drillState.set(sessionId, { level: "harness", host });
              return drillTransition();
            }
            if (!host || host.delegation === false) {
              deps.notify(sessionId, t("discovery.stale"));
              return "handled";
            }
            const label = displayNameOf(host);
            const ref = formatDelegationMentionLink({ hostId: host.hostId, label });
            return {
              insert: {
                source: REMOTE_HOSTS,
                ref,
                label,
                appearance: "session",
                clipboardText: ref,
              },
            };
          }

          if (value.startsWith(COMPUTER_PREFIX)) {
            const targetHostId = value.slice(COMPUTER_PREFIX.length);
            const host = current?.host.hostId === targetHostId ? current.host : undefined;
            drillState.delete(sessionId);
            if (!host || host.computerUse !== true) {
              deps.notify(sessionId, t("discovery.stale"));
              return "handled";
            }
            const label = t("discovery.remoteHostComputerChip", { host: displayNameOf(host) });
            const ref = formatDelegationMentionLink({
              hostId: host.hostId,
              computerUse: true,
              label,
            });
            return {
              insert: {
                source: REMOTE_HOSTS,
                ref,
                label,
                appearance: "session",
                clipboardText: ref,
              },
            };
          }

          if (value.startsWith(HARNESS_PREFIX)) {
            const rest = value.slice(HARNESS_PREFIX.length);
            const sep = rest.lastIndexOf(":");
            if (sep <= 0) {
              drillState.delete(sessionId);
              deps.notify(sessionId, t("discovery.stale"));
              return "handled";
            }
            const targetHostId = rest.slice(0, sep);
            const harnessId = rest.slice(sep + 1);
            const activeHost = current?.host;
            const host =
              activeHost?.hostId === targetHostId
                ? activeHost
                : hostsData
                    .get(deps.hostIdOf(sessionId))
                    ?.find((item) => item.hostId === targetHostId);
            const harness = harnessesData.get(targetHostId)?.find((item) => item.id === harnessId);
            drillState.delete(sessionId);
            if (!host || host.delegation === false || !harness) {
              deps.notify(sessionId, t("discovery.stale"));
              return "handled";
            }
            const chipLabel = `${displayNameOf(host)} · ${harness.name}`;
            const ref = formatDelegationMentionLink({
              hostId: host.hostId,
              harnessId: harness.id,
              label: chipLabel,
            });
            return {
              insert: {
                source: REMOTE_HOSTS,
                ref,
                label: chipLabel,
                appearance: "session",
                clipboardText: ref,
              },
            };
          }

          return "handled";
        },
      }),
    "ui-codexhost: remote host delegation discovery",
  );
}

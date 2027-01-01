/**
 * Harness/model selection plugin, browser half — composer controls and /model over ONE per-session
 * directory owned by ModelDirectoryResolver (`ctx.modelDirectories`). The /model popupSelect
 * contribution and the composer's named `conversation.input.model` seat share
 * the shared local Host catalog or the remote Session's catalog, combine it with
 * the Session's durable model-selection projection, and submit through `session.selectModel`.
 * A switch made in either entry is what the other shows next. Failures
 * ride each entry's own retry surface (popup shell error/retry; seat menu
 * inline error) without forking the state. Addressed subagent sessions expose
 * neither entry because those Agent-bound RPCs would activate persisted
 * history outside the direct-parent continuation path.
 */
// Type-only: the carrier types, the forwarded Host-event face and the ctx.remote merge.
import type { ModelSelection } from "@deepseek-ai/dsh-api-session-controller/types";
import type {} from "@deepseek-ai/dsh-api-session-controller/client";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { CommandUiContract, SelectOption } from "@deepseek-ai/dsh-client-ui-commands/client";
// Type-only: pulls the ui-conversation SlotMap merge (the input.model seat).
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { IconDataOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ModelDirectoryState } from "./directory.ts";
import { resolveHandoffPoint } from "./handoff.ts";
import {
  isRemoteWslSession,
  ModelDirectoryResolver,
  resolveRemoteSessionHostId,
} from "./service.ts";
import type { HarnessHandoffControl, ModelSelectInjected, RoleSelectionControl } from "./slots.ts";
import { RoleRequestError, setThreadRole, type AgentRoleState } from "./roles.ts";
import { ModelControls } from "./ModelControls.tsx";
import { type ModelKey, loaders as localeLoaders } from "./locales.ts";
import { orderModelProviders } from "./provider-order.ts";
import { isModelRoute, modelRowSelection } from "./fast-model.ts";
import type { ThreadRoleSnapshot } from "@codexhost/shared-contracts";

export { ModelDirectory } from "./directory.ts";
export type { ModelDirectoryState } from "./directory.ts";
export { ModelDirectoryResolver } from "./service.ts";
export type { ModelSelectInjected } from "./slots.ts";
export type { ModelKey } from "./locales.ts";
export { AgentRoleStore, RoleRequestError, roleModelSelection, setThreadRole } from "./roles.ts";
export type { AgentRole, AgentRoleState, SaveAgentRoleInput } from "./roles.ts";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    /** Role a blank draft is bound to; its first message creates a Role Thread. */
    draftRoleSlug: string | null;
    /** Frozen Role identity of a Role-created or `@role`-delegated Thread. */
    roleSnapshot: ThreadRoleSnapshot | null;
  }
}

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** The model selection surfaces' copy (/model popup + composer seat). */
    model: ModelKey;
  }
}

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    remoteHost: {
      hostId: string;
      displayName: string;
      state: string;
      filePreview?: boolean;
      workspaceFiles?: boolean;
      homeDir?: string;
      officePreview?: boolean;
    } | null;
  }
}

/** One selectable row's id: an opaque row key (resolved by lookup, never parsed). */
function rowId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

/** Flatten the directory into popup rows; failure rows are listed for visibility but never selectable. */
function optionsOf(directory: ModelDirectoryState, t: TranslateNS<"model">): SelectOption[] {
  const rows: SelectOption[] = [];
  for (const group of orderModelProviders(directory.groups)) {
    const name = group.id === "deepseek-account" ? t("provider.account") : group.name;
    for (const model of group.models) {
      rows.push({
        id: rowId(group.id, model.id),
        label: model.name,
        group: { name: group.id, label: name },
        ...(directory.current !== null &&
        directory.current.provider === group.id &&
        isModelRoute(model, directory.current.model)
          ? { active: true }
          : {}),
      });
    }
  }
  for (const failure of directory.failures.filter(
    (item) =>
      item.id === directory.current?.provider ||
      (directory.current === null &&
        directory.groups.every((group) => group.models.length === 0) &&
        (directory.boundHarnessId === null || item.id === directory.boundHarnessId)),
  )) {
    rows.push({
      id: `failure/${failure.id}`,
      label: failure.id === "deepseek-account" ? t("provider.account") : failure.name,
      detail: t("option.loadError", { message: failure.message }),
    });
  }
  return rows;
}

/**
 * Resolve a picked row back to its model selection by matching against the loaded
 * groups (the same data the rows were built from — ids stay opaque).
 * @param state - the session's directory snapshot.
 * @param id - the picked row id.
 * @returns the row's model selection, or undefined for failure rows / stale ids.
 */
function selectionOf(state: ModelDirectoryState, id: string): ModelSelection | undefined {
  for (const group of state.groups) {
    for (const model of group.models) {
      if (rowId(group.id, model.id) !== id) continue;
      const reasoningEffort = model.reasoning?.defaultEffort;
      return modelRowSelection(state.groups, state.current, {
        provider: group.id,
        model: model.id,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      });
    }
  }
  return undefined;
}

interface ChatHandoffLauncherHandle {
  open(
    sessionId: string,
    options?: { readonly targetHarnessId?: string; readonly atSeq?: number },
  ): void;
}

function resolveHandoffLauncher(scope: ClientContext): ChatHandoffLauncherHandle | undefined {
  const lookup = scope as { get(name: string): unknown };
  if (lookup.get("chatHandoff") === undefined) return undefined;
  const launcher = lookup.get("chatHandoffLauncher");
  return typeof (launcher as Partial<ChatHandoffLauncherHandle> | undefined)?.open === "function"
    ? (launcher as ChatHandoffLauncherHandle)
    : undefined;
}

interface SettingsNavigationHandle {
  openSection(id: string): void;
}

function resolveSettingsNavigation(scope: ClientContext): SettingsNavigationHandle | undefined {
  const lookup = scope as { get(name: string): unknown };
  const nav = lookup.get("settingsNavigation");
  return typeof (nav as Partial<SettingsNavigationHandle> | undefined)?.openSection === "function"
    ? (nav as SettingsNavigationHandle)
    : undefined;
}

function focusWebConnectionsAgent(agentId: string): void {
  if (typeof window === "undefined") return;
  const win = window as unknown as {
    __codexhostPendingConnectionsFocus?: string;
    __codexhostWebSettingsV1?: { focusConnectionsAgent?: (key: string) => void };
  };
  win.__codexhostPendingConnectionsFocus = agentId;
  win.__codexhostWebSettingsV1?.focusConnectionsAgent?.(agentId);
}

const REMOTE_PEER_HOST_ID_PREFIX = "remote-peer:";
const EMPTY_REMOTE_ROLE_STATE: AgentRoleState = { roles: [], status: "idle", error: null };

function canSelectModel(
  sessions: ClientContext["sessions"],
  sessionId: Parameters<ModelDirectoryResolver["directoryFor"]>[0],
): boolean {
  return (
    sessions.subagentAddress(sessionId) === undefined && !isRemoteWslSession(sessions, sessionId)
  );
}

function createRemoteRoleControl(
  models: ModelDirectoryResolver,
  sessions: ClientContext["sessions"],
  sessionId: Parameters<ModelDirectoryResolver["directoryFor"]>[0],
): RoleSelectionControl {
  const remoteHost = () =>
    sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.remoteHost;
  const peerHostId = (): string | undefined => {
    const hostId = remoteHost()?.hostId;
    return hostId !== undefined && hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)
      ? hostId
      : undefined;
  };
  return {
    store: {
      getSnapshot: () => {
        const hostId = peerHostId();
        return hostId === undefined
          ? EMPTY_REMOTE_ROLE_STATE
          : models.rolesForHost(hostId).store.getSnapshot();
      },
      subscribe: (listener) => {
        let activeHostId = peerHostId();
        let stopRoleStore =
          activeHostId === undefined
            ? undefined
            : models.rolesForHost(activeHostId).store.subscribe(listener);
        const stopSessions = sessions.list.subscribe(() => {
          const nextHostId = peerHostId();
          if (nextHostId === activeHostId) return;
          stopRoleStore?.();
          activeHostId = nextHostId;
          stopRoleStore =
            activeHostId === undefined
              ? undefined
              : models.rolesForHost(activeHostId).store.subscribe(listener);
          listener();
        });
        return () => {
          stopSessions();
          stopRoleStore?.();
        };
      },
    },
    load: (retryError = false) => {
      const host = remoteHost();
      const hostId = host?.hostId;
      if (
        hostId === undefined ||
        !hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) ||
        host?.state === "disconnected"
      ) {
        return;
      }
      void models
        .rolesForHost(hostId)
        .load(retryError)
        .catch(() => {
          /* surfaced on the store */
        });
    },
    subscribe: (listener: () => void) => sessions.list.subscribe(listener),
    getDraftRoleSlug: () =>
      sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.draftRoleSlug ?? null,
    setThreadRole: async (roleSlug) => {
      const host = remoteHost();
      if (
        host?.hostId === undefined ||
        !host.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) ||
        host.state === "disconnected"
      ) {
        throw new RoleRequestError("Remote peer is offline.", "remote/offline");
      }
      return setThreadRole(sessionId, roleSlug);
    },
  };
}

/** Dictionary namespace owned by this plugin. */
const NS = "model";

/** Required services: the contribution registry, the seat's slot registry, locale, and the service's own faces. */
export const inject = ["commandUi", "locale", "sessions", "slots", "remote", "remote.session"];

/**
 * Client plugin body: mount ModelDirectoryResolver, register the `model` dictionaries,
 * then register the /model popup contribution and the composer model seat
 * over the service.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-model-selection: dictionaries");

  // Non-slot faces (the command description, the popup option builder) read
  // through the bound translate; the seat component reads the standard seat.
  const t = ctx.locale.bind(NS);

  ctx.plugin(ModelDirectoryResolver);

  // Entry 1: the /model popupSelect over the shared directory.
  ctx.inject(["commandUi", "modelDirectories"], (scope: ClientContext) => {
    const command = scope.get("commandUi") as CommandUiContract;
    const models = scope.modelDirectories;
    const sessions = scope.sessions;
    scope.effect(
      () =>
        command.register({
          name: "model",
          label: () => t("command.label"),
          description: () => t("command.description"),
          icon: IconDataOutlineRegular,
          available: (session) => canSelectModel(sessions, session.sessionId),
          ui: {
            kind: "popupSelect",
            searchMode: "fuzzy-label",
            searchLabels: () => ({
              placeholder: t("search.placeholder"),
              empty: t("empty.models"),
              noResults: t("search.empty"),
            }),
            options: async (session) => {
              if (!canSelectModel(sessions, session.sessionId)) {
                throw new Error("model selection is unavailable for this session");
              }
              return optionsOf(await models.directoryFor(session.sessionId).load(), t);
            },
            onSelect: async (option, session) => {
              if (!canSelectModel(sessions, session.sessionId)) {
                throw new Error("model selection is unavailable for this session");
              }
              const directory = models.directoryFor(session.sessionId);
              const selection = selectionOf(directory.store.getSnapshot(), option.id);
              if (selection === undefined) {
                throw new Error(
                  "this provider's catalog failed to load — pick a model from a loaded group",
                );
              }
              const result = await directory.select(selection);
              if (!result.ok) {
                if (result.error.code === "session/writer-held")
                  throw new Error(t("error.sessionInUse"));
                throw result.error;
              }
            },
          },
        }),
      "ui-model-selection: /model contribution",
    );
  });

  // Entry 2: the composer's named model seat over the SAME directory.
  ctx.inject(["slots", "modelDirectories"], (scope: ClientContext) => {
    const models = scope.modelDirectories;
    const sessions = scope.sessions;
    scope.slots.inject("conversation.input.model", () =>
      scope.slots.register(
        {
          name: "conversation.input.model",
          locale: NS,
          inject: (sessionId): ModelSelectInjected => {
            const directory = models.directoryFor(sessionId);
            const available = canSelectModel(sessions, sessionId);
            const isRemote = String(sessionId).startsWith("web-remote:");
            const binding = sessions.binding(sessionId);
            const remoteHostFace = binding?.session.projections.faceOf("remoteHost");
            const roleSnapshotFace = binding?.session.projections.faceOf("roleSnapshot");
            const iconHost = {
              isRemoteSession: isRemote,
              subscribe: (listener: () => void) => {
                const stopList = sessions.list.subscribe(listener);
                const stopProjection = remoteHostFace?.subscribe(listener);
                return () => {
                  stopList();
                  stopProjection?.();
                };
              },
              getHostId: () => resolveRemoteSessionHostId(sessions, sessionId),
              getHostOnline: () =>
                sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.remoteHost?.state !==
                "disconnected",
            };
            const handoff: HarnessHandoffControl = {
              subscribe: (listener) => {
                if (binding === undefined || isRemote || !available) return () => {};
                const stopSession = binding.session.subscribe(listener);
                const stopEvents = binding.eventSource.subscribe(listener);
                return () => {
                  stopSession();
                  stopEvents();
                };
              },
              getStatus: () => {
                if (isRemote || !available || resolveHandoffLauncher(scope) === undefined) {
                  return "unsupported";
                }
                return resolveHandoffPoint(
                  binding?.session.getSnapshot(),
                  binding?.eventSource.getSnapshot(),
                ).status;
              },
              open: (targetHarnessId) => {
                if (isRemote || !available) return;
                const launcher = resolveHandoffLauncher(scope);
                if (launcher === undefined) return;
                const point = resolveHandoffPoint(
                  binding?.session.getSnapshot(),
                  binding?.eventSource.getSnapshot(),
                );
                if (point.status !== "ready") return;
                launcher.open(sessionId, {
                  ...(targetHarnessId === undefined ? {} : { targetHarnessId }),
                  ...(point.atSeq === undefined ? {} : { atSeq: point.atSeq }),
                });
              },
            };
            const openConnections = isRemote
              ? undefined
              : (focusAgentId?: string) => {
                  const nav = resolveSettingsNavigation(scope);
                  if (nav === undefined) return;
                  if (focusAgentId !== undefined) focusWebConnectionsAgent(focusAgentId);
                  nav.openSection("codexhost-connections");
                };
            return {
              available,
              iconHost,
              handoff,
              ...(openConnections === undefined ? {} : { openConnections }),
              directory: directory.store,
              load: () => {
                if (canSelectModel(sessions, sessionId))
                  directory.load().catch(() => {
                    /* surfaced on the store */
                  });
              },
              ...(available && !isRemote
                ? { refreshModels: (harnessId) => models.refreshModels(harnessId, sessionId) }
                : {}),
              select: (selection: ModelSelection, roleSlug?: string | null) =>
                canSelectModel(sessions, sessionId)
                  ? directory.select(selection, roleSlug)
                  : Promise.resolve(undefined),
              roleSnapshot: {
                subscribe: (listener: () => void) => {
                  const stopIcon = iconHost.subscribe(listener);
                  const stopRole = roleSnapshotFace?.subscribe(listener);
                  return () => {
                    stopIcon();
                    stopRole?.();
                  };
                },
                getRoleSnapshot: () => {
                  const live = roleSnapshotFace?.getSnapshot();
                  if (live !== undefined) return live;
                  return (
                    sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.roleSnapshot ??
                    null
                  );
                },
              },
              ...(available
                ? {
                    roles: isRemote
                      ? createRemoteRoleControl(models, sessions, sessionId)
                      : {
                          store: models.roles.store,
                          load: (retryError = false) => {
                            void models.roles.load(retryError).catch(() => {
                              /* surfaced on the store */
                            });
                          },
                          subscribe: (listener: () => void) => sessions.list.subscribe(listener),
                          getDraftRoleSlug: () =>
                            sessions.list.getSnapshot().byId[sessionId]?.projectionValues
                              ?.draftRoleSlug ?? null,
                          setThreadRole: (roleSlug) => setThreadRole(sessionId, roleSlug),
                        },
                  }
                : {}),
              setFavorite: (provider, modelId, enabled) =>
                models.setFavorite(provider, modelId, enabled),
            };
          },
        },
        ModelControls,
      ),
    );
  });
}

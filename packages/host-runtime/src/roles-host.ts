import {
  ROLES_AVATAR_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_SET_THREAD_METHOD,
  jsonValueSchema,
  rolesAvatarParamsSchema,
  rolesCatalogParamsSchema,
  rolesDeleteParamsSchema,
  rolesGetParamsSchema,
  rolesLikeParamsSchema,
  rolesListParamsSchema,
  rolesSaveParamsSchema,
  rolesSetThreadParamsSchema,
  type CatalogRoleAvatar,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { ExternalHarnessId, JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";
import { RoleCatalogService } from "./role-catalog.js";
import { createRolesSummaryRefresher } from "./roles-summary.js";
import { RoleStore } from "./role-store.js";

const roleMethods: ReadonlySet<string> = new Set([
  ROLES_LIST_METHOD,
  ROLES_GET_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_AVATAR_METHOD,
  ROLES_SET_THREAD_METHOD,
]);

export function roleRequestThreadId(request: JsonRpcRequest): string | undefined {
  if (
    request.method === ROLES_SET_THREAD_METHOD &&
    request.params &&
    typeof request.params === "object" &&
    !Array.isArray(request.params) &&
    typeof request.params.threadId === "string"
  ) {
    return request.params.threadId;
  }
  return undefined;
}

export function dispatchRoleRequest(
  host: {
    readonly dispatchReply: (
      request: JsonRpcRequest,
      run: () => Promise<void>,
      threadId?: string,
    ) => void;
    readonly writeJson: (value: JsonValue) => Promise<void>;
    readonly roles: RoleStore;
    readonly roleCatalog?: RoleCatalogService | undefined;
    readonly notifyRolesChanged?: (() => void) | undefined;
    readonly onRolesSummaryRefresh?: (() => void) | undefined;
    readonly onSetThreadRole?:
      | ((input: {
          readonly threadId: string;
          readonly roleSlug: string | null;
        }) => Promise<
          | { readonly ok: true; readonly roleSnapshot: ThreadRoleSnapshot | null }
          | { readonly ok: false; readonly message: string }
        >)
      | undefined;
  },
  request: JsonRpcRequest,
): Promise<void> | void {
  const run = async (): Promise<void> => {
    await host.writeJson(
      await handleRoleRequest(
        request,
        host.roles,
        host.roleCatalog,
        host.notifyRolesChanged,
        host.onRolesSummaryRefresh,
        host.onSetThreadRole,
      ),
    );
  };
  // `setThread` is already running inside the outer per-thread queue + reply guard;
  // returning its promise keeps subsequent same-thread requests (e.g. `turn/start`) waiting.
  if (request.method === ROLES_SET_THREAD_METHOD) return run();
  host.dispatchReply(request, run);
}

export function createRoleHost(options: {
  readonly codexhostHome: string;
  readonly diagnose: (message: string) => void;
  readonly isClosed: () => boolean;
  readonly waitForPlugins: () => Promise<void>;
  readonly preferredHarness: () => Promise<ExternalHarnessId | "codex" | undefined>;
  readonly adapters: ReadonlyMap<ExternalHarnessId, HarnessAdapter>;
}): {
  readonly catalog: RoleCatalogService;
  readonly store: RoleStore;
  readonly refreshSummary: () => Promise<void>;
} {
  const refreshSummary = createRolesSummaryRefresher({
    codexhostHome: options.codexhostHome,
    isClosed: options.isClosed,
    onError: (error: unknown) => options.diagnose(`Roles summary: ${errorMessage(error)}`),
  });
  const catalog = new RoleCatalogService({
    codexhostHome: options.codexhostHome,
    diagnose: options.diagnose,
    onCatalogRefreshed: (result) => {
      void refreshSummary(result.roles, result.fetchedAt);
    },
  });
  const store = new RoleStore({
    codexhostHome: options.codexhostHome,
    diagnose: options.diagnose,
    installedHarness: async () => {
      await options.waitForPlugins();
      const preferred = await options.preferredHarness();
      if (preferred === "codex") return "codex";
      const ready = async (adapter: HarnessAdapter) => {
        try {
          return (await adapter.inspect({ purpose: "availability" })).status === "ready";
        } catch {
          return false;
        }
      };
      const first = preferred ? options.adapters.get(preferred) : undefined;
      if (preferred && first && (await ready(first)) && options.adapters.get(preferred) === first)
        return preferred;

      // Keep parallel discovery and registration order. A lower-priority adapter
      // must not hold the Role seed lock after a usable one has been found.
      const candidates = [...options.adapters.entries()]
        .filter(([, adapter]) => adapter !== first)
        .map(([id, adapter]) => ({ id, adapter, available: ready(adapter) }));
      for (const { id, adapter, available } of candidates) {
        if ((await available) && options.adapters.get(id) === adapter) return id;
      }
      return undefined;
    },
  });
  return { catalog, store, refreshSummary: () => refreshSummary() };
}

export function isRoleMethod(method: string): boolean {
  return roleMethods.has(method);
}

export async function handleRoleRequest(
  request: JsonRpcRequest,
  store: RoleStore,
  catalog?: RoleCatalogService,
  onChanged?: () => void,
  onSummaryRefresh?: () => Promise<void> | void,
  onSetThreadRole?: (input: {
    readonly threadId: string;
    readonly roleSlug: string | null;
  }) => Promise<
    | { readonly ok: true; readonly roleSnapshot: ThreadRoleSnapshot | null }
    | { readonly ok: false; readonly message: string }
  >,
) {
  const invalid = () => rpcError(request, -32602, "Invalid Role request");
  const reply = (result: unknown) =>
    rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
  switch (request.method) {
    case ROLES_LIST_METHOD: {
      const params = rolesListParamsSchema.safeParse(request.params ?? {});
      return params.success ? reply({ roles: await store.list(params.data.locale) }) : invalid();
    }
    case ROLES_GET_METHOD: {
      const params = rolesGetParamsSchema.safeParse(request.params);
      return params.success ? reply({ role: await store.get(params.data.slug) }) : invalid();
    }
    case ROLES_SAVE_METHOD: {
      const params = rolesSaveParamsSchema.safeParse(request.params);
      if (!params.success) return invalid();
      let input = params.data;
      if (input.avatar.startsWith("catalog:")) {
        if (!catalog) {
          return rpcError(request, -32603, "Role catalog is not configured");
        }
        const materialized = await catalog.materializeCatalogAvatar(
          input.avatar as CatalogRoleAvatar,
        );
        input = { ...input, avatar: materialized };
      }
      const saved = await store.save(input);
      onChanged?.();
      await onSummaryRefresh?.();
      return reply({ role: saved });
    }
    case ROLES_DELETE_METHOD: {
      const params = rolesDeleteParamsSchema.safeParse(request.params);
      if (!params.success) return invalid();
      const deleted = await store.delete(params.data.slug);
      if (deleted) {
        onChanged?.();
        await onSummaryRefresh?.();
      }
      return reply({ deleted });
    }
    case ROLES_CATALOG_METHOD: {
      if (!catalog) {
        return rpcError(request, -32603, "Role catalog is not configured");
      }
      const params = rolesCatalogParamsSchema.safeParse(request.params ?? {});
      if (!params.success) return invalid();
      // Catalog refresh itself notifies the summary writer via onCatalogRefreshed
      // after a successful commit, avoiding stale snapshots captured before likes.
      return reply(await catalog.getCatalog(params.data));
    }
    case ROLES_LIKE_METHOD: {
      if (!catalog) {
        return rpcError(request, -32603, "Role catalog is not configured");
      }
      const params = rolesLikeParamsSchema.safeParse(request.params);
      return params.success ? reply(await catalog.likeRole(params.data.slug)) : invalid();
    }
    case ROLES_AVATAR_METHOD: {
      const params = rolesAvatarParamsSchema.safeParse(request.params);
      return params.success
        ? reply({ dataUrl: await store.readCustomAvatarDataUrl(params.data.avatar) })
        : invalid();
    }
    case ROLES_SET_THREAD_METHOD: {
      if (!onSetThreadRole) {
        return rpcError(request, -32601, "Thread role switching is unavailable");
      }
      const params = rolesSetThreadParamsSchema.safeParse(request.params);
      if (!params.success) return invalid();
      const updated = await onSetThreadRole(params.data);
      return updated.ok
        ? reply({ roleSnapshot: updated.roleSnapshot })
        : rpcError(request, -32602, updated.message);
    }
    default:
      return rpcError(request, -32601, "Unknown Role method");
  }
}

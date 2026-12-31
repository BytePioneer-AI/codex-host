/**
 * ModelDirectoryResolver (`ctx.modelDirectories`): the root owner of per-session
 * {@link ModelDirectory} instances. Both selection entries (the /model popup
 * and the composer model seat) resolve their session's directory through
 * this service, which is what makes the dual entry one shared state.
 *
 * Per-session storage follows the client service pattern (InputTriggerService /
 * CommandUiRuntime): a lazy service-internal map whose entry is deleted by the
 * owning scope's disposer. The host `dsh-scope` ScopedLayers registry does
 * does not belong here: it derives scope from the host carrier mechanism
 * (object-keyed), while client scopes tag contexts with branded SessionId
 * strings, and it models global+shadow named registries — this is a
 * per-session singleton with no global layer to merge.
 */
import type {} from "@deepseek-ai/dsh-client-product-analytics/client";
import { Service } from "@deepseek-ai/cordis";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionBinding } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import { WeakMapWithValues } from "@deepseek-ai/dsh-util-values";
import { ModelCatalogDirectory } from "./catalog.ts";
import {
  clearCatalogSnapshot,
  readCatalogSnapshot,
  writeCatalogSnapshot,
} from "./catalog-snapshot.ts";
import { preferenceCall } from "./preferences-api.ts";
import { ModelDirectory } from "./directory.ts";
import { AgentRoleStore, roleModelSelection, type AgentRole } from "./roles.ts";

function isRemoteSessionId(sessionId: SessionId): boolean {
  const id = String(sessionId);
  return id.startsWith("web-remote:") || id.startsWith("remote-control:");
}

/** Decode the owning `hostId` from a non-draft `web-remote:` SessionId before list state loads. */
export function remoteSessionHostIdOf(sessionId: string): string | undefined {
  if (!sessionId.startsWith("web-remote:") || sessionId.startsWith("web-remote:draft-")) {
    return undefined;
  }
  try {
    const base64 = sessionId.slice("web-remote:".length).replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      parsed[0] !== "local" &&
      parsed[0] !== "durable" &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return parsed[0];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Resolve a Session's remote `hostId` from list summary, live projection, or composite SessionId. */
export function resolveRemoteSessionHostId(
  sessions: Context["sessions"],
  sessionId: SessionId,
): string | undefined {
  const fromList = (
    sessions.list?.getSnapshot().byId[sessionId]?.projectionValues as
      { readonly remoteHost?: { readonly hostId?: string } | null } | undefined
  )?.remoteHost?.hostId;
  if (typeof fromList === "string" && fromList.length > 0) return fromList;
  const fromBinding = sessions
    .binding(sessionId)
    ?.session.projections.faceOf("remoteHost")
    .getSnapshot() as { readonly hostId?: unknown } | null | undefined;
  if (typeof fromBinding?.hostId === "string" && fromBinding.hostId.length > 0) {
    return fromBinding.hostId;
  }
  return remoteSessionHostIdOf(String(sessionId));
}

export function isRemoteWslSession(sessions: Context["sessions"], sessionId: SessionId): boolean {
  return resolveRemoteSessionHostId(sessions, sessionId)?.startsWith("remote-wsl:") === true;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    modelDirectories: ModelDirectoryResolver;
  }
}

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    harnessIdentity: { id: string; name: string } | null;
    modelSelectionError: { harnessId?: string; message: string } | null;
  }
}

/** Live mutable state in one holder (service methods run behind the caller-ctx tracker). */
interface LiveState {
  /** Directories keyed by Client binding, removed by their scope disposer. */
  readonly directories: WeakMapWithValues<SessionBinding, ModelDirectory>;
}

const FOCUS_REFRESH_COOLDOWN_MS = 30_000;

/** The `ctx.modelDirectories` session model-selection service. */
export class ModelDirectoryResolver extends Service {
  static inject = ["sessions", "remote", "remote.session"];

  private readonly live: LiveState = { directories: new WeakMapWithValues() };
  private readonly catalog: ModelCatalogDirectory;
  private readonly sessionCatalogs = new Map<SessionId, ModelCatalogDirectory>();
  private lastHostHome: string | undefined;
  private seededHostHome: string | undefined;
  private lastCatalogLoadAt = 0;
  private lastFocusRefreshAt = 0;

  private readHostHome(): string | undefined {
    const home = this.ctx.remote.$host?.home;
    return typeof home === "string" && home.length > 0 ? home : undefined;
  }

  /** Existing ready Harness groups, shared with discovery surfaces without another catalog read. */
  get harnessCatalog() {
    return this.catalog.store;
  }

  /** Return the shared local model catalog, reusing any cached snapshot or in-flight load. */
  loadCatalog() {
    return this.catalog.load();
  }

  /** Page-wide local Host Role directory shared by the Roles gallery, Harness picker, and `@` menu. */
  readonly roles = new AgentRoleStore();
  private readonly remoteRoles = new Map<string, AgentRoleStore>();

  /** Host-scoped Role directory; remote Peers stay isolated from the local Host Role registry. */
  rolesForHost(hostId: string): AgentRoleStore {
    if (hostId === "local") return this.roles;
    let store = this.remoteRoles.get(hostId);
    if (store === undefined) {
      store = new AgentRoleStore(hostId);
      this.remoteRoles.set(hostId, store);
    }
    return store;
  }

  /**
   * Resolve the ready model selection for a Role before creating a blank draft.
   * @param role - the Role to start from.
   * @returns the resolved selection, or throws when the Role's Harness has no available models.
   */
  async resolveRoleSelection(role: AgentRole) {
    const catalog = await this.catalog.load();
    const group = catalog.groups.find((candidate) => candidate.id === role.harnessId);
    const selection = roleModelSelection(
      role,
      group,
      catalog.rememberedSelections?.[role.harnessId],
    );
    if (group === undefined || selection === undefined)
      throw new Error(`No models are available for ${role.harnessId}.`);
    return selection;
  }

  /**
   * Bind a local blank draft to a Role, pre-filling its Harness, Model, and Thinking.
   * @param sessionId - the draft to bind.
   * @param role - the Role to start from.
   * @returns the Host outcome.
   */
  async startWithRole(sessionId: SessionId, role: AgentRole): Promise<void> {
    const selection = await this.resolveRoleSelection(role);
    const result = await this.ctx.remote.session.selectModel({
      sessionId,
      ...selection,
      roleSlug: role.slug,
    });
    if (!result.ok) throw new Error(result.error.message);
  }

  /**
   * @param ctx - owning root context (the service registers itself as `models`).
   */
  constructor(ctx: Context) {
    super(ctx, "modelDirectories");
    const initialHostHome = this.readHostHome();
    if (initialHostHome !== undefined) this.lastHostHome = initialHostHome;
    const snapshot = readCatalogSnapshot(initialHostHome);
    if (snapshot !== undefined && snapshot.hostHome !== null) {
      this.seededHostHome = snapshot.hostHome;
    }
    this.catalog = new ModelCatalogDirectory(ctx, undefined, {
      ...(snapshot === undefined ? {} : { seed: snapshot.catalog }),
      onLoaded: (catalog) => {
        this.lastCatalogLoadAt = Date.now();
        const hostHome = this.readHostHome() ?? this.lastHostHome;
        if (hostHome === undefined && this.seededHostHome !== undefined) return;
        writeCatalogSnapshot(catalog, hostHome ?? null);
      },
    });
    void this.migrateLegacyFavorites().catch(() => {});
    ctx.remote.$on("codexhost/preferences-changed", () => this.refreshCatalogs());
    ctx.remote.$on("codexhost/display-settings-changed", () => this.refreshCatalogs());
    ctx.remote.$on("codexhost/harness-inspection-changed", () => {
      this.catalog.refresh();
      for (const [id, catalog] of this.sessionCatalogs) {
        if (!isRemoteSessionId(id)) catalog.refresh();
      }
    });
    ctx.remote.$on("codexhost/roles/changed", (payload) => {
      const hostId = payload?.hostId;
      if (typeof hostId === "string" && hostId !== "local") {
        const store = this.remoteRoles.get(hostId);
        if (store !== undefined && store.store.getSnapshot().status !== "idle")
          void store.refresh().catch(() => undefined);
        return;
      }
      void this.roles.refresh().catch(() => undefined);
    });
    ctx.effect(() => {
      const refreshOnFocus = () => {
        if (this.catalog.store.getSnapshot().status === "loading") return;
        const now = Date.now();
        if (
          now - this.lastFocusRefreshAt < FOCUS_REFRESH_COOLDOWN_MS ||
          now - this.lastCatalogLoadAt < FOCUS_REFRESH_COOLDOWN_MS
        ) {
          return;
        }
        this.lastFocusRefreshAt = now;
        this.refreshCatalogs();
      };
      const focus = () => refreshOnFocus();
      const visible = () => {
        if (document.visibilityState === "visible") refreshOnFocus();
      };
      window.addEventListener("focus", focus);
      document.addEventListener("visibilitychange", visible);
      return () => {
        window.removeEventListener("focus", focus);
        document.removeEventListener("visibilitychange", visible);
        this.catalog.dispose();
        for (const catalog of this.sessionCatalogs.values()) catalog.dispose();
        this.sessionCatalogs.clear();
      };
    }, "ui-model-selection: catalog lifecycle");
    void (snapshot === undefined ? this.catalog.load() : this.catalog.revalidate()).catch(() => {
      /* selectors expose the shared error */
    });
    ctx.on("connection/reset", () => {
      const nextHostHome = this.readHostHome();
      const previousHostHome = this.lastHostHome ?? this.seededHostHome;
      const hostChanged =
        previousHostHome !== undefined &&
        nextHostHome !== undefined &&
        previousHostHome !== nextHostHome;
      if (nextHostHome !== undefined) {
        this.lastHostHome = nextHostHome;
        this.seededHostHome = undefined;
      }
      if (hostChanged) clearCatalogSnapshot();
      const sameKnownHost =
        !hostChanged && previousHostHome !== undefined && nextHostHome !== undefined;
      const resetOptions = hostChanged
        ? { clear: true }
        : sameKnownHost
          ? { preserveInflight: true }
          : undefined;
      this.catalog.resetGeneration(resetOptions);
      if (this.roles.store.getSnapshot().status !== "idle")
        void this.roles.refresh().catch(() => undefined);
      for (const store of this.remoteRoles.values()) {
        if (store.store.getSnapshot().status !== "idle")
          void store.refresh().catch(() => undefined);
      }
      for (const [id, catalog] of this.sessionCatalogs) {
        if (isRemoteWslSession(this.ctx.sessions, id)) continue;
        catalog.resetGeneration(resetOptions);
      }
      for (const directory of this.live.directories.values) directory.resetConnected();
    });
    ctx.remote.$on("llm/adapters-updated", () => {
      this.refreshCatalogs();
    });
    ctx.remote.$on("settings/document-updated", () => {
      this.refreshCatalogs();
    });
    ctx.remote.$on("credentials/record-updated", () => {
      this.refreshCatalogs();
    });
    ctx.remote.$on("credentials/reference-updated", () => {
      this.refreshCatalogs();
    });
  }
  private refreshCatalogs(): void {
    this.catalog.refresh();
    for (const [id, catalog] of this.sessionCatalogs) {
      if (isRemoteWslSession(this.ctx.sessions, id)) continue;
      catalog.refresh();
    }
  }
  private async migrateLegacyFavorites() {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem("codexhost:model-favorites:v1");
    } catch {
      /* No browser storage is also a valid starting point. */
    }
    if (raw === null) return;
    const grouped = new Map<string, string[]>();
    try {
      const old: unknown = JSON.parse(raw);
      if (Array.isArray(old))
        for (const key of old) {
          try {
            const pair: unknown = JSON.parse(String(key));
            if (
              Array.isArray(pair) &&
              pair.length === 2 &&
              pair.every((value) => typeof value === "string")
            )
              grouped.set(pair[0], [...(grouped.get(pair[0]) ?? []), pair[1]]);
          } catch {
            /* Invalid old rows are skipped. */
          }
        }
    } catch {
      /* Malformed legacy value is ignored. */
    }
    if (grouped.size === 0) return;
    await preferenceCall("migrate", {
      favorites: [...grouped].map(([provider, modelIds]) => ({ provider, modelIds })),
    });
    try {
      localStorage.removeItem("codexhost:model-favorites:v1");
    } catch {
      /* Ignore storage removal errors after migration. */
    }
    this.refreshCatalogs();
  }
  async refreshModels(harnessId?: string, sessionId?: SessionId): Promise<void> {
    const sessionCatalog =
      sessionId === undefined ? undefined : this.sessionCatalogs.get(sessionId);
    if (sessionCatalog === undefined) {
      await this.catalog.refreshModels(harnessId);
      return;
    }
    const [, sessionResult] = await Promise.allSettled([
      this.catalog.refreshModels(harnessId),
      sessionCatalog.refreshModels(harnessId),
    ]);
    if (sessionResult.status === "rejected") throw sessionResult.reason;
  }

  async setFavorite(provider: string, modelId: string, enabled: boolean) {
    await preferenceCall("patch", {
      operation: { kind: "favorite", harnessId: provider, modelId, enabled },
    });
    this.refreshCatalogs();
    await this.catalog.load();
  }

  /**
   * Wait for an existing blank-draft directory's pending selection queue without
   * creating a directory when none has been mounted yet.
   * @param sessionId - the owning session.
   */
  async waitForPendingSelection(sessionId: SessionId): Promise<RemoteResult<void>> {
    const binding = this.ctx.sessions.binding(sessionId);
    const directory = binding === undefined ? undefined : this.live.directories.get(binding);
    if (directory === undefined) return { ok: true, value: undefined };
    return directory.waitForPendingDraftSelect();
  }

  /**
   * Resolve the per-session shared directory (lazy; the scope disposer
   * removes and disposes it). Unknown sessions fail loud.
   * @param sessionId - the owning session.
   * @returns the resident directory both entries share.
   */
  directoryFor(sessionId: SessionId): ModelDirectory {
    const { live } = this;
    const sessions = this.ctx.sessions;
    const actx = sessions.scope(sessionId);
    if (actx === undefined)
      throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no scope`);
    const binding = sessions.binding(sessionId);
    if (binding === undefined)
      throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no binding`);
    const existing = live.directories.get(binding);
    if (existing !== undefined) return existing;
    // Remote and existing non-blank sessions isolate their per-session catalog from the global one.
    // Local non-blank sessions seed frame 0 from the ready local catalog while silently fetching their own.
    // Desktop WSL sessions expose no CodexHost model catalog; skip fetching to avoid spurious errors.
    const remote = isRemoteSessionId(sessionId);
    const wsl = isRemoteWslSession(sessions, sessionId);
    const useSessionCatalog = !wsl && (remote || !binding.session.getSnapshot().blank);
    const localSeed =
      useSessionCatalog && !remote
        ? (this.catalog.store.getSnapshot().value ?? undefined)
        : undefined;
    const catalog =
      useSessionCatalog || wsl
        ? new ModelCatalogDirectory(
            this.ctx,
            sessionId,
            localSeed === undefined ? undefined : { seed: localSeed },
          )
        : this.catalog;
    if (useSessionCatalog) this.sessionCatalogs.set(sessionId, catalog);
    const directory = new ModelDirectory(
      this.ctx.remote.session,
      sessionId,
      () =>
        sessions.subagentAddress(sessionId) === undefined &&
        !isRemoteWslSession(sessions, sessionId),
      catalog,
      binding.session.projections.faceOf("modelSelection"),
      () => binding.session.getSnapshot().blank,
      (name, attributes) => this.ctx.get("productAnalytics")?.track(name, attributes),
      {
        projectedError: binding.session.projections.faceOf("modelSelectionError"),
        harnessIdentity: binding.session.projections.faceOf("harnessIdentity"),
      },
    );
    live.directories.set(binding, directory);
    actx.effect(
      () => () => {
        directory.dispose();
        if (useSessionCatalog || wsl) {
          catalog.dispose();
          if (this.sessionCatalogs.get(sessionId) === catalog) {
            this.sessionCatalogs.delete(sessionId);
          }
        }
        live.directories.delete(binding);
      },
      "ui-model-selection: session directory",
    );
    if (useSessionCatalog) {
      void (localSeed === undefined ? catalog.load() : catalog.revalidate()).catch(() => {
        /* The directory exposes the failure; opening its menu can retry. */
      });
    }
    return directory;
  }
}

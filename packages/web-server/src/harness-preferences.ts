/** Web preferences use the shared owner RPC. */
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  HARNESS_PREFERENCES_GET_METHOD,
  HARNESS_NORMALIZE_SELECTION_METHOD,
  harnessStoredSelectionSchema,
  type HarnessModelRef,
  HARNESS_PREFERENCES_PATCH_METHOD,
  harnessPreferenceSnapshotSchema,
  harnessPreferenceOperationSchema,
  harnessIdSchema,
  harnessModelRefFromKey,
  harnessModelRefKey,
  type HarnessModelServiceTier,
  type HarnessPreferenceOperation,
  type HarnessPreferenceSnapshot,
} from "@codexhost/shared-contracts";
import type { ModelSelection } from "./ch-harness-catalog.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import { type EventHub, RpcError, type RpcRegistry } from "./transport.ts";
import type { ModelGroup } from "./harnesses.ts";

const PREFERENCE_REVISION_CONFLICT_CODE = -32091;

// Only the Host owning the catalog can interpret historical Adapter IDs.
export async function normalizeWebSelection(
  host: Pick<ChHostClient, "request">,
  harnessId: string,
  model: HarnessModelRef | undefined,
  thinkingOptionId: string | undefined,
  context?: { threadId?: string; cwd?: string | undefined },
) {
  if (harnessId !== "codex" && (model || thinkingOptionId)) {
    try {
      const result = harnessStoredSelectionSchema.parse(
        await host.request(HARNESS_NORMALIZE_SELECTION_METHOD, {
          ...context,
          harnessId,
          ...(model ? { model } : {}),
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
        }),
      );
      return {
        model: result.model ?? model,
        thinkingOptionId: result.thinkingOptionId ?? thinkingOptionId,
      };
    } catch {
      // Older Hosts support only the original selection methods.
    }
  }
  return { model, thinkingOptionId };
}

export class WebHarnessPreferences {
  private unsubscribe: (() => void) | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private cached: HarnessPreferenceSnapshot | undefined;
  private inflight: Promise<HarnessPreferenceSnapshot> | undefined;
  private cacheGeneration = 0;
  constructor(
    private readonly host: ChHostClient,
    private readonly events: EventHub,
  ) {
    if (host.realtime)
      this.unsubscribe = host.realtime.subscribe((event) => {
        if (event.type === "preferences-changed") {
          if (this.cached !== undefined && event.revision <= this.cached.revision) return;
          this.invalidateCache();
          events.emit("codexhost/preferences-changed");
        } else if (event.type === "hello") {
          this.invalidateCache();
          events.emit("codexhost/preferences-changed");
        }
      });
    if (!host.realtime) {
      let revision = -1;
      let busy = false;
      this.pollTimer = setInterval(() => {
        if (busy) return;
        busy = true;
        void this.get(true)
          .then((snapshot) => {
            if (!this.closed && snapshot.revision !== revision) {
              revision = snapshot.revision;
              events.emit("codexhost/preferences-changed");
            }
          })
          .catch(() => {})
          .finally(() => {
            busy = false;
          });
      }, 3000);
      this.pollTimer.unref();
    }
  }
  private invalidateCache(): void {
    this.cacheGeneration += 1;
    this.cached = undefined;
    this.inflight = undefined;
  }
  async get(forceRefresh = false): Promise<HarnessPreferenceSnapshot> {
    if (!forceRefresh) {
      if (this.cached !== undefined) return this.cached;
      if (this.inflight !== undefined) return this.inflight;
    }
    const generation = this.cacheGeneration;
    const request = this.host
      .request(HARNESS_PREFERENCES_GET_METHOD, { scope: "external" })
      .then((value) => {
        const snapshot = harnessPreferenceSnapshotSchema.parse(value);
        if (!this.closed && generation === this.cacheGeneration) {
          this.cached = snapshot;
        }
        return snapshot;
      })
      .catch((error: unknown) => {
        if (generation === this.cacheGeneration) this.invalidateCache();
        throw error;
      })
      .finally(() => {
        if (this.inflight === request) this.inflight = undefined;
      });
    this.inflight = request;
    return request;
  }
  private async patch(
    operations: HarnessPreferenceOperation[],
    initializeOnly = false,
    expectedRevision?: number,
  ) {
    const input = {
      scope: "external",
      operations,
      initializeOnly,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    };
    try {
      const result = harnessPreferenceSnapshotSchema.parse(
        await this.host.request(HARNESS_PREFERENCES_PATCH_METHOD, input),
      );
      this.cacheGeneration += 1;
      this.cached = result;
      this.inflight = undefined;
      this.events.emit("codexhost/preferences-changed");
      return result;
    } catch (error) {
      this.invalidateCache();
      throw error;
    }
  }
  async configuration(harnessId: string) {
    return (await this.get()).values.newThread?.byHarness[harnessId];
  }
  async muteGroupMemberNotifications(): Promise<boolean> {
    try {
      return (await this.get()).values.muteGroupMemberNotifications === true;
    } catch {
      return false;
    }
  }
  /** The Host replaces the whole Harness entry. Preserve the saved permission unless
   * explicitly selected, retrying once from a fresh snapshot on a concurrent edit. */
  async rememberSelection(selection: ModelSelection, permissionModeId?: string): Promise<void> {
    const { provider, model, reasoningEffort } = selection;
    for (let attempt = 0; ; attempt++) {
      const { revision, values } = await this.get(attempt > 0);
      const mode = permissionModeId ?? values.newThread?.byHarness[provider]?.permissionModeId;
      try {
        await this.remember(
          provider,
          {
            model: harnessModelRefFromKey(model),
            thinkingOptionId: reasoningEffort,
            ...(mode ? { permissionModeId: mode } : {}),
          },
          revision,
        );
        return;
      } catch (error) {
        if (
          attempt > 0 ||
          !(error instanceof RpcError) ||
          (error.details as { hostCode?: unknown }).hostCode !== PREFERENCE_REVISION_CONFLICT_CODE
        )
          throw error;
      }
    }
  }
  /** The Model default and the default Harness land in one operation, so one revision check
   * covers both and a rejected write saves neither. */
  async remember(
    harnessId: string,
    configuration: {
      model?: { id: string; serviceTier?: HarnessModelServiceTier | undefined };
      thinkingOptionId?: string | undefined;
      permissionModeId?: string | undefined;
    },
    expectedRevision?: number,
  ) {
    const id = harnessIdSchema.parse(harnessId);
    const operation = harnessPreferenceOperationSchema.parse({
      kind: "newThread",
      lastHarness: id,
      harnessId: id,
      configuration,
    });
    await this.patch([operation], false, expectedRevision);
  }
  async decorate<
    T extends {
      default: { provider: string; model: string; reasoningEffort?: string };
      groups: ModelGroup[];
    },
  >(catalog: T, snapshot = this.get(true).catch(() => undefined), projectHarnessId?: string) {
    const external = await snapshot;
    if (external) {
      const favorites = external.values.favorites;
      const configurationFor = (harnessId: string) =>
        external.values.newThread?.byHarness[harnessId];
      const findModel = (group: ModelGroup, key?: string) =>
        key === undefined
          ? undefined
          : group.models.find((item) =>
              [item.id, item.fastModel, item.ultrafastModel].includes(key),
            );
      // A pending migration (e.g. activeModel scope) still needs a usable projection.
      const projected = new Map<string, Awaited<ReturnType<typeof normalizeWebSelection>>>();
      await Promise.all(
        catalog.groups.map(async (group) => {
          const saved = configurationFor(group.id);
          if (!saved?.thinkingOptionId) return;
          const key = saved.model ? harnessModelRefKey(saved.model) : group.defaultModelId;
          const model = findModel(group, key);
          if (!model?.reasoning?.efforts.some((option) => option.id === saved.thinkingOptionId)) {
            projected.set(
              group.id,
              await normalizeWebSelection(this.host, group.id, saved.model, saved.thinkingOptionId),
            );
          }
        }),
      );
      const preferred =
        catalog.groups.find(
          (group) => group.id === (projectHarnessId ?? external.values.newThread?.lastHarness),
        ) ?? catalog.groups.find((group) => group.id === catalog.default.provider);
      const selectionFor = (
        group: ModelGroup,
        fallbackModelId?: string,
      ): { provider: string; model: string; reasoningEffort?: string } | undefined => {
        const configuration = projected.get(group.id) ?? configurationFor(group.id);
        const modelRef = configuration?.model;
        const model =
          // A remembered speed variant restores its base Model.
          findModel(group, modelRef && harnessModelRefKey(modelRef)) ??
          group.models.find((model) => model.id === fallbackModelId) ??
          group.models[0];
        if (!model) return undefined;
        const effort =
          model.deferredThinkingValidation ||
          model.reasoning?.efforts.some((option) => option.id === configuration?.thinkingOptionId)
            ? configuration?.thinkingOptionId
            : model.reasoning?.defaultEffort;
        return {
          provider: group.id,
          model: model.id,
          ...(effort ? { reasoningEffort: effort } : {}),
        };
      };
      const rememberedSelections = Object.fromEntries(
        catalog.groups.flatMap((group) => {
          const saved = configurationFor(group.id);
          if (!saved?.model && !saved?.thinkingOptionId) return [];
          const selection = selectionFor(group, group.defaultModelId);
          return selection ? ([[group.id, selection]] as const) : [];
        }),
      );
      const defaultSelection = preferred
        ? selectionFor(
            preferred,
            preferred.id === catalog.default.provider ? catalog.default.model : undefined,
          )
        : undefined;
      return {
        ...catalog,
        default: defaultSelection ?? catalog.default,
        rememberedSelections,
        modelFavorites: favorites,
        preferencesAvailable: true,
      };
    }
    // An older Host may lack preference RPCs; ordinary Sessions stay usable.
    return {
      ...catalog,
      rememberedSelections: {},
      modelFavorites: {},
      preferencesAvailable: false,
    };
  }
  register(rpc: RpcRegistry) {
    rpc.register("codexhost/preferences/get", async () => {
      const external = await this.get();
      return {
        idleRelease: external.values.idleRelease ?? DEFAULT_IDLE_RELEASE_SETTINGS,
        idleReleaseAvailable: true,
        showGroupChatsInSidebar: external.values.showGroupChatsInSidebar ?? true,
        muteGroupMemberNotifications: external.values.muteGroupMemberNotifications ?? false,
        revision: external.revision,
      };
    });
    rpc.register("codexhost/preferences/patch", async (args) => {
      const operation = harnessPreferenceOperationSchema.parse(args.operation);
      return this.patch([operation]);
    });
    rpc.register("codexhost/preferences/migrate", async (args) => {
      const favorites = Array.isArray(args.favorites)
        ? (args.favorites as Array<{ provider: string; modelIds: string[] }>)
        : [];
      for (const entry of favorites) {
        const operation = harnessPreferenceOperationSchema.parse({
          kind: "favorites",
          harnessId: entry.provider,
          modelIds: entry.modelIds,
        });
        await this.patch([operation], true);
      }
      return {};
    });
  }
  async close() {
    this.closed = true;
    this.invalidateCache();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.unsubscribe?.();
  }
}

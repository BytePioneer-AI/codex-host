/** Durable preferences. The runtime owner serializes mutations; browsers never write this file. */
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  harnessPreferencePatchSchema,
  harnessPreferenceScopeSchema,
  harnessPreferencesDocumentSchema,
  type HarnessPreferencePatch,
  type HarnessPreferenceScope,
  type HarnessPreferenceSnapshot,
  type HarnessPreferenceValues,
} from "@codexhost/shared-contracts";
import { renameWithWindowsRetry } from "./rename-with-windows-retry.js";

type Document = ReturnType<typeof harnessPreferencesDocumentSchema.parse>;
type MigrateModels = (values: HarnessPreferenceValues, migrated: Set<string>) => Promise<void>;
// Older stores already carry unowned scopes through writes verbatim.
const MODEL_REF_MIGRATION = "model-ref-migration-v1";
const GROUP_CHATS_SIDEBAR_PREFERENCE = "group-chats-sidebar-v1";
const GROUP_MEMBER_NOTIFICATIONS_PREFERENCE = "group-member-notifications-v1";
const UPDATE_BACKGROUND_STAGING_PREFERENCE = "update-background-staging-v1";
export class HarnessPreferenceConflict extends Error {}

function readRetainedGroupChatsSidebar(retained: Record<string, unknown>): boolean | undefined {
  const entry = retained[GROUP_CHATS_SIDEBAR_PREFERENCE];
  if (typeof entry === "boolean") return entry;
  if (typeof entry === "object" && entry !== null && "visible" in entry) {
    const visible = (entry as { visible?: unknown }).visible;
    if (typeof visible === "boolean") return visible;
  }
  return undefined;
}

function readRetainedGroupMemberNotifications(
  retained: Record<string, unknown>,
): boolean | undefined {
  const entry = retained[GROUP_MEMBER_NOTIFICATIONS_PREFERENCE];
  if (typeof entry === "boolean") return entry;
  if (typeof entry === "object" && entry !== null && "muted" in entry) {
    const muted = (entry as { muted?: unknown }).muted;
    if (typeof muted === "boolean") return muted;
  }
  return undefined;
}

function readRetainedUpdateBackgroundStaging(
  retained: Record<string, unknown>,
): boolean | undefined {
  const entry = retained[UPDATE_BACKGROUND_STAGING_PREFERENCE];
  if (typeof entry === "boolean") return entry;
  if (typeof entry === "object" && entry !== null && "enabled" in entry) {
    const enabled = (entry as { enabled?: unknown }).enabled;
    if (typeof enabled === "boolean") return enabled;
  }
  return undefined;
}

function hydrateScopeValues(
  values: HarnessPreferenceValues,
  retained: Record<string, unknown>,
): HarnessPreferenceValues {
  const hydrated = structuredClone(values);
  const retainedVisible = readRetainedGroupChatsSidebar(retained);
  if (retainedVisible !== undefined) {
    hydrated.showGroupChatsInSidebar = retainedVisible;
  }
  const retainedGroupNotificationsMuted = readRetainedGroupMemberNotifications(retained);
  if (retainedGroupNotificationsMuted !== undefined) {
    hydrated.muteGroupMemberNotifications = retainedGroupNotificationsMuted;
  }
  const retainedUpdateStaging = readRetainedUpdateBackgroundStaging(retained);
  if (retainedUpdateStaging !== undefined) {
    hydrated.updateBackgroundStaging = retainedUpdateStaging;
  }
  return hydrated;
}

function stripLegacyOnlyFields(values: HarnessPreferenceValues): HarnessPreferenceValues {
  const copy = structuredClone(values);
  delete copy.showGroupChatsInSidebar;
  delete copy.muteGroupMemberNotifications;
  delete copy.updateBackgroundStaging;
  return copy;
}

function documentFingerprint(document: Document, retained: Record<string, unknown>): string {
  return JSON.stringify({
    document,
    groupChatsSidebar: readRetainedGroupChatsSidebar(retained),
    groupMemberNotifications: readRetainedGroupMemberNotifications(retained),
    updateBackgroundStaging: readRetainedUpdateBackgroundStaging(retained),
  });
}

export class HarnessPreferencesStore {
  readonly file: string;
  private tail: Promise<unknown> = Promise.resolve();
  private watcher: FSWatcher | undefined;
  private watching: Promise<void> | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private fingerprint: string | undefined;
  private listeners = new Set<(revision: number) => void>();
  private closed = false;
  constructor(private readonly directory: string) {
    this.file = join(directory, "harness-preferences-v1.json");
  }

  private async read(): Promise<{ document: Document; retained: Record<string, unknown> }> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.file, "utf8"));
      const scopes =
        typeof raw === "object" && raw !== null && "scopes" in raw ? raw.scopes : undefined;
      const owned: Record<string, unknown> = {};
      const retained: Record<string, unknown> = {};
      if (typeof scopes === "object" && scopes !== null && !Array.isArray(scopes))
        for (const [scope, values] of Object.entries(scopes))
          (harnessPreferenceScopeSchema.safeParse(scope).success ? owned : retained)[scope] =
            values;
      const document = harnessPreferencesDocumentSchema.parse({
        ...(raw as object),
        ...(scopes === undefined ? {} : { scopes: owned }),
      });
      return { document, retained };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { document: { version: 1, revision: 0, scopes: {} }, retained: {} };
      throw new Error("Could not read Harness preferences");
    }
  }
  async get(
    scope: HarnessPreferenceScope = "external",
    migrateModels?: MigrateModels,
  ): Promise<HarnessPreferenceSnapshot> {
    harnessPreferenceScopeSchema.parse(scope);
    if (migrateModels) return this.update(scope, migrateModels);
    const { document, retained } = await this.read();
    return {
      scope,
      revision: document.revision,
      values: hydrateScopeValues(document.scopes[scope] ?? { favorites: {} }, retained),
    };
  }
  patch(
    input: HarnessPreferencePatch,
    migrateModels?: MigrateModels,
  ): Promise<HarnessPreferenceSnapshot> {
    const request = harnessPreferencePatchSchema.parse(input);
    return this.update(
      request.scope,
      async (values, migrated) => {
        // Edit canonical favorites; legacy initialize-only imports are migrated after insertion.
        if (!request.initializeOnly) await migrateModels?.(values, migrated);
        const importModel = (id: string) => {
          if (!request.initializeOnly) return;
          for (const key of migrated) {
            if (key === id || key.startsWith(id + ":")) migrated.delete(key);
          }
        };
        for (const operation of request.operations) {
          if (operation.kind === "idleRelease") {
            if (!request.initializeOnly || values.idleRelease === undefined)
              values.idleRelease = operation.value;
          } else if (operation.kind === "favorites") {
            if (!request.initializeOnly || values.favorites[operation.harnessId] === undefined) {
              values.favorites[operation.harnessId] = [...new Set(operation.modelIds)];
              if (operation.modelIds.length) importModel(operation.harnessId);
            }
          } else if (operation.kind === "favorite") {
            const favorites = new Set(values.favorites[operation.harnessId] ?? []);
            if (operation.enabled) {
              favorites.add(operation.modelId);
              importModel(operation.harnessId);
            } else favorites.delete(operation.modelId);
            values.favorites[operation.harnessId] = [...favorites];
          } else if (operation.kind === "delegation") {
            const { harnessId, configuration } = operation;
            const byHarness = values.delegation?.byHarness ?? {};
            const exists = Object.hasOwn(byHarness, harnessId);
            if (request.initializeOnly && exists) continue;
            if (configuration === null) {
              if (!exists) continue;
              const remaining = Object.fromEntries(
                Object.entries(byHarness).filter(([id]) => id !== harnessId),
              );
              if (Object.keys(remaining).length === 0) delete values.delegation;
              else values.delegation = { byHarness: remaining };
            } else {
              values.delegation = { byHarness: { ...byHarness, [harnessId]: configuration } };
              if (configuration.model || configuration.thinkingOptionId) importModel(harnessId);
            }
          } else if (operation.kind === "groupChatsSidebar") {
            if (!request.initializeOnly || values.showGroupChatsInSidebar === undefined) {
              values.showGroupChatsInSidebar = operation.visible;
            }
          } else if (operation.kind === "groupMemberNotifications") {
            if (!request.initializeOnly || values.muteGroupMemberNotifications === undefined) {
              values.muteGroupMemberNotifications = operation.muted;
            }
          } else if (operation.kind === "updateBackgroundStaging") {
            if (!request.initializeOnly || values.updateBackgroundStaging === undefined) {
              values.updateBackgroundStaging = operation.enabled;
            }
          } else {
            const defaults = values.newThread ?? { byHarness: {} };
            if (
              operation.lastHarness &&
              (!request.initializeOnly || defaults.lastHarness === undefined)
            )
              defaults.lastHarness = operation.lastHarness;
            if (
              operation.harnessId &&
              operation.configuration &&
              (!request.initializeOnly || defaults.byHarness[operation.harnessId] === undefined)
            ) {
              defaults.byHarness[operation.harnessId] = operation.configuration;
              if (operation.configuration.model || operation.configuration.thinkingOptionId)
                importModel(operation.harnessId);
            }
            values.newThread = defaults;
          }
        }
        if (request.initializeOnly) await migrateModels?.(values, migrated);
      },
      request.expectedRevision,
    );
  }
  private update(
    scope: HarnessPreferenceScope,
    mutate: MigrateModels,
    expectedRevision?: number,
  ): Promise<HarnessPreferenceSnapshot> {
    const work = this.tail.then(async () => {
      if (this.closed) throw new Error("Harness preferences store is closed");
      const { document, retained } = await this.read();
      if (expectedRevision !== undefined && expectedRevision !== document.revision)
        throw new HarnessPreferenceConflict("Harness preferences changed; refresh before editing");
      const rawScopeValues = document.scopes[scope] ?? { favorites: {} };
      const values = hydrateScopeValues(rawScopeValues, retained);
      const before = structuredClone(values);
      const hadInlineSidebarField = rawScopeValues.showGroupChatsInSidebar !== undefined;
      const hadInlineGroupNotificationsField =
        rawScopeValues.muteGroupMemberNotifications !== undefined;
      const hadInlineUpdateStagingField = rawScopeValues.updateBackgroundStaging !== undefined;
      const marker = retained[MODEL_REF_MIGRATION];
      const previous = new Set<string>(
        Array.isArray(marker) ? marker.filter((id): id is string => typeof id === "string") : [],
      );
      const migrated = new Set(previous);
      await mutate(values, migrated);
      const changed = !isDeepStrictEqual(before, values);
      const markerChanged = !isDeepStrictEqual(previous, migrated);
      const nextSidebarVisible = values.showGroupChatsInSidebar;
      const retainedSidebarChanged =
        nextSidebarVisible !== readRetainedGroupChatsSidebar(retained) || hadInlineSidebarField;
      const nextGroupNotificationsMuted = values.muteGroupMemberNotifications;
      const retainedGroupNotificationsChanged =
        nextGroupNotificationsMuted !== readRetainedGroupMemberNotifications(retained) ||
        hadInlineGroupNotificationsField;
      const nextUpdateStaging = values.updateBackgroundStaging;
      const retainedUpdateStagingChanged =
        nextUpdateStaging !== readRetainedUpdateBackgroundStaging(retained) ||
        hadInlineUpdateStagingField;
      if (changed) {
        document.revision++;
      }
      if (
        changed ||
        hadInlineSidebarField ||
        hadInlineGroupNotificationsField ||
        hadInlineUpdateStagingField
      ) {
        document.scopes[scope] = stripLegacyOnlyFields(values);
        harnessPreferencesDocumentSchema.parse(document);
      }
      if (nextSidebarVisible !== undefined) {
        retained[GROUP_CHATS_SIDEBAR_PREFERENCE] = { visible: nextSidebarVisible };
      } else {
        delete retained[GROUP_CHATS_SIDEBAR_PREFERENCE];
      }
      if (nextGroupNotificationsMuted !== undefined) {
        retained[GROUP_MEMBER_NOTIFICATIONS_PREFERENCE] = { muted: nextGroupNotificationsMuted };
      } else {
        delete retained[GROUP_MEMBER_NOTIFICATIONS_PREFERENCE];
      }
      if (nextUpdateStaging !== undefined) {
        retained[UPDATE_BACKGROUND_STAGING_PREFERENCE] = { enabled: nextUpdateStaging };
      } else {
        delete retained[UPDATE_BACKGROUND_STAGING_PREFERENCE];
      }
      if (markerChanged) retained[MODEL_REF_MIGRATION] = [...migrated];
      if (
        changed ||
        markerChanged ||
        retainedSidebarChanged ||
        retainedGroupNotificationsChanged ||
        retainedUpdateStagingChanged
      ) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const temporary = `${this.file}.${randomUUID()}.tmp`;
        try {
          const persistedScopes: Record<string, unknown> = {};
          for (const [scopeKey, scopeValues] of Object.entries(document.scopes)) {
            persistedScopes[scopeKey] = stripLegacyOnlyFields(scopeValues);
          }
          const persisted = { ...document, scopes: { ...retained, ...persistedScopes } };
          await writeFile(temporary, JSON.stringify(persisted) + "\n", {
            flag: "wx",
            mode: 0o600,
          });
          await renameWithWindowsRetry(temporary, this.file);
        } finally {
          await rm(temporary, { force: true });
        }
        if (changed) this.publish(document, retained);
      }
      return { scope, revision: document.revision, values: structuredClone(values) };
    });
    this.tail = work.catch(() => {});
    return work;
  }
  private publish(document: Document, retained: Record<string, unknown>) {
    const fingerprint = documentFingerprint(document, retained);
    if (this.closed || this.fingerprint === fingerprint) return;
    this.fingerprint = fingerprint;
    for (const listener of this.listeners) {
      try {
        listener(document.revision);
      } catch {
        /* Observers cannot reject an accepted write. */
      }
    }
  }
  async subscribe(listener: (revision: number) => void): Promise<() => void> {
    if (this.closed) throw new Error("Harness preferences store is closed");
    this.listeners.add(listener);
    if (!this.watching)
      this.watching = (async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        if (this.closed) return;
        const initial = await this.read();
        this.fingerprint = documentFingerprint(initial.document, initial.retained);
        if (this.closed) return;
        const refresh = () => {
          void this.read()
            .then(({ document, retained }) => this.publish(document, retained))
            .catch(() => {});
        };
        this.watcher = watch(this.directory, { persistent: false }, (_event, name) => {
          if (name && name.toString() !== "harness-preferences-v1.json") return;
          if (this.refreshTimer) clearTimeout(this.refreshTimer);
          this.refreshTimer = setTimeout(refresh, 30);
          this.refreshTimer.unref();
        });
        this.watcher.on("error", () => {});
      })();
    try {
      await this.watching;
    } catch (error) {
      this.listeners.delete(listener);
      this.watching = undefined;
      throw error;
    }
    return () => this.listeners.delete(listener);
  }
  async close() {
    this.closed = true;
    this.watcher?.close();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.listeners.clear();
    await this.tail;
  }
}

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ROLE_AVATAR_FILENAME_PATTERN,
  ROLE_SLUG_PATTERN,
  SYNC_CHANGED_EVENT,
  agentRoleSchema,
  harnessDisplayEntriesSchema,
  type AgentRole,
  type BrowserPreferencesMap,
  type SyncRunNowParams,
  type SyncSetConfigParams,
  type SyncStatusSnapshot,
  type SyncUsage,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { AccountClient } from "./account-client.ts";
import type { DataDir } from "./store.ts";
import {
  SYNC_SKILL_NAME_PATTERN,
  atomicWriteFileSync,
  detectAvatarExtensionAndMime,
  parseRoleMarkdown,
  readJsonSafe,
  sanitizeFlatPreferences,
  sanitizeUiSettingsRecord,
  serializeRoleMarkdown,
  sha256Hex,
  syncedPreferencesDocumentSchema,
  validatePlainTextSkillContent,
  type SyncAvatarExt,
  type SyncedPreferencesPayload,
} from "./sync-domain-helpers.ts";
import {
  OfficialCloudSyncStorage,
  extractSyncUsage,
  isPreconditionFailedError,
  type SyncObjectMeta,
  type SyncStorageBackend,
} from "./sync-storage.ts";
import { RpcError, type EventHub } from "./transport.ts";

const SYNC_STATE_FILENAME = "sync-state-v1.json";
const ROLES_OBJECT_KEY = "v1/roles.json";
const PREFERENCES_OBJECT_KEY = "v1/preferences.json";
const SKILLS_OBJECT_KEY = "v1/skills.json";
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** `RoleStore` writes this file right after the default roles it adds on a new computer. */
const ROLES_INITIALIZED_FILENAME = ".initialized.json";
const ROLES_INITIALIZE_WINDOW_MS = 5_000;
/** An unedited default role must lose to every edit or deletion on another computer. */
const DEFAULT_ROLE_UPDATED_AT = new Date(0).toISOString();

const syncedRoleEntrySchema = z.object({
  role: agentRoleSchema,
  avatarSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  avatarExt: z.enum(["png", "jpg", "jpeg", "webp"]).optional(),
});

const remoteRolesDocumentSchema = z.object({
  formatVersion: z.literal(1),
  roles: z.record(z.string(), syncedRoleEntrySchema).default({}),
  tombstones: z.record(z.string(), z.object({ deletedAt: z.iso.datetime() })).default({}),
});

const syncedSkillEntrySchema = z.object({
  name: z.string().regex(SYNC_SKILL_NAME_PATTERN),
  content: z.string().min(1),
  updatedAt: z.iso.datetime(),
});

const remoteSkillsDocumentSchema = z.object({
  formatVersion: z.literal(1),
  skills: z.record(z.string(), syncedSkillEntrySchema).default({}),
  tombstones: z.record(z.string(), z.object({ deletedAt: z.iso.datetime() })).default({}),
});

type SyncedRoleEntry = z.infer<typeof syncedRoleEntrySchema>;
type RemoteRolesDocument = z.infer<typeof remoteRolesDocumentSchema>;
type SyncedSkillEntry = z.infer<typeof syncedSkillEntrySchema>;
type RemoteSkillsDocument = z.infer<typeof remoteSkillsDocumentSchema>;

interface LocalSyncState {
  version: 1;
  userId?: string | undefined;
  roles: {
    etag?: string | undefined;
    syncedItems: Record<string, string>; // slug -> updatedAt
  };
  preferences: {
    etag?: string | undefined;
    lastHash?: string | undefined;
    lastUpdatedAt?: string | undefined;
  };
  skills: {
    etag?: string | undefined;
    syncedItems: Record<string, string>; // name -> updatedAt
  };
}

function emptyLocalSyncState(): LocalSyncState {
  return {
    version: 1,
    roles: { syncedItems: {} },
    preferences: {},
    skills: { syncedItems: {} },
  };
}

function compareIsoTime(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta - tb;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function pruneOldTombstones(
  tombstones: Record<string, { deletedAt: string }>,
  nowMs: number,
): Record<string, { deletedAt: string }> {
  const out: Record<string, { deletedAt: string }> = {};
  for (const [key, value] of Object.entries(tombstones)) {
    const deletedMs = Date.parse(value.deletedAt);
    if (!Number.isFinite(deletedMs) || nowMs - deletedMs <= TOMBSTONE_RETENTION_MS) {
      out[key] = value;
    }
  }
  return out;
}

function hashCanonicalJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function decodeJsonDocument<T>(bytes: Uint8Array, schema: z.ZodType<T>, fallback: T): T {
  try {
    const raw = JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

export interface CloudSyncEngineOptions {
  data: DataDir;
  codexhostHome: string;
  accountClient: AccountClient;
  backend?: SyncStorageBackend | undefined;
  events?: Pick<EventHub, "emit"> | undefined;
  onRolesChanged?: (() => void) | undefined;
  onPreferencesApplied?:
    ((updatedNamespaces: readonly string[], displayOrderChanged: boolean) => void) | undefined;
  skillsDir?: string | undefined;
  now?: (() => number) | undefined;
}

export class CloudSyncEngine {
  private readonly backend: SyncStorageBackend;
  private readonly skillsDir: string;
  private readonly now: () => number;
  private state: LocalSyncState;
  private syncing = false;
  private lastError: string | null = null;
  private usage: SyncUsage | undefined;
  private inflightRun: Promise<SyncStatusSnapshot> | undefined;
  private autoSyncTimer: NodeJS.Timeout | undefined;
  private suppressAutoSync = false;
  private closed = false;

  constructor(private readonly options: CloudSyncEngineOptions) {
    this.backend = options.backend ?? new OfficialCloudSyncStorage(options.accountClient);
    this.skillsDir = options.skillsDir ?? join(options.codexhostHome, "skills");
    this.now = options.now ?? (() => Date.now());
    this.state = this.loadState();
  }

  private loadState(): LocalSyncState {
    const target = this.options.data.path(SYNC_STATE_FILENAME);
    if (!existsSync(target)) return emptyLocalSyncState();
    const raw = readJsonSafe(target) as Partial<LocalSyncState> | undefined;
    if (!raw || raw.version !== 1) return emptyLocalSyncState();
    return {
      version: 1,
      ...(typeof raw.userId === "string" && raw.userId.length > 0 ? { userId: raw.userId } : {}),
      roles: {
        ...(typeof raw.roles?.etag === "string" ? { etag: raw.roles.etag } : {}),
        syncedItems:
          raw.roles?.syncedItems && typeof raw.roles.syncedItems === "object"
            ? { ...raw.roles.syncedItems }
            : {},
      },
      preferences: {
        ...(typeof raw.preferences?.etag === "string" ? { etag: raw.preferences.etag } : {}),
        ...(typeof raw.preferences?.lastHash === "string"
          ? { lastHash: raw.preferences.lastHash }
          : {}),
        ...(typeof raw.preferences?.lastUpdatedAt === "string"
          ? { lastUpdatedAt: raw.preferences.lastUpdatedAt }
          : {}),
      },
      skills: {
        ...(typeof raw.skills?.etag === "string" ? { etag: raw.skills.etag } : {}),
        syncedItems:
          raw.skills?.syncedItems && typeof raw.skills.syncedItems === "object"
            ? { ...raw.skills.syncedItems }
            : {},
      },
    };
  }

  private saveState(): void {
    atomicWriteFileSync(
      this.options.data.path(SYNC_STATE_FILENAME),
      `${JSON.stringify(this.state, null, 2)}\n`,
      0o600,
    );
  }

  status(): SyncStatusSnapshot {
    const config = this.options.accountClient.getSyncConfig();
    const lastSyncedAt = this.options.accountClient.getLastSyncedAt() ?? null;
    return {
      enabled: config.enabled,
      backend: config.backend,
      domains: { ...config.domains },
      syncing: this.syncing,
      lastSyncedAt,
      lastError: this.lastError,
      ...(this.usage ? { usage: this.usage } : {}),
    };
  }

  private emitSyncChanged(): void {
    this.options.events?.emit(SYNC_CHANGED_EVENT, this.status());
  }

  setConfig(patch: SyncSetConfigParams): SyncStatusSnapshot {
    this.options.accountClient.setSyncConfig(patch);
    const snapshot = this.status();
    this.emitSyncChanged();
    return snapshot;
  }

  resetLocalSyncState(): void {
    this.clearAutoSyncTimer();
    this.state = emptyLocalSyncState();
    this.usage = undefined;
    this.lastError = null;
    rmSync(this.options.data.path(SYNC_STATE_FILENAME), { force: true });
    this.emitSyncChanged();
  }

  private clearAutoSyncTimer(): void {
    if (this.autoSyncTimer !== undefined) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = undefined;
    }
  }

  scheduleAutoSync(delayMs = 5_000): void {
    if (this.closed || this.suppressAutoSync) return;
    if (
      this.options.accountClient.status().state !== "signed-in" ||
      !this.options.accountClient.getSyncConfig().enabled
    ) {
      this.clearAutoSyncTimer();
      return;
    }
    this.clearAutoSyncTimer();
    this.autoSyncTimer = setTimeout(
      () => {
        this.autoSyncTimer = undefined;
        if (
          this.closed ||
          this.suppressAutoSync ||
          this.syncing ||
          this.inflightRun !== undefined ||
          this.options.accountClient.status().state !== "signed-in" ||
          !this.options.accountClient.getSyncConfig().enabled
        ) {
          return;
        }
        void this.runNow().catch(() => undefined);
      },
      Math.max(0, delayMs),
    );
    this.autoSyncTimer.unref();
  }

  stop(): void {
    this.closed = true;
    this.clearAutoSyncTimer();
  }

  private mergeIncomingBrowserPreferences(browserPreferences: BrowserPreferencesMap): boolean {
    const wrapped: Record<string, { user: Record<string, unknown> }> = {};
    for (const [ns, userVal] of Object.entries(browserPreferences)) {
      if (userVal && typeof userVal === "object" && !Array.isArray(userVal)) {
        wrapped[ns] = { user: userVal };
      }
    }
    const sanitized = sanitizeUiSettingsRecord(wrapped);
    if (!sanitized || Object.keys(sanitized).length === 0) return false;

    const settingsPath = this.options.data.path("settings.json");
    const existingRaw = existsSync(settingsPath) ? readJsonSafe(settingsPath) : undefined;
    const settingsObj =
      existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)
        ? {
            ...(existingRaw as Record<
              string,
              { user?: Record<string, unknown>; revision?: number }
            >),
          }
        : {};

    let changed = false;
    const updatedNamespaces: string[] = [];
    for (const [ns, incomingUser] of Object.entries(sanitized)) {
      if (!incomingUser) continue;
      const prev = settingsObj[ns];
      const mergedUser = { ...(prev?.user ?? {}), ...incomingUser };
      if (JSON.stringify(prev?.user ?? {}) === JSON.stringify(mergedUser)) continue;
      settingsObj[ns] = {
        user: mergedUser,
        revision: (prev?.revision ?? 0) + 1,
      };
      updatedNamespaces.push(ns);
      changed = true;
    }

    if (changed) {
      atomicWriteFileSync(settingsPath, `${JSON.stringify(settingsObj, null, 2)}\n`, 0o600);
      this.options.onPreferencesApplied?.(updatedNamespaces, false);
    }
    return changed;
  }

  async runNow(signal?: AbortSignal, runOptions?: SyncRunNowParams): Promise<SyncStatusSnapshot> {
    if (this.inflightRun) return this.inflightRun;

    const accountStatus = this.options.accountClient.status();
    if (accountStatus.state !== "signed-in") {
      throw new RpcError("account/signed-out", "Sign in to an account before running sync.", {});
    }

    const execute = async (): Promise<SyncStatusSnapshot> => {
      this.syncing = true;
      this.lastError = null;
      this.emitSyncChanged();
      try {
        const activeUserId = accountStatus.user?.id;
        if (this.state.userId && activeUserId && this.state.userId !== activeUserId) {
          this.state = emptyLocalSyncState();
        }
        if (activeUserId) {
          this.state.userId = activeUserId;
        }

        const listResult = await this.backend.list(signal);
        this.usage = extractSyncUsage(listResult);
        const remoteObjects = new Map<string, SyncObjectMeta>(
          listResult.objects.map((obj) => [obj.key, obj]),
        );

        const config = this.options.accountClient.getSyncConfig();
        if (config.domains.roles) {
          await this.syncRolesDomain(remoteObjects, signal);
        }
        let appliedBrowserPreferences: BrowserPreferencesMap | undefined;
        if (config.domains.preferences) {
          const browserPrefsChanged = runOptions?.browserPreferences
            ? this.mergeIncomingBrowserPreferences(runOptions.browserPreferences)
            : false;
          await this.syncPreferencesDomain(remoteObjects, signal, browserPrefsChanged);
          const settingsPath = this.options.data.path("settings.json");
          const finalUiSettings = existsSync(settingsPath)
            ? sanitizeUiSettingsRecord(readJsonSafe(settingsPath))
            : undefined;
          if (finalUiSettings && Object.keys(finalUiSettings).length > 0) {
            appliedBrowserPreferences = finalUiSettings as BrowserPreferencesMap;
          }
        }
        if (config.domains.skills) {
          await this.syncSkillsDomain(remoteObjects, signal);
        }

        const updatedList = await this.backend.list(signal);
        this.usage = extractSyncUsage(updatedList);
        this.options.accountClient.setLastSyncedAt(new Date(this.now()).toISOString());
        this.saveState();
        this.syncing = false;
        const snapshot = this.status();
        return appliedBrowserPreferences ? { ...snapshot, appliedBrowserPreferences } : snapshot;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.lastError = message;
        if (error instanceof RpcError) throw error;
        throw new RpcError("sync/failed", message, {});
      } finally {
        this.syncing = false;
        this.emitSyncChanged();
        if (this.inflightRun === run) {
          this.inflightRun = undefined;
        }
      }
    };

    const run = execute();

    this.inflightRun = run;
    return run;
  }

  private async putDocumentWithRetry<TDoc>(params: {
    key: string;
    remoteExistsInitially: boolean;
    initialDoc: TDoc;
    initialEtag: string | undefined;
    buildMerged: (remoteDoc: TDoc) => Promise<{
      nextRemoteDoc: TDoc;
      dirty: boolean;
      applyLocal: (finalEtag: string | undefined) => Promise<void>;
    }>;
    refetchRemote: () => Promise<{ doc: TDoc; etag: string | undefined }>;
    signal?: AbortSignal | undefined;
  }): Promise<void> {
    let remoteDoc = params.initialDoc;
    let remoteEtag = params.initialEtag;
    let remoteExists = params.remoteExistsInitially;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const merged = await params.buildMerged(remoteDoc);
      let finalEtag = remoteEtag;
      if (merged.dirty) {
        const encoded = Buffer.from(JSON.stringify(merged.nextRemoteDoc), "utf8");
        try {
          const putMeta = await this.backend.put(
            params.key,
            encoded,
            "application/json",
            remoteExists ? remoteEtag : undefined,
            params.signal,
          );
          finalEtag = putMeta.etag;
        } catch (error) {
          if (attempt === 0 && isPreconditionFailedError(error)) {
            const refreshed = await params.refetchRemote();
            remoteDoc = refreshed.doc;
            remoteEtag = refreshed.etag;
            remoteExists = refreshed.etag !== undefined;
            continue;
          }
          throw error;
        }
      }
      await merged.applyLocal(finalEtag);
      return;
    }
  }

  private readLocalRoles(): {
    roles: Map<
      string,
      {
        role: AgentRole;
        avatarBytes?: Uint8Array;
        avatarExt?: SyncAvatarExt;
        avatarSha256?: string;
      }
    >;
    unparseableSlugs: Set<string>;
  } {
    const rolesDir = join(this.options.codexhostHome, "roles");
    const avatarsDir = join(this.options.codexhostHome, "role-avatars");
    const roles = new Map<
      string,
      {
        role: AgentRole;
        avatarBytes?: Uint8Array;
        avatarExt?: SyncAvatarExt;
        avatarSha256?: string;
      }
    >();
    const unparseableSlugs = new Set<string>();
    if (!existsSync(rolesDir)) return { roles, unparseableSlugs };
    const initializedAtMs =
      statSync(join(rolesDir, ROLES_INITIALIZED_FILENAME), { throwIfNoEntry: false })?.mtimeMs ??
      Number.NaN;

    for (const entry of readdirSync(rolesDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
      const slug = entry.name.slice(0, -3);
      if (!ROLE_SLUG_PATTERN.test(slug)) continue;
      const filePath = join(rolesDir, entry.name);
      try {
        const info = statSync(filePath);
        if (!info.isFile()) continue;
        const text = readFileSync(filePath, "utf8");
        const role = parseRoleMarkdown(text, slug, info.mtime.toISOString());
        if (!role) {
          unparseableSlugs.add(slug);
          continue;
        }
        const syncedAt = this.state.roles.syncedItems[slug];
        if (
          (syncedAt === undefined || syncedAt === DEFAULT_ROLE_UPDATED_AT) &&
          info.mtimeMs <= initializedAtMs &&
          Math.abs(initializedAtMs - Date.parse(role.updatedAt)) < ROLES_INITIALIZE_WINDOW_MS
        ) {
          role.updatedAt = DEFAULT_ROLE_UPDATED_AT;
        }

        let avatarBytes: Uint8Array | undefined;
        let avatarExt: SyncAvatarExt | undefined;
        let avatarSha256: string | undefined;
        if (role.avatar.startsWith("custom:")) {
          const filename = role.avatar.slice("custom:".length);
          if (ROLE_AVATAR_FILENAME_PATTERN.test(filename)) {
            const avatarPath = join(avatarsDir, filename);
            if (existsSync(avatarPath)) {
              const bytes = readFileSync(avatarPath);
              const detected = detectAvatarExtensionAndMime(bytes, filename);
              if (detected) {
                avatarBytes = bytes;
                avatarExt = detected.ext;
                avatarSha256 = sha256Hex(bytes);
              }
            }
          }
        }

        roles.set(slug, {
          role,
          ...(avatarBytes ? { avatarBytes } : {}),
          ...(avatarExt ? { avatarExt } : {}),
          ...(avatarSha256 ? { avatarSha256 } : {}),
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          unparseableSlugs.add(slug);
        }
      }
    }
    return { roles, unparseableSlugs };
  }

  private async fetchRemoteRoles(signal?: AbortSignal): Promise<{
    exists: boolean;
    doc: RemoteRolesDocument;
    etag: string | undefined;
  }> {
    const empty: RemoteRolesDocument = { formatVersion: 1, roles: {}, tombstones: {} };
    const got = await this.backend.get(ROLES_OBJECT_KEY, undefined, signal);
    if (got.status === "not_found") {
      return { exists: false, doc: empty, etag: undefined };
    }
    if (got.status === "ok") {
      return {
        exists: true,
        doc: decodeJsonDocument(got.body, remoteRolesDocumentSchema, empty),
        etag: got.etag,
      };
    }
    return { exists: false, doc: empty, etag: undefined };
  }

  private async syncRolesDomain(
    remoteObjects: Map<string, SyncObjectMeta>,
    signal?: AbortSignal,
  ): Promise<void> {
    const remoteMeta = remoteObjects.get(ROLES_OBJECT_KEY);
    const { roles: localRoles, unparseableSlugs } = this.readLocalRoles();
    const localHasDeletes = Object.keys(this.state.roles.syncedItems).some(
      (slug) => !localRoles.has(slug) && !unparseableSlugs.has(slug),
    );
    const localHasEdits = [...localRoles.entries()].some(
      ([slug, item]) => this.state.roles.syncedItems[slug] !== item.role.updatedAt,
    );
    const remoteChanged = remoteMeta !== undefined && remoteMeta.etag !== this.state.roles.etag;

    if (
      !remoteChanged &&
      !localHasDeletes &&
      !localHasEdits &&
      (remoteMeta !== undefined || localRoles.size === 0)
    ) {
      return;
    }

    const initial = remoteMeta
      ? await this.fetchRemoteRoles(signal)
      : {
          exists: false,
          doc: { formatVersion: 1 as const, roles: {}, tombstones: {} },
          etag: undefined,
        };

    await this.putDocumentWithRetry<RemoteRolesDocument>({
      key: ROLES_OBJECT_KEY,
      remoteExistsInitially: initial.exists,
      initialDoc: initial.doc,
      initialEtag: initial.etag,
      signal,
      refetchRemote: async () => {
        const next = await this.fetchRemoteRoles(signal);
        return { doc: next.doc, etag: next.etag };
      },
      buildMerged: async (remoteDoc) => {
        const nextRoles: Record<string, SyncedRoleEntry> = { ...remoteDoc.roles };
        const nextTombstones: Record<string, { deletedAt: string }> = {
          ...remoteDoc.tombstones,
        };
        const toWriteLocal: SyncedRoleEntry[] = [];
        const toDeleteLocal: string[] = [];
        let remoteDirty = false;

        const allSlugs = new Set([
          ...localRoles.keys(),
          ...Object.keys(remoteDoc.roles),
          ...Object.keys(remoteDoc.tombstones),
          ...Object.keys(this.state.roles.syncedItems),
        ]);

        for (const slug of allSlugs) {
          if (unparseableSlugs.has(slug)) {
            continue;
          }
          const local = localRoles.get(slug);
          const remote = remoteDoc.roles[slug];
          const remoteTomb = remoteDoc.tombstones[slug];
          const prevSyncedAt = this.state.roles.syncedItems[slug];

          if (local && !remote) {
            if (remoteTomb && compareIsoTime(local.role.updatedAt, remoteTomb.deletedAt) <= 0) {
              toDeleteLocal.push(slug);
              continue;
            }
            if (remoteTomb) {
              delete nextTombstones[slug];
            }
            if (local.avatarBytes && local.avatarExt && local.avatarSha256) {
              const avatarKey = `v1/avatars/${local.avatarSha256}.${local.avatarExt}`;
              if (!remoteObjects.has(avatarKey)) {
                const detected = detectAvatarExtensionAndMime(
                  local.avatarBytes,
                  `a.${local.avatarExt}`,
                );
                if (detected) {
                  const uploaded = await this.backend.put(
                    avatarKey,
                    local.avatarBytes,
                    detected.contentType,
                    undefined,
                    signal,
                  );
                  remoteObjects.set(avatarKey, uploaded);
                }
              }
            }
            nextRoles[slug] = {
              role: local.role,
              ...(local.avatarSha256 && local.avatarExt
                ? { avatarSha256: local.avatarSha256, avatarExt: local.avatarExt }
                : {}),
            };
            remoteDirty = true;
            continue;
          }

          if (!local && remote) {
            const deletedLocally = prevSyncedAt !== undefined;
            if (deletedLocally && compareIsoTime(remote.role.updatedAt, prevSyncedAt) <= 0) {
              delete nextRoles[slug];
              const prevMs = Date.parse(prevSyncedAt);
              const tombMs = Number.isFinite(prevMs)
                ? Math.max(this.now(), prevMs + 1)
                : this.now();
              nextTombstones[slug] = { deletedAt: new Date(tombMs).toISOString() };
              remoteDirty = true;
              continue;
            }
            toWriteLocal.push(remote);
            continue;
          }

          if (local && remote) {
            const cmp = compareIsoTime(local.role.updatedAt, remote.role.updatedAt);
            if (cmp > 0) {
              if (local.avatarBytes && local.avatarExt && local.avatarSha256) {
                const avatarKey = `v1/avatars/${local.avatarSha256}.${local.avatarExt}`;
                if (!remoteObjects.has(avatarKey)) {
                  const detected = detectAvatarExtensionAndMime(
                    local.avatarBytes,
                    `a.${local.avatarExt}`,
                  );
                  if (detected) {
                    const uploaded = await this.backend.put(
                      avatarKey,
                      local.avatarBytes,
                      detected.contentType,
                      undefined,
                      signal,
                    );
                    remoteObjects.set(avatarKey, uploaded);
                  }
                }
              }
              nextRoles[slug] = {
                role: local.role,
                ...(local.avatarSha256 && local.avatarExt
                  ? { avatarSha256: local.avatarSha256, avatarExt: local.avatarExt }
                  : {}),
              };
              remoteDirty = true;
            } else if (cmp < 0) {
              toWriteLocal.push(remote);
            }
          }
        }

        const prunedTombstones = pruneOldTombstones(nextTombstones, this.now());
        const nextRemoteDoc: RemoteRolesDocument = {
          formatVersion: 1,
          roles: nextRoles,
          tombstones: prunedTombstones,
        };

        return {
          nextRemoteDoc,
          dirty: remoteDirty,
          applyLocal: async (finalEtag) => {
            const rolesDir = join(this.options.codexhostHome, "roles");
            const avatarsDir = join(this.options.codexhostHome, "role-avatars");
            let changedLocal = false;

            for (const slug of toDeleteLocal) {
              const target = join(rolesDir, `${slug}.md`);
              if (existsSync(target)) {
                rmSync(target, { force: true });
                changedLocal = true;
              }
            }

            for (const entry of toWriteLocal) {
              if (
                entry.role.avatar.startsWith("custom:") &&
                entry.avatarSha256 &&
                entry.avatarExt
              ) {
                const filename = entry.role.avatar.slice("custom:".length);
                if (ROLE_AVATAR_FILENAME_PATTERN.test(filename)) {
                  const localAvatarPath = join(avatarsDir, filename);
                  const needsDownload =
                    !existsSync(localAvatarPath) ||
                    sha256Hex(readFileSync(localAvatarPath)) !== entry.avatarSha256;
                  if (needsDownload) {
                    const avatarKey = `v1/avatars/${entry.avatarSha256}.${entry.avatarExt}`;
                    const got = await this.backend.get(avatarKey, undefined, signal);
                    if (got.status === "ok") {
                      const detected = detectAvatarExtensionAndMime(got.body, filename);
                      if (detected && sha256Hex(got.body) === entry.avatarSha256) {
                        mkdirSync(avatarsDir, { recursive: true });
                        atomicWriteFileSync(localAvatarPath, got.body, 0o644);
                      }
                    }
                  }
                }
              }
              mkdirSync(rolesDir, { recursive: true });
              atomicWriteFileSync(
                join(rolesDir, `${entry.role.slug}.md`),
                serializeRoleMarkdown(entry.role),
                0o600,
              );
              changedLocal = true;
            }

            const syncedItems: Record<string, string> = {};
            for (const [slug, entry] of Object.entries(nextRoles)) {
              syncedItems[slug] = entry.role.updatedAt;
            }
            for (const slug of unparseableSlugs) {
              const prev = this.state.roles.syncedItems[slug];
              if (prev !== undefined && syncedItems[slug] === undefined) {
                syncedItems[slug] = prev;
              }
            }
            this.state.roles = {
              ...(finalEtag !== undefined ? { etag: finalEtag } : {}),
              syncedItems,
            };
            this.saveState();
            if (changedLocal) {
              this.suppressAutoSync = true;
              try {
                this.options.onRolesChanged?.();
              } finally {
                this.suppressAutoSync = false;
              }
            }
          },
        };
      },
    });
  }

  private readLocalPreferencesContent(): {
    preferences?: SyncedPreferencesPayload["preferences"];
    uiSettings?: SyncedPreferencesPayload["uiSettings"];
    harnessDisplayEntries?: SyncedPreferencesPayload["harnessDisplayEntries"];
  } {
    const prefsPath = this.options.data.path("preferences.json");
    const settingsPath = this.options.data.path("settings.json");
    const displayPath = join(this.options.codexhostHome, "harness-display-settings-v1.json");

    const preferences = existsSync(prefsPath)
      ? sanitizeFlatPreferences(readJsonSafe(prefsPath))
      : undefined;
    const uiSettings = existsSync(settingsPath)
      ? sanitizeUiSettingsRecord(readJsonSafe(settingsPath))
      : undefined;
    let harnessDisplayEntries = undefined;
    if (existsSync(displayPath)) {
      const parsed = harnessDisplayEntriesSchema.safeParse(readJsonSafe(displayPath));
      if (parsed.success && parsed.data.length > 0) {
        harnessDisplayEntries = parsed.data;
      }
    }

    return {
      ...(preferences ? { preferences } : {}),
      ...(uiSettings ? { uiSettings } : {}),
      ...(harnessDisplayEntries ? { harnessDisplayEntries } : {}),
    };
  }

  private readLocalPreferences(): {
    doc: SyncedPreferencesPayload;
    hash: string;
    hasData: boolean;
  } {
    const prefsPath = this.options.data.path("preferences.json");
    const settingsPath = this.options.data.path("settings.json");
    const displayPath = join(this.options.codexhostHome, "harness-display-settings-v1.json");

    const contentForHash = this.readLocalPreferencesContent();

    let latestMtimeMs = 0;
    for (const file of [prefsPath, settingsPath, displayPath]) {
      if (existsSync(file)) {
        try {
          const mtime = statSync(file).mtimeMs;
          if (mtime > latestMtimeMs) latestMtimeMs = mtime;
        } catch {
          // ignore
        }
      }
    }

    const hasData = Object.keys(contentForHash).length > 0;
    const hash = hashCanonicalJson(contentForHash);
    const updatedAt =
      hash === this.state.preferences.lastHash && this.state.preferences.lastUpdatedAt
        ? this.state.preferences.lastUpdatedAt
        : latestMtimeMs > 0
          ? new Date(latestMtimeMs).toISOString()
          : new Date(0).toISOString();

    return {
      doc: {
        formatVersion: 1,
        updatedAt,
        ...contentForHash,
      },
      hash,
      hasData,
    };
  }

  private async fetchRemotePreferences(signal?: AbortSignal): Promise<{
    exists: boolean;
    doc: SyncedPreferencesPayload | undefined;
    etag: string | undefined;
  }> {
    const got = await this.backend.get(PREFERENCES_OBJECT_KEY, undefined, signal);
    if (got.status === "not_found") {
      return { exists: false, doc: undefined, etag: undefined };
    }
    if (got.status === "ok") {
      const parsed = decodeJsonDocument(got.body, syncedPreferencesDocumentSchema, null);
      return { exists: true, doc: parsed ?? undefined, etag: got.etag };
    }
    return { exists: false, doc: undefined, etag: undefined };
  }

  private applyRemotePreferencesLocally(remoteDoc: SyncedPreferencesPayload): string {
    const prefsPath = this.options.data.path("preferences.json");
    const settingsPath = this.options.data.path("settings.json");
    const displayPath = join(this.options.codexhostHome, "harness-display-settings-v1.json");
    const updatedNamespaces: string[] = [];
    let displayOrderChanged = false;

    if (remoteDoc.preferences) {
      const existingRaw = existsSync(prefsPath) ? readJsonSafe(prefsPath) : undefined;
      const base =
        existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)
          ? (existingRaw as Record<string, unknown>)
          : {};
      const merged = { ...base, ...remoteDoc.preferences };
      atomicWriteFileSync(prefsPath, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
    }

    if (remoteDoc.uiSettings) {
      const existingRaw = existsSync(settingsPath) ? readJsonSafe(settingsPath) : undefined;
      const settingsObj =
        existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)
          ? {
              ...(existingRaw as Record<
                string,
                { user?: Record<string, unknown>; revision?: number }
              >),
            }
          : {};
      for (const [ns, userVal] of Object.entries(remoteDoc.uiSettings)) {
        if (!userVal) continue;
        const prev = settingsObj[ns];
        settingsObj[ns] = {
          user: { ...(prev?.user ?? {}), ...userVal },
          revision: (prev?.revision ?? 0) + 1,
        };
        updatedNamespaces.push(ns);
      }
      atomicWriteFileSync(settingsPath, `${JSON.stringify(settingsObj, null, 2)}\n`, 0o600);
    }

    if (remoteDoc.harnessDisplayEntries) {
      mkdirSync(this.options.codexhostHome, { recursive: true });
      atomicWriteFileSync(
        displayPath,
        `${JSON.stringify(remoteDoc.harnessDisplayEntries, null, 2)}\n`,
        0o600,
      );
      displayOrderChanged = true;
    }

    if (updatedNamespaces.length > 0 || displayOrderChanged) {
      this.options.onPreferencesApplied?.(updatedNamespaces, displayOrderChanged);
    }

    const mergedContentForHash = this.readLocalPreferencesContent();
    return hashCanonicalJson(mergedContentForHash);
  }

  private async syncPreferencesDomain(
    remoteObjects: Map<string, SyncObjectMeta>,
    signal?: AbortSignal,
    hasExplicitLocalBrowserChange = false,
  ): Promise<void> {
    const remoteMeta = remoteObjects.get(PREFERENCES_OBJECT_KEY);
    const local = this.readLocalPreferences();
    const localChanged = local.hash !== this.state.preferences.lastHash && local.hasData;
    const remoteChanged =
      remoteMeta !== undefined && remoteMeta.etag !== this.state.preferences.etag;
    const hasSyncedBefore =
      this.state.preferences.etag !== undefined ||
      this.state.preferences.lastHash !== undefined ||
      this.state.preferences.lastUpdatedAt !== undefined;

    if (!localChanged && !remoteChanged) return;

    const initial = remoteMeta
      ? await this.fetchRemotePreferences(signal)
      : { exists: false, doc: undefined, etag: undefined };

    await this.putDocumentWithRetry<SyncedPreferencesPayload | undefined>({
      key: PREFERENCES_OBJECT_KEY,
      remoteExistsInitially: initial.exists,
      initialDoc: initial.doc,
      initialEtag: initial.etag,
      signal,
      refetchRemote: async () => {
        const next = await this.fetchRemotePreferences(signal);
        return { doc: next.doc, etag: next.etag };
      },
      buildMerged: async (remoteDoc) => {
        const hasRemoteData =
          remoteDoc !== undefined &&
          (remoteDoc.preferences !== undefined ||
            remoteDoc.uiSettings !== undefined ||
            remoteDoc.harnessDisplayEntries !== undefined);
        let winner: "local" | "remote" = "local";
        if (!remoteDoc) {
          winner = local.hasData ? "local" : "remote";
        } else if (!hasSyncedBefore && hasRemoteData && !hasExplicitLocalBrowserChange) {
          winner = "remote";
        } else if (!localChanged) {
          winner = "remote";
        } else if (!remoteChanged) {
          winner = "local";
        } else {
          winner =
            compareIsoTime(local.doc.updatedAt, remoteDoc.updatedAt) > 0 ? "local" : "remote";
        }

        const nextRemoteDoc = winner === "local" ? local.doc : (remoteDoc ?? local.doc);
        const dirty = winner === "local" && local.hasData;

        return {
          nextRemoteDoc,
          dirty,
          applyLocal: async (finalEtag) => {
            if (winner === "remote" && remoteDoc) {
              const appliedHash = this.applyRemotePreferencesLocally(remoteDoc);
              this.state.preferences = {
                ...(finalEtag !== undefined ? { etag: finalEtag } : {}),
                lastHash: appliedHash,
                lastUpdatedAt: remoteDoc.updatedAt,
              };
            } else if (local.hasData) {
              this.state.preferences = {
                ...(finalEtag !== undefined ? { etag: finalEtag } : {}),
                lastHash: local.hash,
                lastUpdatedAt: local.doc.updatedAt,
              };
            }
            this.saveState();
          },
        };
      },
    });
  }

  private readLocalSkills(): Map<string, SyncedSkillEntry> {
    const result = new Map<string, SyncedSkillEntry>();
    if (!existsSync(this.skillsDir)) return result;

    for (const entry of readdirSync(this.skillsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory() || entry.name === "codexhost-delegation") continue;
      if (!SYNC_SKILL_NAME_PATTERN.test(entry.name)) continue;
      const skillFile = join(this.skillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        const info = statSync(skillFile);
        if (!info.isFile()) continue;
        const rawBytes = readFileSync(skillFile);
        const content = validatePlainTextSkillContent(rawBytes);
        if (!content) continue;
        result.set(entry.name, {
          name: entry.name,
          content,
          updatedAt: info.mtime.toISOString(),
        });
      } catch {
        // Skip unreadable skill file.
      }
    }
    return result;
  }

  private async fetchRemoteSkills(signal?: AbortSignal): Promise<{
    exists: boolean;
    doc: RemoteSkillsDocument;
    etag: string | undefined;
  }> {
    const empty: RemoteSkillsDocument = { formatVersion: 1, skills: {}, tombstones: {} };
    const got = await this.backend.get(SKILLS_OBJECT_KEY, undefined, signal);
    if (got.status === "not_found") {
      return { exists: false, doc: empty, etag: undefined };
    }
    if (got.status === "ok") {
      return {
        exists: true,
        doc: decodeJsonDocument(got.body, remoteSkillsDocumentSchema, empty),
        etag: got.etag,
      };
    }
    return { exists: false, doc: empty, etag: undefined };
  }

  private async syncSkillsDomain(
    remoteObjects: Map<string, SyncObjectMeta>,
    signal?: AbortSignal,
  ): Promise<void> {
    const remoteMeta = remoteObjects.get(SKILLS_OBJECT_KEY);
    const localSkills = this.readLocalSkills();
    const localHasDeletes = Object.keys(this.state.skills.syncedItems).some(
      (name) => !localSkills.has(name),
    );
    const localHasEdits = [...localSkills.entries()].some(
      ([name, item]) => this.state.skills.syncedItems[name] !== item.updatedAt,
    );
    const remoteChanged = remoteMeta !== undefined && remoteMeta.etag !== this.state.skills.etag;

    if (
      !remoteChanged &&
      !localHasDeletes &&
      !localHasEdits &&
      (remoteMeta !== undefined || localSkills.size === 0)
    ) {
      return;
    }

    const initial = remoteMeta
      ? await this.fetchRemoteSkills(signal)
      : {
          exists: false,
          doc: { formatVersion: 1 as const, skills: {}, tombstones: {} },
          etag: undefined,
        };

    await this.putDocumentWithRetry<RemoteSkillsDocument>({
      key: SKILLS_OBJECT_KEY,
      remoteExistsInitially: initial.exists,
      initialDoc: initial.doc,
      initialEtag: initial.etag,
      signal,
      refetchRemote: async () => {
        const next = await this.fetchRemoteSkills(signal);
        return { doc: next.doc, etag: next.etag };
      },
      buildMerged: async (remoteDoc) => {
        const nextSkills: Record<string, SyncedSkillEntry> = { ...remoteDoc.skills };
        const nextTombstones: Record<string, { deletedAt: string }> = {
          ...remoteDoc.tombstones,
        };
        const toWriteLocal: SyncedSkillEntry[] = [];
        const toDeleteLocal: string[] = [];
        let remoteDirty = false;

        const allNames = new Set([
          ...localSkills.keys(),
          ...Object.keys(remoteDoc.skills),
          ...Object.keys(remoteDoc.tombstones),
          ...Object.keys(this.state.skills.syncedItems),
        ]);

        for (const name of allNames) {
          if (name === "codexhost-delegation" || !SYNC_SKILL_NAME_PATTERN.test(name)) continue;
          const local = localSkills.get(name);
          const remote = remoteDoc.skills[name];
          const remoteTomb = remoteDoc.tombstones[name];
          const prevSyncedAt = this.state.skills.syncedItems[name];

          if (local && !remote) {
            if (remoteTomb && compareIsoTime(local.updatedAt, remoteTomb.deletedAt) <= 0) {
              toDeleteLocal.push(name);
              continue;
            }
            if (remoteTomb) delete nextTombstones[name];
            nextSkills[name] = local;
            remoteDirty = true;
            continue;
          }

          if (!local && remote) {
            const validText = validatePlainTextSkillContent(Buffer.from(remote.content, "utf8"));
            if (!validText) continue;
            if (prevSyncedAt !== undefined && compareIsoTime(remote.updatedAt, prevSyncedAt) <= 0) {
              delete nextSkills[name];
              const prevMs = Date.parse(prevSyncedAt);
              const tombMs = Number.isFinite(prevMs)
                ? Math.max(this.now(), prevMs + 1)
                : this.now();
              nextTombstones[name] = { deletedAt: new Date(tombMs).toISOString() };
              remoteDirty = true;
              continue;
            }
            toWriteLocal.push(remote);
            continue;
          }

          if (local && remote) {
            const cmp = compareIsoTime(local.updatedAt, remote.updatedAt);
            if (cmp > 0) {
              nextSkills[name] = local;
              remoteDirty = true;
            } else if (cmp < 0) {
              const validText = validatePlainTextSkillContent(Buffer.from(remote.content, "utf8"));
              if (validText) toWriteLocal.push(remote);
            }
          }
        }

        const nextRemoteDoc: RemoteSkillsDocument = {
          formatVersion: 1,
          skills: nextSkills,
          tombstones: pruneOldTombstones(nextTombstones, this.now()),
        };

        return {
          nextRemoteDoc,
          dirty: remoteDirty,
          applyLocal: async (finalEtag) => {
            for (const name of toDeleteLocal) {
              rmSync(join(this.skillsDir, name, "SKILL.md"), { force: true });
            }
            for (const item of toWriteLocal) {
              const skillPath = join(this.skillsDir, item.name, "SKILL.md");
              atomicWriteFileSync(skillPath, item.content, 0o600);
            }
            const syncedItems: Record<string, string> = {};
            for (const [name, item] of Object.entries(nextSkills)) {
              syncedItems[name] = item.updatedAt;
            }
            this.state.skills = {
              ...(finalEtag !== undefined ? { etag: finalEtag } : {}),
              syncedItems,
            };
            this.saveState();
          },
        };
      },
    });
  }
}

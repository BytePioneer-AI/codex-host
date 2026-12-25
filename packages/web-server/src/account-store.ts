import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_SYNC_CONFIG,
  accountUserProfileSchema,
  syncConfigSchema,
  type AccountUserProfile,
  type SyncConfig,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { DataDir } from "./store.ts";

export const ACCOUNT_SESSION_FILENAME = "account-session-v1.json";
const SECRET_FILE_MODE = 0o600;

const persistedAccountSessionSchema = z.object({
  version: z.literal(1),
  serviceUrl: z.string().min(1).optional(),
  refreshToken: z.string().min(1).optional(),
  user: accountUserProfileSchema.optional(),
  syncConfig: syncConfigSchema.optional(),
  lastSyncedAt: z.iso.datetime().nullable().optional(),
});

export interface PersistedAccountSession {
  version: 1;
  serviceUrl?: string | undefined;
  refreshToken?: string | undefined;
  user?: AccountUserProfile | undefined;
  syncConfig: SyncConfig;
  lastSyncedAt?: string | null | undefined;
}

export function cloneDefaultSyncConfig(): SyncConfig {
  return {
    enabled: DEFAULT_SYNC_CONFIG.enabled,
    backend: DEFAULT_SYNC_CONFIG.backend,
    domains: { ...DEFAULT_SYNC_CONFIG.domains },
  };
}

function emptySession(): PersistedAccountSession {
  return {
    version: 1,
    syncConfig: cloneDefaultSyncConfig(),
  };
}

export class AccountSessionStore {
  constructor(private readonly data: DataDir) {}

  get filePath(): string {
    return this.data.path(ACCOUNT_SESSION_FILENAME);
  }

  load(): PersistedAccountSession {
    const target = this.filePath;
    if (!existsSync(target)) {
      return emptySession();
    }
    try {
      if (process.platform !== "win32") {
        const mode = statSync(target).mode & 0o777;
        if ((mode & 0o077) !== 0) {
          chmodSync(target, SECRET_FILE_MODE);
        }
      }
      const raw = JSON.parse(readFileSync(target, "utf8")) as unknown;
      const parsed = persistedAccountSessionSchema.safeParse(raw);
      if (!parsed.success) {
        console.warn("[account-store] invalid session schema; falling back to signed-out");
        return emptySession();
      }
      const d = parsed.data;
      return {
        version: 1,
        ...(d.serviceUrl !== undefined ? { serviceUrl: d.serviceUrl } : {}),
        ...(d.refreshToken !== undefined ? { refreshToken: d.refreshToken } : {}),
        ...(d.user !== undefined ? { user: d.user } : {}),
        syncConfig: d.syncConfig
          ? {
              enabled: d.syncConfig.enabled,
              backend: d.syncConfig.backend,
              domains: { ...d.syncConfig.domains },
            }
          : cloneDefaultSyncConfig(),
        ...(d.lastSyncedAt !== undefined ? { lastSyncedAt: d.lastSyncedAt } : {}),
      };
    } catch (error) {
      console.warn(
        "[account-store] unreadable session file; falling back to signed-out:",
        error instanceof Error ? error.message : String(error),
      );
      return emptySession();
    }
  }

  save(session: PersistedAccountSession): void {
    const target = this.filePath;
    mkdirSync(dirname(target), { recursive: true });
    const temp = `${target}.${String(process.pid)}.${randomUUID()}.tmp`;
    const payload: Record<string, unknown> = {
      version: 1,
      syncConfig: session.syncConfig,
    };
    if (session.serviceUrl !== undefined) payload.serviceUrl = session.serviceUrl;
    if (session.refreshToken !== undefined) payload.refreshToken = session.refreshToken;
    if (session.user !== undefined) payload.user = session.user;
    if (session.lastSyncedAt !== undefined) payload.lastSyncedAt = session.lastSyncedAt;

    try {
      writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, {
        mode: SECRET_FILE_MODE,
        flag: "wx",
      });
      renameSync(temp, target);
      if (process.platform !== "win32") {
        chmodSync(target, SECRET_FILE_MODE);
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  update(
    mutator: (current: PersistedAccountSession) => PersistedAccountSession,
  ): PersistedAccountSession {
    const next = mutator(this.load());
    this.save(next);
    return next;
  }

  clearAuth(): PersistedAccountSession {
    return this.update((current) => ({
      version: 1,
      ...(current.serviceUrl !== undefined ? { serviceUrl: current.serviceUrl } : {}),
      syncConfig: current.syncConfig,
      ...(current.lastSyncedAt !== undefined ? { lastSyncedAt: current.lastSyncedAt } : {}),
    }));
  }

  resetAll(): PersistedAccountSession {
    rmSync(this.filePath, { force: true });
    return emptySession();
  }
}

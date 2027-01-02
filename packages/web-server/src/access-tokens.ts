/**
 * Web access credentials stored in the Web data directory.
 *
 * `auth.json` holds the local token, which only the local-access check accepts. `access-token.json`
 * holds the token other devices sign in with, created when it is first viewed. Several Web processes
 * may share one data directory, so the file is the source of truth: every check re-reads it when it
 * changed, and a timer notices replacement for connections that make no further requests.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SessionRuntimeError as RpcError } from "@codexhost/session-runtime";
import {
  webAccessRouteKindSchema,
  type WebAccessRouteKind,
  type WebProjectLink,
} from "@codexhost/shared-contracts";

import type { DataDir } from "./store.ts";

const LOCAL_FILE = "auth.json";
const TOKEN_FILE = "access-token.json";
// Bind project links to a generation without ever rewriting the machine credential.
const PROJECT_FILE = "project-links.json";
const projectUsageFile = (id: string) => `project-link-usage/${hashOf(id)}.json`;
const PROJECT_PREFIX = "project:";
export function sharedWorkspace(credential?: string): string | undefined {
  return credential?.startsWith(PROJECT_PREFIX)
    ? credential.slice(PROJECT_PREFIX.length)
    : undefined;
}
/** Kept apart from the token so a stale usage write can never restore a replaced token. */
const USAGE_FILE = "access-token-usage.json";
const SECRET_MODE = 0o600;
const USAGE_WRITE_INTERVAL_MS = 60_000;
const REPLACEMENT_CHECK_INTERVAL_MS = 5_000;

interface StoredToken {
  /** Owns this token's connections and push subscriptions; changes when the token is regenerated. */
  id: string;
  secret: string;
}

interface StoredProject extends StoredToken {
  title: string;
}

type ProjectUsage = Pick<WebProjectLink, "lastConnectedAt" | "lastIp">;

export interface TokenRevocationContext {
  /**
   * When present, the revocation originated from an HTTP RPC whose response must finish flushing
   * before multiplexed tunnel sessions using the replaced token are torn down.
   */
  readonly afterResponse?: ((callback: () => void) => void) | undefined;
}

function hashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isStoredToken(value: unknown): value is StoredToken {
  const entry = value as Partial<StoredToken> | null;
  return typeof entry?.id === "string" && typeof entry.secret === "string";
}

export class AccessTokenStore {
  readonly localToken: string;
  private readonly localHash: Buffer;
  private token: (StoredToken & { hash: string }) | undefined;
  private signature: string | undefined;
  private projects: Map<string, StoredProject> | undefined;
  private lastUsageWrite = 0;
  private sharingChanged?: (enabled: boolean) => void;

  onProjectSharingChanged(listener: (enabled: boolean) => void): void {
    this.sharingChanged = listener;
    listener(this.projectSharing);
  }
  private readonly revocationListeners = new Set<
    (id: string, context?: TokenRevocationContext) => void
  >();
  private readonly timer: NodeJS.Timeout;

  /**
   * @param data - Web data directory.
   * @param options.token - explicit local token; replaces the stored one.
   */
  constructor(
    private readonly data: DataDir,
    options: { token?: string } = {},
  ) {
    const stored = data.readJson<{ token?: string }>(LOCAL_FILE, {});
    let token = options.token ?? stored.token;
    if (token === undefined || token.length < 16) token = randomBytes(24).toString("base64url");
    if (token === stored.token) chmodSync(data.path(LOCAL_FILE), SECRET_MODE);
    else data.writeJson(LOCAL_FILE, { token }, { mode: SECRET_MODE });
    this.localToken = token;
    this.localHash = createHash("sha256").update(token).digest();
    this.load();
    this.timer = setInterval(() => {
      this.sync();
    }, REPLACEMENT_CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
  }

  /** Observe a token being replaced or removed, whichever process did it. */
  onRevoked(listener: (id: string, context?: TokenRevocationContext) => void): void {
    this.revocationListeners.add(listener);
  }

  isLocalToken(candidate: string): boolean {
    return timingSafeEqual(createHash("sha256").update(candidate).digest(), this.localHash);
  }

  /** @returns the id of the access token when this value matches it, recording its use. */
  resolve(candidate: string): string | undefined {
    this.sync();
    if (this.token === undefined) return undefined;
    if (hashOf(candidate) !== this.token.hash) {
      const workspaceId = this.projectForSecret(candidate);
      return workspaceId === undefined ? undefined : PROJECT_PREFIX + workspaceId;
    }
    this.recordUse(this.token.id);
    return this.token.id;
  }

  has(id: string): boolean {
    this.sync();
    const project = sharedWorkspace(id);
    return project === undefined ? this.token?.id === id : this.projects?.has(project) === true;
  }

  /** Host-wide preference, kept separate from project credentials and revocation. */
  get projectLinkRoute(): WebAccessRouteKind | null {
    return (
      webAccessRouteKindSchema.safeParse(this.data.readJson("project-link-route.json", null))
        .data ?? null
    );
  }

  set projectLinkRoute(route: WebAccessRouteKind | null) {
    this.data.writeJson("project-link-route.json", route);
  }

  get projectSharing(): boolean {
    this.sync();
    return this.projects !== undefined;
  }

  // Serialize the entire read-modify-replace operation across Web processes. SQLite provides
  // an OS-backed lock that is released on exit. No credentials are written to the lock file.
  private withProjectWriter<T>(edit: () => T): T {
    const lock = new DatabaseSync(this.data.path("project-links.lock.sqlite"));
    try {
      try {
        lock.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (error instanceof Error && "errcode" in error && error.errcode === 5)
          throw new RpcError("project-share/busy", "Project links are being updated. Try again.");
        throw error;
      }
      this.sync();
      return edit();
    } finally {
      lock.close();
    }
  }

  setProjectSharing(enabled: boolean): void {
    this.withProjectWriter(() => {
      this.current();
      if (enabled !== this.projectSharing) this.saveProjects(enabled ? new Map() : undefined);
    });
  }

  projectSecret(workspaceId: string, title = workspaceId, expectedId?: string): string | undefined {
    return this.withProjectWriter(() => {
      if (!this.projects) return undefined;
      const existing = this.projects.get(workspaceId);
      if (expectedId !== undefined && existing?.id !== expectedId) return undefined;
      if (existing) return existing.secret;
      const secret = randomBytes(32).toString("base64url");
      this.saveProjects(
        new Map(this.projects).set(workspaceId, { id: randomUUID(), title, secret }),
      );
      return secret;
    });
  }

  projectLinks(): WebProjectLink[] {
    this.sync();
    if (!this.projects?.size) return [];
    return Array.from(this.projects, ([workspaceId, { id, title }]) => {
      const usage = this.data.readJson<ProjectUsage | null>(projectUsageFile(id), null);
      return {
        id,
        workspaceId,
        title,
        lastConnectedAt: usage?.lastConnectedAt ?? null,
        lastIp: usage?.lastIp ?? null,
      };
    });
  }

  revokeProjectLink(id: string): boolean {
    return this.withProjectWriter(() => {
      const links = new Map(this.projects);
      for (const [workspaceId, link] of links) {
        if (link.id !== id) continue;
        links.delete(workspaceId);
        this.saveProjects(links);
        return true;
      }
      return false;
    });
  }

  recordProjectConnection(workspaceId: string, lastIp: string | null): void {
    const link = this.projects?.get(workspaceId);
    if (link) this.updateProjectUsage(link.id, lastIp);
  }

  private projectForSecret(secret: string): string | undefined {
    for (const [workspaceId, link] of this.projects ?? [])
      if (link.secret === secret) return workspaceId;
    return undefined;
  }

  recordRelayProjectConnection(secret: string, lookup: () => Promise<string | null>): void {
    this.sync();
    const workspaceId = this.projectForSecret(secret);
    if (workspaceId === undefined) return;
    const link = this.projects?.get(workspaceId);
    if (!link) return;
    const connectedAt = Date.now();
    void lookup().then((ip) => {
      this.sync();
      if (this.projects?.get(workspaceId)?.id === link.id)
        this.updateProjectUsage(link.id, ip, connectedAt);
    });
  }

  // Each issued link has its own atomic record, so simultaneous updates cannot clobber siblings.
  private updateProjectUsage(
    id: string,
    lastIp: string | null,
    lastConnectedAt = Date.now(),
  ): void {
    try {
      const file = projectUsageFile(id);
      const existing = this.data.readJson<ProjectUsage | null>(file, null);
      if ((existing?.lastConnectedAt ?? 0) > lastConnectedAt) return;
      this.data.writeJson(file, { lastConnectedAt, lastIp }, { mode: SECRET_MODE });
    } catch (error) {
      console.error("[auth] could not update project link activity", error);
    }
  }

  existingHostSecret(): string | undefined {
    this.sync();
    return this.token?.secret;
  }

  relaySecrets(): string[] {
    return [
      this.current().secret,
      ...Array.from(this.projects?.values() ?? [], (link) => link.secret),
    ];
  }

  private saveProjects(links: Map<string, StoredProject> | undefined): void {
    this.data.writeJson(
      PROJECT_FILE,
      links ? { owner: this.token?.id, links: Object.fromEntries(links) } : {},
      { mode: SECRET_MODE },
    );
    this.sync();
  }

  /** @returns the access token, creating it on first use, and when another device last used it. */
  current(): { secret: string; lastUsedAt: number | null } {
    this.sync();
    if (this.token === undefined) {
      this.write();
      this.load();
    }
    const { id, secret } = this.token as StoredToken;
    return { secret, lastUsedAt: this.readUsage()[id] ?? null };
  }

  /** Replace the access token. Revocation listeners run before this returns. */
  regenerate(context?: TokenRevocationContext): { secret: string; lastUsedAt: number | null } {
    this.sync();
    this.write();
    this.sync(context);
    return this.current();
  }

  /** Adopt another process's change and report a token that is no longer current. */
  sync(context?: TokenRevocationContext): void {
    if (this.fileSignature() === this.signature) return;
    const previous = this.token?.id;
    const projects = this.projects;
    this.load();
    if (Boolean(projects) !== Boolean(this.projects)) this.sharingChanged?.(Boolean(this.projects));
    for (const [id, link] of projects ?? []) {
      if (this.projects?.get(id)?.id === link.id) continue;
      try {
        rmSync(this.data.path(projectUsageFile(link.id)), { force: true });
      } catch (error) {
        console.error("[auth] could not remove project link activity", error);
      }
      for (const listener of this.revocationListeners) listener(PROJECT_PREFIX + id, context);
    }
    if (previous === undefined || previous === this.token?.id) return;
    this.lastUsageWrite = 0;
    for (const listener of this.revocationListeners) listener(previous, context);
  }

  private load(): void {
    this.signature = this.fileSignature();
    const stored = this.data.readJson<unknown>(TOKEN_FILE, undefined);
    this.token = isStoredToken(stored) ? { ...stored, hash: hashOf(stored.secret) } : undefined;
    const saved = this.data.readJson<{ owner?: string; links?: Record<string, StoredProject> }>(
      PROJECT_FILE,
      {},
    );
    this.projects =
      this.token && saved?.owner === this.token.id && saved.links && typeof saved.links === "object"
        ? new Map(
            Object.entries(saved.links).filter(
              ([id, link]) =>
                id &&
                isStoredToken(link) &&
                link.secret.length >= 32 &&
                typeof link.title === "string",
            ),
          )
        : undefined;
  }

  private write(): void {
    const token: StoredToken = { id: randomUUID(), secret: randomBytes(32).toString("base64url") };
    this.data.writeJson(TOKEN_FILE, token, { mode: SECRET_MODE });
  }

  /** Replacing the file changes its inode, which also covers same-millisecond rewrites. */
  private fileSignature(): string | undefined {
    return [TOKEN_FILE, PROJECT_FILE]
      .map((file) => {
        try {
          const { ino, mtimeMs, size } =
            statSync(this.data.path(file), { throwIfNoEntry: false }) ?? {};
          return `${String(ino)}:${String(mtimeMs)}:${String(size)}`;
        } catch {
          return undefined;
        }
      })
      .join("/");
  }

  private readUsage(): Record<string, number> {
    return this.data.readJson<Record<string, number>>(USAGE_FILE, {});
  }

  private recordUse(id: string): void {
    const now = Date.now();
    if (now - this.lastUsageWrite < USAGE_WRITE_INTERVAL_MS) return;
    this.lastUsageWrite = now;
    try {
      this.data.writeJson(USAGE_FILE, { [id]: now }, { mode: SECRET_MODE });
    } catch (error) {
      // Losing one timestamp must not fail the authenticated request.
      console.error("[auth] could not record token use", error);
    }
  }
}

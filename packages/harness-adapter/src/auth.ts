import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";

import {
  accountBalanceSnapshotSchema,
  accountCreditsSnapshotSchema,
  installedHarnessPluginIdSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type HarnessAuthParams,
  type HarnessAdapterAuthStatus,
  type HarnessId,
} from "@codexhost/shared-contracts";

export const DEFAULT_QR_PNG_MAX_BYTES = 512 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SLOT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const INDEX_FILE_NAME = "index.json";
const SLOTS_DIR_NAME = "slots";

/** Optional decision returned by `preflightMutation()` to inform Host session teardown. */
export interface HarnessAuthPreflightResult {
  /**
   * Whether the upcoming auth mutation will touch active live credentials and therefore requires
   * the Host to interrupt active Turns and release open Sessions before running `handle()`.
   * When omitted (or when `preflightMutation` returns `void`), the Host falls back to its default
   * rule (`switchAccount`, active `logout`, and overwrite `loginStart` interrupt; `loginStart`
   * with `addAsNewSlot: true` does not).
   */
  readonly mutatesLiveCredential?: boolean;
}

/** Optional native authentication and local Account slot management capability on a HarnessAdapter. */
export interface HarnessAuthCapability {
  handle(params: HarnessAuthParams): Promise<HarnessAdapterAuthStatus>;
  /**
   * Optional precondition check run by the Host before interrupting active Turns and releasing
   * Sessions for a credential-mutating action. Reject to abort before tearing down live Turns.
   */
  preflightMutation?(params: HarnessAuthParams): Promise<HarnessAuthPreflightResult | void>;
  dispose?(): Promise<void> | void;
}

export interface AuthSlotMetadata {
  id: string;
  label: string;
  email?: string;
  plan?: string;
  provider?: string;
  authKind: string;
  updatedAt: string;
  cachedQuotaSummary?: string;
  cachedCredits?: AccountCreditsSnapshot;
  cachedBalance?: AccountBalanceSnapshot;
  cachedQuotaUpdatedAt?: string;
  /** Non-secret adapter-owned metadata (for example, region). */
  extra?: Record<string, string>;
}

export interface AuthSlotIndex {
  schemaVersion: 1;
  activeSlotId?: string;
  slots: AuthSlotMetadata[];
}

/** Map of relative POSIX file paths inside a slot directory to raw file content. */
export type AuthSlotFileBundle = Record<string, string | Buffer>;

export interface SaveBeforeSwitchOptions<TPayload> {
  targetSlotId: string;
  /**
   * Reads the currently active native credential before overwriting it.
   * Must throw if the live credential cannot be read safely; return null/undefined only when logged out.
   */
  captureCurrent: () => Promise<TPayload | null | undefined>;
  saveSlotPayload: (slotId: string, payload: TPayload) => Promise<void>;
  loadSlotPayload: (slotId: string) => Promise<TPayload>;
  installTarget: (payload: TPayload, targetSlot: AuthSlotMetadata) => Promise<void>;
  updateActiveMetadata?: (current: AuthSlotMetadata) => AuthSlotMetadata;
}

export interface SaveBeforeSwitchResult {
  previousSlotId?: string;
  activeSlot: AuthSlotMetadata;
  changed: boolean;
  index: AuthSlotIndex;
}

export interface CreateAuthSlotStoreOptions {
  harnessId: HarnessId;
  authSlotsDir: string;
  now?: () => Date;
}

export interface AuthSlotStore {
  readonly harnessId: HarnessId;
  readonly rootDir: string;
  withLock<T>(operation: () => Promise<T>): Promise<T>;
  readIndex(): Promise<AuthSlotIndex>;
  writeIndex(index: AuthSlotIndex): Promise<void>;
  upsertSlot(slot: AuthSlotMetadata, options?: { setActive?: boolean }): Promise<AuthSlotIndex>;
  setActiveSlot(slotId: string | undefined): Promise<AuthSlotIndex>;
  writeSlotFiles(slotId: string, files: AuthSlotFileBundle): Promise<void>;
  readSlotFiles(slotId: string): Promise<Record<string, Buffer>>;
  writeSlotJson(slotId: string, data: unknown, fileName?: string): Promise<void>;
  readSlotJson<T = unknown>(slotId: string, fileName?: string): Promise<T>;
  deleteSlot(slotId: string): Promise<AuthSlotIndex>;
  saveBeforeSwitch<TPayload>(
    options: SaveBeforeSwitchOptions<TPayload>,
  ): Promise<SaveBeforeSwitchResult>;
}

const mutexTails = new Map<string, Promise<void>>();

function assertValidSlotId(slotId: string): string {
  if (!SLOT_ID_PATTERN.test(slotId)) {
    throw new Error(`Invalid auth slot ID: '${slotId}'`);
  }
  return slotId;
}

function assertValidRelativeFilePath(relativePath: string): string {
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\")) {
    throw new Error(`Invalid auth slot file path: '${relativePath}'`);
  }
  if (relativePath.startsWith("/") || relativePath.endsWith("/")) {
    throw new Error(`Invalid auth slot file path: '${relativePath}'`);
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid auth slot file path: '${relativePath}'`);
  }
  return segments.join("/");
}

function isStrictlyInside(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function ensurePrivateDirectory(directoryPath: string): Promise<void> {
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const stats = await lstat(directoryPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Auth slot directory must be a real directory: ${directoryPath}`);
  }
  await chmod(directoryPath, 0o700);
}

async function atomicWritePrivateFile(filePath: string, content: string | Buffer): Promise<void> {
  await ensurePrivateDirectory(path.dirname(filePath));
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function listFilesRecursive(
  rootDir: string,
  currentDir: string,
  result: string[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const stats = await lstat(fullPath);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symlink inside auth slot directory: ${entry.name}`);
    }
    if (stats.isDirectory()) {
      await listFilesRecursive(rootDir, fullPath, result);
    } else if (stats.isFile()) {
      const rel = path.relative(rootDir, fullPath).split(path.sep).join("/");
      result.push(rel);
    }
  }
}

async function pruneEmptyDirectories(directoryPath: string, stopAt: string): Promise<void> {
  let current = directoryPath;
  while (isStrictlyInside(current, stopAt)) {
    const entries = await readdir(current).catch(() => null);
    if (!entries || entries.length > 0) break;
    await rm(current, { recursive: false, force: true }).catch(() => undefined);
    current = path.dirname(current);
  }
}

function normalizeSlotIndex(raw: unknown): AuthSlotIndex {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Auth slot index is corrupted");
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1 || !Array.isArray(record.slots)) {
    throw new Error("Auth slot index schema is unsupported");
  }
  const slots: AuthSlotMetadata[] = [];
  for (const item of record.slots) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.id !== "string" ||
      !SLOT_ID_PATTERN.test(entry.id) ||
      typeof entry.label !== "string" ||
      typeof entry.authKind !== "string" ||
      typeof entry.updatedAt !== "string"
    ) {
      continue;
    }
    const extra =
      entry.extra && typeof entry.extra === "object" && !Array.isArray(entry.extra)
        ? Object.fromEntries(
            Object.entries(entry.extra as Record<string, unknown>).filter(
              (pair): pair is [string, string] => typeof pair[1] === "string",
            ),
          )
        : undefined;
    const parsedCredits =
      entry.cachedCredits !== undefined
        ? accountCreditsSnapshotSchema.safeParse(entry.cachedCredits)
        : null;
    const parsedBalance =
      entry.cachedBalance !== undefined
        ? accountBalanceSnapshotSchema.safeParse(entry.cachedBalance)
        : null;
    slots.push({
      id: entry.id,
      label: entry.label,
      ...(typeof entry.email === "string" ? { email: entry.email } : {}),
      ...(typeof entry.plan === "string" ? { plan: entry.plan } : {}),
      ...(typeof entry.provider === "string" ? { provider: entry.provider } : {}),
      authKind: entry.authKind,
      updatedAt: entry.updatedAt,
      ...(typeof entry.cachedQuotaSummary === "string"
        ? { cachedQuotaSummary: entry.cachedQuotaSummary }
        : {}),
      ...(parsedCredits?.success ? { cachedCredits: parsedCredits.data } : {}),
      ...(parsedBalance?.success ? { cachedBalance: parsedBalance.data } : {}),
      ...(typeof entry.cachedQuotaUpdatedAt === "string"
        ? { cachedQuotaUpdatedAt: entry.cachedQuotaUpdatedAt }
        : {}),
      ...(extra && Object.keys(extra).length > 0 ? { extra } : {}),
    });
  }
  const activeSlotId =
    typeof record.activeSlotId === "string" && SLOT_ID_PATTERN.test(record.activeSlotId)
      ? record.activeSlotId
      : undefined;
  return {
    schemaVersion: 1,
    ...(activeSlotId ? { activeSlotId } : {}),
    slots,
  };
}

/** Creates a host-local, owner-only Account slot store serialized per Harness ID. */
export function createAuthSlotStore(options: CreateAuthSlotStoreOptions): AuthSlotStore {
  const harnessId = installedHarnessPluginIdSchema.parse(options.harnessId);
  if (!options.authSlotsDir || !path.isAbsolute(options.authSlotsDir)) {
    throw new Error("authSlotsDir must be an absolute directory path");
  }
  const authSlotsRoot = path.resolve(options.authSlotsDir);
  const rootDir = path.resolve(authSlotsRoot, harnessId);
  if (!isStrictlyInside(rootDir, authSlotsRoot)) {
    throw new Error(`Auth slot root escapes authSlotsDir: '${harnessId}'`);
  }
  const indexPath = path.join(rootDir, INDEX_FILE_NAME);
  const slotsDir = path.join(rootDir, SLOTS_DIR_NAME);
  const now = options.now ?? (() => new Date());

  const slotDirectoryFor = (slotId: string): string => {
    const validId = assertValidSlotId(slotId);
    const resolved = path.resolve(slotsDir, validId);
    if (!isStrictlyInside(resolved, slotsDir)) {
      throw new Error(`Auth slot path escapes slots directory: '${slotId}'`);
    }
    return resolved;
  };

  const withLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = mutexTails.get(rootDir) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    mutexTails.set(rootDir, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (mutexTails.get(rootDir) === tail) {
        mutexTails.delete(rootDir);
      }
    }
  };

  const readIndex = async (): Promise<AuthSlotIndex> => {
    try {
      const stats = await lstat(indexPath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error("Auth slot index must be a regular file");
      }
      const raw = await readFile(indexPath, "utf8");
      return normalizeSlotIndex(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: 1, slots: [] };
      }
      throw error;
    }
  };

  const writeIndex = async (index: AuthSlotIndex): Promise<void> => {
    await ensurePrivateDirectory(rootDir);
    const payload: AuthSlotIndex = {
      schemaVersion: 1,
      ...(index.activeSlotId ? { activeSlotId: assertValidSlotId(index.activeSlotId) } : {}),
      slots: index.slots.map((slot) => ({
        ...slot,
        id: assertValidSlotId(slot.id),
      })),
    };
    await atomicWritePrivateFile(indexPath, `${JSON.stringify(payload, null, 2)}\n`);
  };

  const writeSlotFiles = async (slotId: string, files: AuthSlotFileBundle): Promise<void> => {
    const slotDir = slotDirectoryFor(slotId);
    await ensurePrivateDirectory(rootDir);
    await ensurePrivateDirectory(slotsDir);
    await ensurePrivateDirectory(slotDir);

    const validatedEntries: Array<{ rel: string; fullPath: string; content: string | Buffer }> = [];
    const desired = new Set<string>();
    for (const [relativePath, content] of Object.entries(files)) {
      const rel = assertValidRelativeFilePath(relativePath);
      const fullPath = path.resolve(slotDir, rel);
      if (!isStrictlyInside(fullPath, slotDir)) {
        throw new Error(`Auth slot file escapes slot directory: '${relativePath}'`);
      }
      desired.add(rel);
      validatedEntries.push({ rel, fullPath, content });
    }

    for (const entry of validatedEntries) {
      await atomicWritePrivateFile(entry.fullPath, entry.content);
    }

    const existing: string[] = [];
    await listFilesRecursive(slotDir, slotDir, existing);
    for (const rel of existing) {
      if (desired.has(rel)) continue;
      const stalePath = path.resolve(slotDir, rel);
      await rm(stalePath, { force: true });
      await pruneEmptyDirectories(path.dirname(stalePath), slotDir);
    }
  };

  const readSlotFiles = async (slotId: string): Promise<Record<string, Buffer>> => {
    const slotDir = slotDirectoryFor(slotId);
    const stats = await lstat(slotDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`Auth slot directory is invalid for '${slotId}'`);
    }
    const relativePaths: string[] = [];
    await listFilesRecursive(slotDir, slotDir, relativePaths);
    const bundle: Record<string, Buffer> = {};
    for (const rel of relativePaths) {
      const fullPath = path.resolve(slotDir, rel);
      if (!isStrictlyInside(fullPath, slotDir)) {
        throw new Error(`Auth slot file escapes slot directory: '${rel}'`);
      }
      bundle[rel] = await readFile(fullPath);
    }
    return bundle;
  };

  const writeSlotJson = async (
    slotId: string,
    data: unknown,
    fileName = "payload.json",
  ): Promise<void> => {
    await writeSlotFiles(slotId, { [fileName]: `${JSON.stringify(data, null, 2)}\n` });
  };

  const readSlotJson = async <T = unknown>(
    slotId: string,
    fileName = "payload.json",
  ): Promise<T> => {
    const rel = assertValidRelativeFilePath(fileName);
    const slotDir = slotDirectoryFor(slotId);
    const fullPath = path.resolve(slotDir, rel);
    if (!isStrictlyInside(fullPath, slotDir)) {
      throw new Error(`Auth slot JSON path escapes slot directory: '${fileName}'`);
    }
    const stats = await lstat(fullPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Auth slot file must be a regular file: '${fileName}'`);
    }
    return JSON.parse(await readFile(fullPath, "utf8")) as T;
  };

  const upsertSlot = (
    slot: AuthSlotMetadata,
    upsertOptions?: { setActive?: boolean },
  ): Promise<AuthSlotIndex> =>
    withLock(async () => {
      const validId = assertValidSlotId(slot.id);
      const index = await readIndex();
      const nextSlot: AuthSlotMetadata = { ...slot, id: validId };
      const existingPosition = index.slots.findIndex((entry) => entry.id === validId);
      if (existingPosition >= 0) {
        index.slots[existingPosition] = nextSlot;
      } else {
        index.slots.push(nextSlot);
      }
      if (upsertOptions?.setActive) {
        index.activeSlotId = validId;
      }
      await writeIndex(index);
      return index;
    });

  const setActiveSlot = (slotId: string | undefined): Promise<AuthSlotIndex> =>
    withLock(async () => {
      const index = await readIndex();
      if (slotId === undefined) {
        delete index.activeSlotId;
      } else {
        const validId = assertValidSlotId(slotId);
        if (!index.slots.some((entry) => entry.id === validId)) {
          throw new Error(`Auth slot '${validId}' does not exist`);
        }
        index.activeSlotId = validId;
      }
      await writeIndex(index);
      return index;
    });

  const deleteSlot = (slotId: string): Promise<AuthSlotIndex> =>
    withLock(async () => {
      const validId = assertValidSlotId(slotId);
      const slotDir = slotDirectoryFor(validId);
      await rm(slotDir, { recursive: true, force: true });
      const index = await readIndex();
      index.slots = index.slots.filter((entry) => entry.id !== validId);
      if (index.activeSlotId === validId) {
        delete index.activeSlotId;
      }
      await writeIndex(index);
      return index;
    });

  const saveBeforeSwitch = <TPayload>(
    switchOptions: SaveBeforeSwitchOptions<TPayload>,
  ): Promise<SaveBeforeSwitchResult> =>
    withLock(async () => {
      const targetId = assertValidSlotId(switchOptions.targetSlotId);
      const index = await readIndex();
      const targetSlot = index.slots.find((entry) => entry.id === targetId);
      if (!targetSlot) {
        throw new Error(`Auth slot '${targetId}' does not exist`);
      }
      const previousSlotId = index.activeSlotId;
      if (previousSlotId === targetId) {
        return {
          previousSlotId,
          activeSlot: targetSlot,
          changed: false,
          index,
        };
      }

      if (previousSlotId) {
        // Capture current live credentials first; any read/unlock failure aborts before mutating native state.
        const captured = await switchOptions.captureCurrent();
        if (captured !== null && captured !== undefined) {
          await switchOptions.saveSlotPayload(previousSlotId, captured);
          const activePosition = index.slots.findIndex((entry) => entry.id === previousSlotId);
          if (activePosition >= 0) {
            const current = index.slots[activePosition]!;
            const refreshed: AuthSlotMetadata = {
              ...current,
              updatedAt: now().toISOString(),
            };
            index.slots[activePosition] = switchOptions.updateActiveMetadata
              ? switchOptions.updateActiveMetadata(refreshed)
              : refreshed;
          }
        }
      }

      const targetPayload = await switchOptions.loadSlotPayload(targetId);
      await switchOptions.installTarget(targetPayload, targetSlot);
      index.activeSlotId = targetId;
      await writeIndex(index);
      return {
        ...(previousSlotId ? { previousSlotId } : {}),
        activeSlot: targetSlot,
        changed: true,
        index,
      };
    });

  return {
    harnessId,
    rootDir,
    withLock,
    readIndex,
    writeIndex,
    upsertSlot,
    setActiveSlot,
    writeSlotFiles,
    readSlotFiles,
    writeSlotJson,
    readSlotJson,
    deleteSlot,
    saveBeforeSwitch,
  };
}

function effectiveHttpPort(url: URL): string {
  return url.port || (url.protocol === "http:" ? "80" : "");
}

/**
 * Validates a user-submitted OAuth loopback callback URL against the expected redirect URI.
 * Enforces `http:`, loopback host (`127.0.0.1` or `localhost`), exact port, and exact pathname to prevent SSRF.
 */
export function validateLoopbackCallbackUrl(callbackUrl: string, expectedRedirectUri: string): URL {
  let expected: URL;
  try {
    expected = new URL(expectedRedirectUri.trim());
  } catch {
    throw new Error("Expected OAuth redirect URI is invalid");
  }
  if (
    expected.protocol !== "http:" ||
    !ALLOWED_LOOPBACK_HOSTS.has(expected.hostname.toLowerCase()) ||
    expected.username !== "" ||
    expected.password !== ""
  ) {
    throw new Error("Expected OAuth redirect URI must be an http loopback URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(callbackUrl.trim());
  } catch {
    throw new Error("Submitted callback URL is invalid");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("Callback URL must use the http scheme");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Callback URL must not include credentials");
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Callback URL must target 127.0.0.1 or localhost");
  }
  if (effectiveHttpPort(parsed) !== effectiveHttpPort(expected)) {
    throw new Error("Callback URL port does not match the active login listener");
  }
  if (parsed.pathname !== expected.pathname || parsed.pathname.includes("..")) {
    throw new Error("Callback URL pathname does not match the active login redirect path");
  }
  parsed.hostname = "127.0.0.1";
  return parsed;
}

/**
 * Reads a QR code PNG file after verifying its canonical path stays within `allowedRoots`,
 * its byte length stays within `maxBytes`, and its header matches the PNG magic signature.
 */
export async function readValidatedQrPngDataUrl(
  filePath: string,
  allowedRoots: readonly string[],
  maxBytes = DEFAULT_QR_PNG_MAX_BYTES,
): Promise<string> {
  if (!filePath || filePath.includes("\0")) {
    throw new Error("QR image path is invalid");
  }
  if (allowedRoots.length === 0) {
    throw new Error("At least one allowed QR image root directory is required");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < PNG_MAGIC.length) {
    throw new Error("QR image size limit is invalid");
  }

  const linkStats = await lstat(filePath);
  if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
    throw new Error("QR image path must reference a regular file");
  }

  const realFilePath = await realpath(filePath);
  let insideAllowedRoot = false;
  for (const root of allowedRoots) {
    if (!root) continue;
    const realRoot = await realpath(root).catch(() => undefined);
    if (realRoot && isStrictlyInside(realFilePath, realRoot)) {
      insideAllowedRoot = true;
      break;
    }
  }
  if (!insideAllowedRoot) {
    throw new Error("QR image path is outside allowed directories");
  }

  const openFlags =
    process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : "r";
  const handle = await open(realFilePath, openFlags);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("QR image path must reference a regular file");
    }
    if (stats.size < PNG_MAGIC.length) {
      throw new Error("QR image file is not a valid PNG");
    }
    if (stats.size > maxBytes) {
      throw new Error(`QR image exceeds maximum size of ${maxBytes} bytes`);
    }
    const buffer = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const content = offset === buffer.length ? buffer : buffer.subarray(0, offset);
    if (content.length > maxBytes) {
      throw new Error(`QR image exceeds maximum size of ${maxBytes} bytes`);
    }
    if (
      content.length < PNG_MAGIC.length ||
      !content.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
    ) {
      throw new Error("QR image file does not have a valid PNG header");
    }
    return `data:image/png;base64,${content.toString("base64")}`;
  } finally {
    await handle.close();
  }
}

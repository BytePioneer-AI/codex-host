import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { WorktreeLaunchParams } from "@codexhost/shared-contracts";

import { codexhostDataDirectory } from "./external-clients.js";

const FORMAT_VERSION = 1;
const MAX_MANIFEST_BYTES = 1_048_576;
const MAX_MESSAGE_LENGTH = 512;

/** What one target's start reported when the launch finished. */
export interface WorktreeBatchOutcome {
  status: "started" | "failed" | "unknown";
  retained: boolean;
  message: string;
}

export interface WorktreeBatchManifestTarget {
  id: string;
  /** Exact Git branch as confirmed, never its sanitized folder name. */
  branch: string;
  /** Destination planned at launch; replay never recomputes it from current settings. */
  path: string;
  outcome?: WorktreeBatchOutcome;
}

/** Durable record of one confirmed launch, written before its first side effect. */
export interface WorktreeBatchManifest {
  formatVersion: typeof FORMAT_VERSION;
  requestId: string;
  identity: string;
  root: string;
  base: string;
  targets: WorktreeBatchManifestTarget[];
}

type Retirement = Pick<WorktreeBatchManifest, "formatVersion" | "requestId" | "identity"> & {
  retired: true;
};

export type WorktreeBatchManifestLookup =
  | { kind: "retired"; identity: string }
  | { kind: "absent" }
  /** Present but unreadable, malformed or for another request: never guessed at. */
  | { kind: "invalid" }
  | { kind: "found"; manifest: WorktreeBatchManifest };

/**
 * Canonical identity of a launch: parent, confirmed revision and the ordered targets with their
 * exact branch, harness, task and claimed files. Positional, so key order can never alter it.
 */
export function worktreeBatchIdentity(params: WorktreeLaunchParams): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        FORMAT_VERSION,
        params.parentThreadId,
        params.revision,
        params.targets.map((target) => [
          target.id,
          target.harnessId,
          target.branch,
          target.task,
          [...target.files],
        ]),
      ]),
    )
    .digest("hex");
}

function manifestFile(environment: NodeJS.ProcessEnv, requestId: string): string {
  // Hashed so a request ID can never choose a file name or leave the directory.
  const name = createHash("sha256").update(requestId).digest("hex");
  return path.join(codexhostDataDirectory(environment), "worktree-batches", `${name}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOutcome(value: unknown): WorktreeBatchOutcome | undefined {
  if (!isRecord(value)) return undefined;
  const { status, retained, message } = value;
  if (status !== "started" && status !== "failed" && status !== "unknown") return undefined;
  if (typeof retained !== "boolean" || typeof message !== "string") return undefined;
  return { status, retained, message: message.slice(0, MAX_MESSAGE_LENGTH) };
}

function parseManifest(
  text: string,
  requestId: string,
): WorktreeBatchManifest | Retirement | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.formatVersion !== FORMAT_VERSION) return undefined;
  const { identity, root, base, targets } = value;
  if (value.requestId !== requestId) return undefined;
  if (typeof identity !== "string" || !/^[a-f0-9]{64}$/u.test(identity)) return undefined;
  if (value.retired === true && Object.keys(value).length === 4) {
    return { formatVersion: FORMAT_VERSION, requestId, identity, retired: true };
  }
  if (typeof root !== "string" || !path.isAbsolute(root)) return undefined;
  if (typeof base !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(base)) return undefined;
  if (!Array.isArray(targets) || targets.length === 0) return undefined;
  const rows: WorktreeBatchManifestTarget[] = [];
  for (const target of targets as unknown[]) {
    if (!isRecord(target)) return undefined;
    const { id, branch, outcome } = target;
    if (typeof id !== "string" || !id || typeof branch !== "string" || !branch) return undefined;
    if (typeof target.path !== "string" || !path.isAbsolute(target.path)) return undefined;
    const row: WorktreeBatchManifestTarget = { id, branch, path: target.path };
    if (outcome !== undefined) {
      const parsed = parseOutcome(outcome);
      if (!parsed) return undefined;
      row.outcome = parsed;
    }
    rows.push(row);
  }
  if (new Set(rows.map((row) => row.id)).size !== rows.length) return undefined;
  return { formatVersion: FORMAT_VERSION, requestId, identity, root, base, targets: rows };
}

export async function readWorktreeBatchManifest(
  environment: NodeJS.ProcessEnv,
  requestId: string,
): Promise<WorktreeBatchManifestLookup> {
  const file = manifestFile(environment, requestId);
  try {
    // A link or folder in the manifest's place is never followed or treated as "no launch".
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return { kind: "invalid" };
    const manifest = parseManifest(await readFile(file, "utf8"), requestId);
    if (!manifest) return { kind: "invalid" };
    if ("retired" in manifest) return { kind: "retired", identity: manifest.identity };
    return { kind: "found", manifest };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "invalid" };
  }
}

/**
 * Record a launch exclusively and durably. Rejects when the request ID already has a manifest or
 * the record cannot be written, so the caller starts nothing it could not later account for.
 */
export async function createWorktreeBatchManifest(
  environment: NodeJS.ProcessEnv,
  manifest: WorktreeBatchManifest | Retirement,
): Promise<void> {
  const file = manifestFile(environment, manifest.requestId);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(manifest), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Only a complete record can claim the ID. Unlike rename, link cannot replace
    // a concurrent launch or retirement that already won.
    await link(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Replace the manifest with one carrying outcomes; the previous file survives any failure. */
export async function saveWorktreeBatchOutcomes(
  environment: NodeJS.ProcessEnv,
  manifest: WorktreeBatchManifest,
): Promise<void> {
  const file = manifestFile(environment, manifest.requestId);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(JSON.stringify(manifest), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

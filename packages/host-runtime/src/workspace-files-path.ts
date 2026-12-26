/** Confined path validation, root pinning, and TOCTOU assertions for read-only workspace files. */
import type { BigIntStats, Stats } from "node:fs";
import { lstat, open, opendir, readdir, readlink, realpath, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
  WORKSPACE_FILES_MAX_PATH_LENGTH,
  type WorkspaceFilesErrorReason,
} from "@codexhost/shared-contracts";
import { DelegationControlError, type DelegationControlErrorCode } from "./delegation-types.js";
import { isSafeAbsoluteLocalPath, normalizeLocalFilePath } from "./group-attachments.js";

export interface WorkspaceFilesFsOps {
  readonly lstat: typeof lstat;
  readonly stat: typeof stat;
  readonly open: typeof open;
  readonly opendir?: typeof opendir | undefined;
  readonly realpath: typeof realpath;
  readonly readdir: typeof readdir;
  readonly readlink?: typeof readlink | undefined;
  readonly platform: NodeJS.Platform;
  /** Optional test hook invoked after path confinement checks and right before opening/listing. */
  readonly beforeOpen?: ((realPath: string) => Promise<void> | void) | undefined;
}

export const DEFAULT_WORKSPACE_FILES_FS_OPS: WorkspaceFilesFsOps = {
  lstat,
  stat,
  open,
  opendir,
  realpath,
  readdir,
  readlink,
  platform: process.platform,
};

const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const URL_SCHEME_PATTERN =
  /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:file|data|javascript|vbscript|blob|about):)/iu;
const WINDOWS_RESERVED_DEVICE_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type WorkspacePathOps = typeof posix | typeof win32;

export function pathOpsFor(platform: NodeJS.Platform): WorkspacePathOps {
  return platform === "win32" ? win32 : posix;
}

export function workspaceFileError(
  code: DelegationControlErrorCode,
  reason: WorkspaceFilesErrorReason,
  message: string,
  extra?: { readonly path?: string; readonly kind?: "file" | "directory" | "symlink" | "other" },
): never {
  throw new DelegationControlError(code, message, {
    reason,
    ...(extra?.path !== undefined ? { path: extra.path } : {}),
    ...(extra?.kind !== undefined ? { kind: extra.kind } : {}),
  });
}

export function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && codes.includes(code);
}

/** Map filesystem errors to sanitized workspace-relative errors without leaking host absolute paths. */
export function mapWorkspaceFsErrno(error: unknown, displayPath: string): never {
  if (error instanceof DelegationControlError) throw error;
  if (isErrnoCode(error, "ENOENT", "ENOTDIR", "ELOOP")) {
    workspaceFileError("INVALID_ARGUMENT", "NOT_FOUND", `No entry at "${displayPath || "."}".`, {
      path: displayPath,
    });
  }
  if (isErrnoCode(error, "ENAMETOOLONG")) {
    workspaceFileError("INVALID_ARGUMENT", "INVALID_PATH", "Path exceeds platform limits.", {
      path: displayPath,
    });
  }
  if (isErrnoCode(error, "EACCES", "EPERM", "EBUSY")) {
    workspaceFileError(
      "FORBIDDEN",
      "ACCESS_DENIED",
      `Access denied or entry is busy at "${displayPath || "."}".`,
      { path: displayPath },
    );
  }
  if (isErrnoCode(error, "EISDIR")) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "NOT_REGULAR_FILE",
      `"${displayPath || "."}" is a directory.`,
      { path: displayPath, kind: "directory" },
    );
  }
  workspaceFileError("INTERNAL_ERROR", "IO_ERROR", `Unable to access "${displayPath || "."}".`, {
    path: displayPath,
  });
}

export function sameFileIdentity(
  left: Pick<Stats | BigIntStats, "dev" | "ino">,
  right: Pick<Stats | BigIntStats, "dev" | "ino">,
): boolean {
  return BigInt(left.dev) === BigInt(right.dev) && BigInt(left.ino) === BigInt(right.ino);
}

export function samePlatformPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function statKind(info: Stats | BigIntStats): "directory" | "symlink" | "other" | "file" {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isDirectory()) return "directory";
  if (info.isFile()) return "file";
  return "other";
}

export function versionOf(info: Stats | BigIntStats): string {
  if ("mtimeNs" in info && "ctimeNs" in info) {
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  }
  return `${info.dev}:${info.ino}:${info.size}:${Math.trunc(info.mtimeMs * 1_000_000)}:${Math.trunc(info.ctimeMs * 1_000_000)}`;
}

export function mtimeMsOf(info: Stats | BigIntStats): number {
  const value = Math.trunc(Number(info.mtimeMs));
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Containment check matching `#2765` semantics so dot-prefixed entries inside the workspace
 * (such as `..dir` or `..notes.md`) are not misclassified as parent traversal.
 */
export function isPathWithinRoot(
  candidate: string,
  root: string,
  platform: NodeJS.Platform,
  allowEqual: boolean,
): boolean {
  const pathOps = pathOpsFor(platform);
  const normCandidate = platform === "win32" ? candidate.toLowerCase() : candidate;
  const normRoot = platform === "win32" ? root.toLowerCase() : root;
  const rel = pathOps.relative(normRoot, normCandidate);
  if (rel === "") return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${pathOps.sep}`) && !pathOps.isAbsolute(rel);
}

export interface NormalizedRelativePath {
  readonly segments: readonly string[];
  readonly relativePath: string;
}

/**
 * Validate and normalize a strictly workspace-relative path before any filesystem call.
 * Rejects absolute paths, UNC/device prefixes, URL schemes, control characters, Windows ADS and
 * reserved DOS device names, and `..` traversal segments while permitting dot-prefixed names.
 */
export function normalizeWorkspaceRelativePath(
  rawPath: string | undefined,
  platform: NodeJS.Platform,
  options: { readonly allowRoot: boolean },
): NormalizedRelativePath {
  const input = rawPath ?? "";
  if (input.length > WORKSPACE_FILES_MAX_PATH_LENGTH) {
    workspaceFileError("INVALID_ARGUMENT", "INVALID_PATH", "Path exceeds maximum length.");
  }
  if (hasControlCharacters(input)) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "INVALID_PATH",
      "Path contains invalid control characters.",
    );
  }
  if (input.startsWith("/") || input.startsWith("\\")) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "INVALID_PATH",
      "Path must be relative to the workspace root.",
    );
  }
  if (DRIVE_PREFIX_PATTERN.test(input) || URL_SCHEME_PATTERN.test(input)) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "INVALID_PATH",
      "Path must be relative to the workspace root.",
    );
  }
  if (platform === "win32" && input.includes(":")) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "INVALID_PATH",
      "Colon characters are not allowed in Windows paths.",
    );
  }
  if (!options.allowRoot && (input.endsWith("/") || input.endsWith("\\"))) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "INVALID_PATH",
      "File path must not end with a directory separator.",
    );
  }

  const segments: string[] = [];
  for (const segment of input.split(/[\\/]/u)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      workspaceFileError(
        "INVALID_ARGUMENT",
        "INVALID_PATH",
        "Path traversal segments ('..') are not allowed.",
      );
    }
    if (platform === "win32") {
      if (/[. ]$/u.test(segment)) {
        workspaceFileError(
          "INVALID_ARGUMENT",
          "INVALID_PATH",
          "Windows path segments cannot end with a dot or space.",
        );
      }
      const stem = (segment.split(".", 1)[0] ?? "").trimEnd();
      if (WINDOWS_RESERVED_DEVICE_PATTERN.test(stem)) {
        workspaceFileError(
          "INVALID_ARGUMENT",
          "INVALID_PATH",
          "Reserved Windows device names are not allowed.",
        );
      }
    }
    segments.push(segment);
  }

  if (!options.allowRoot && segments.length === 0) {
    workspaceFileError(
      "INVALID_ARGUMENT",
      "INVALID_PATH",
      "A workspace-relative file path is required.",
    );
  }
  return {
    segments,
    relativePath: segments.join("/"),
  };
}

export interface PinnedWorkspaceRoot {
  readonly normalizedRoot: string;
  readonly realRoot: string;
  readonly rootStat: BigIntStats;
  readonly platform: NodeJS.Platform;
  readonly pathOps: WorkspacePathOps;
}

export async function pinWorkspaceRoot(
  workspaceRoot: string,
  fsOps: WorkspaceFilesFsOps,
): Promise<PinnedWorkspaceRoot> {
  const platform = fsOps.platform;
  const pathOps = pathOpsFor(platform);
  if (
    !workspaceRoot ||
    workspaceRoot.trim().length === 0 ||
    !isSafeAbsoluteLocalPath(workspaceRoot, platform)
  ) {
    workspaceFileError("UNSUPPORTED", "WORKSPACE_UNAVAILABLE", "Workspace root is unavailable.");
  }
  const normalizedRoot = pathOps.resolve(normalizeLocalFilePath(workspaceRoot, platform));
  let realRoot: string;
  let rootStat: BigIntStats;
  try {
    realRoot = await fsOps.realpath(normalizedRoot);
    rootStat = await fsOps.lstat(realRoot, { bigint: true });
  } catch {
    workspaceFileError("UNSUPPORTED", "WORKSPACE_UNAVAILABLE", "Workspace root is unavailable.");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    workspaceFileError(
      "UNSUPPORTED",
      "WORKSPACE_UNAVAILABLE",
      "Workspace root is not an accessible directory.",
    );
  }
  return { normalizedRoot, realRoot, rootStat, platform, pathOps };
}

export async function assertRootUnchanged(
  pinned: PinnedWorkspaceRoot,
  fsOps: WorkspaceFilesFsOps,
): Promise<void> {
  let currentReal: string;
  let currentStat: BigIntStats;
  try {
    currentReal = await fsOps.realpath(pinned.realRoot);
    currentStat = await fsOps.lstat(currentReal, { bigint: true });
  } catch {
    workspaceFileError(
      "CONFLICT",
      "CONCURRENT_CHANGE",
      "Workspace root changed during the operation.",
    );
  }
  if (
    currentReal !== pinned.realRoot ||
    currentStat.isSymbolicLink() ||
    !currentStat.isDirectory() ||
    !sameFileIdentity(currentStat, pinned.rootStat)
  ) {
    workspaceFileError(
      "CONFLICT",
      "CONCURRENT_CHANGE",
      "Workspace root changed during the operation.",
    );
  }
}

export interface PinnedPathIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface ResolvedConfinedTarget {
  readonly segments: readonly string[];
  readonly candidate: string;
  readonly realTarget: string;
  readonly relativePath: string;
  readonly finalStat: BigIntStats;
  readonly ancestors: readonly PinnedPathIdentity[];
}

function stripWindowsExtendedPrefix(rawTarget: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return rawTarget;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/u.test(rawTarget)) {
    return rawTarget.slice(4);
  }
  return rawTarget;
}

interface SegmentWalkResult {
  readonly realTarget: string;
  readonly ancestors: readonly PinnedPathIdentity[];
  readonly lastSegmentStat?: BigIntStats | undefined;
}

async function resolveConfinedSegments(
  pinned: PinnedWorkspaceRoot,
  segments: readonly string[],
  displayPath: string,
  allowRoot: boolean,
  fsOps: WorkspaceFilesFsOps,
): Promise<SegmentWalkResult> {
  const { realRoot, normalizedRoot, platform, pathOps } = pinned;
  let currentPath = realRoot;
  const ancestors: PinnedPathIdentity[] = [];
  let lastSegmentStat: BigIntStats | undefined;

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index] ?? "";
    const isIntermediate = index < segments.length - 1;
    const stepPath = pathOps.join(currentPath, segment);
    if (!isPathWithinRoot(stepPath, realRoot, platform, true)) {
      workspaceFileError(
        "FORBIDDEN",
        "OUTSIDE_WORKSPACE",
        "Path resolves outside the authorized workspace root.",
        { path: displayPath },
      );
    }

    let stepStat: BigIntStats;
    try {
      stepStat = await fsOps.lstat(stepPath, { bigint: true });
    } catch (error) {
      mapWorkspaceFsErrno(error, displayPath);
    }

    if (stepStat.isSymbolicLink()) {
      let resolvedStep: string;
      try {
        resolvedStep = await fsOps.realpath(stepPath);
      } catch (error) {
        if (fsOps.readlink) {
          const rawLink = await fsOps.readlink(stepPath, "utf8").catch(() => undefined);
          if (typeof rawLink === "string" && rawLink.length > 0) {
            const cleanLink = stripWindowsExtendedPrefix(rawLink, platform);
            const lexicalTarget = pathOps.isAbsolute(cleanLink)
              ? pathOps.resolve(cleanLink)
              : pathOps.resolve(currentPath, cleanLink);
            const staysWithinRoot =
              isPathWithinRoot(lexicalTarget, realRoot, platform, true) ||
              isPathWithinRoot(lexicalTarget, normalizedRoot, platform, true);
            if (!staysWithinRoot) {
              workspaceFileError(
                "FORBIDDEN",
                "OUTSIDE_WORKSPACE",
                "Path resolves outside the authorized workspace root.",
                { path: displayPath },
              );
            }
          }
        }
        mapWorkspaceFsErrno(error, displayPath);
      }
      // Enforce root confinement on each symlink prefix before descending into subsequent segments.
      if (!isPathWithinRoot(resolvedStep, realRoot, platform, true)) {
        workspaceFileError(
          "FORBIDDEN",
          "OUTSIDE_WORKSPACE",
          "Path resolves outside the authorized workspace root.",
          { path: displayPath },
        );
      }
      if (isIntermediate) {
        let resolvedDirStat: BigIntStats;
        try {
          resolvedDirStat = await fsOps.lstat(resolvedStep, { bigint: true });
        } catch (error) {
          mapWorkspaceFsErrno(error, displayPath);
        }
        if (resolvedDirStat.isSymbolicLink() || !resolvedDirStat.isDirectory()) {
          workspaceFileError(
            "INVALID_ARGUMENT",
            "NOT_FOUND",
            `No entry at "${displayPath || "."}".`,
            { path: displayPath },
          );
        }
        ancestors.push({
          path: resolvedStep,
          dev: BigInt(resolvedDirStat.dev),
          ino: BigInt(resolvedDirStat.ino),
        });
      }
      currentPath = resolvedStep;
      continue;
    }

    if (isIntermediate) {
      if (!stepStat.isDirectory()) {
        workspaceFileError(
          "INVALID_ARGUMENT",
          "NOT_FOUND",
          `No entry at "${displayPath || "."}".`,
          { path: displayPath },
        );
      }
      ancestors.push({
        path: stepPath,
        dev: BigInt(stepStat.dev),
        ino: BigInt(stepStat.ino),
      });
    } else {
      lastSegmentStat = stepStat;
    }
    currentPath = stepPath;
  }

  if (!isPathWithinRoot(currentPath, realRoot, platform, allowRoot)) {
    workspaceFileError(
      "FORBIDDEN",
      "OUTSIDE_WORKSPACE",
      "Path resolves outside the authorized workspace root.",
      { path: displayPath },
    );
  }
  return { realTarget: currentPath, ancestors, lastSegmentStat };
}

function samePinnedAncestors(
  left: readonly PinnedPathIdentity[],
  right: readonly PinnedPathIdentity[],
  platform: NodeJS.Platform,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (!a || !b) return false;
    if (!samePlatformPath(a.path, b.path, platform) || !sameFileIdentity(a, b)) {
      return false;
    }
  }
  return true;
}

export async function resolveConfinedTarget(
  pinned: PinnedWorkspaceRoot,
  normalized: NormalizedRelativePath,
  allowRoot: boolean,
  fsOps: WorkspaceFilesFsOps,
): Promise<ResolvedConfinedTarget> {
  const { realRoot, platform, pathOps } = pinned;
  const displayPath = normalized.relativePath;
  const candidate =
    normalized.segments.length === 0 ? realRoot : pathOps.join(realRoot, ...normalized.segments);

  if (!isPathWithinRoot(candidate, realRoot, platform, allowRoot)) {
    workspaceFileError(
      "FORBIDDEN",
      "OUTSIDE_WORKSPACE",
      "Path resolves outside the authorized workspace root.",
      { path: displayPath },
    );
  }

  const walked = await resolveConfinedSegments(
    pinned,
    normalized.segments,
    displayPath,
    allowRoot,
    fsOps,
  );

  // Re-canonicalize the full target path to catch ancestor swaps occurring after intermediate lstat.
  let canonicalTarget: string;
  try {
    canonicalTarget = await fsOps.realpath(walked.realTarget);
  } catch (error) {
    mapWorkspaceFsErrno(error, displayPath);
  }
  if (!isPathWithinRoot(canonicalTarget, realRoot, platform, allowRoot)) {
    workspaceFileError(
      "FORBIDDEN",
      "OUTSIDE_WORKSPACE",
      "Path resolves outside the authorized workspace root.",
      { path: displayPath },
    );
  }
  if (!samePlatformPath(canonicalTarget, walked.realTarget, platform)) {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Entry changed while resolving.", {
      path: displayPath,
    });
  }

  // Only inspect canonicalTarget after full-path canonicalization proves it stays inside realRoot.
  let finalStat: BigIntStats;
  try {
    finalStat = await fsOps.lstat(canonicalTarget, { bigint: true });
  } catch (error) {
    mapWorkspaceFsErrno(error, displayPath);
  }

  if (
    finalStat.isSymbolicLink() ||
    (walked.lastSegmentStat !== undefined && !sameFileIdentity(finalStat, walked.lastSegmentStat))
  ) {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Entry changed while resolving.", {
      path: displayPath,
    });
  }

  return {
    segments: normalized.segments,
    candidate,
    realTarget: canonicalTarget,
    relativePath: displayPath,
    finalStat,
    ancestors: walked.ancestors,
  };
}

export async function assertTargetStillConfined(
  pinned: PinnedWorkspaceRoot,
  target: ResolvedConfinedTarget,
  allowRoot: boolean,
  fsOps: WorkspaceFilesFsOps,
  expectedStat?: Pick<BigIntStats, "dev" | "ino">,
): Promise<void> {
  await assertRootUnchanged(pinned, fsOps);
  let walked: SegmentWalkResult;
  try {
    walked = await resolveConfinedSegments(
      pinned,
      target.segments,
      target.relativePath,
      allowRoot,
      fsOps,
    );
  } catch (error) {
    if (error instanceof DelegationControlError && error.details?.reason === "OUTSIDE_WORKSPACE") {
      throw error;
    }
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Target changed during the operation.", {
      path: target.relativePath,
    });
  }
  if (
    !samePlatformPath(walked.realTarget, target.realTarget, pinned.platform) ||
    !samePinnedAncestors(walked.ancestors, target.ancestors, pinned.platform)
  ) {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Target changed during the operation.", {
      path: target.relativePath,
    });
  }

  let currentCanonical: string;
  let currentStat: BigIntStats;
  try {
    currentCanonical = await fsOps.realpath(walked.realTarget);
    currentStat = await fsOps.lstat(currentCanonical, { bigint: true });
  } catch {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Target changed during the operation.", {
      path: target.relativePath,
    });
  }
  if (!isPathWithinRoot(currentCanonical, pinned.realRoot, pinned.platform, allowRoot)) {
    workspaceFileError(
      "FORBIDDEN",
      "OUTSIDE_WORKSPACE",
      "Path resolves outside the authorized workspace root.",
      { path: target.relativePath },
    );
  }
  if (
    !samePlatformPath(currentCanonical, target.realTarget, pinned.platform) ||
    currentStat.isSymbolicLink() ||
    !sameFileIdentity(currentStat, expectedStat ?? target.finalStat)
  ) {
    workspaceFileError("CONFLICT", "CONCURRENT_CHANGE", "Target changed during the operation.", {
      path: target.relativePath,
    });
  }
}

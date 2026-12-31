import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { access, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { environmentValue } from "@codexhost/harness-discovery";
import {
  parseHostUsageRequest,
  type HostItemSnapshot,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type HostUsage,
  type HostUsageRequest,
} from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  nativeCheckpointRefSchema,
  nativeTurnRefSchema,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import {
  CODEBUDDY_RUNTIME_PROFILE,
  CodeBuddyError,
  nativeError,
  record,
  text,
  type CodeBuddyRuntimeProfile,
} from "./common.js";
import { capabilitiesForProfile, modelRef } from "./configuration.js";
import { contentText, toolItem, toolOutcome, toolOutput } from "./projection.js";
import { nativeCommandsEnabled } from "./slash-commands.js";
import { codeBuddyChildId, codeBuddyDelegation } from "./subagent-tool.js";
import { readCodeBuddyVersionedText, type CodeBuddyFileVersion } from "./file-observation.js";

interface CodeBuddyHistorySource {
  file: string;
  contents: string;
  historicalCwds: string[];
  reusableVersion: CodeBuddyFileVersion | undefined;
}

export interface CodeBuddyHistoryTransaction {
  /** Administrative derivation reads are always confined to the requested project's primary file. */
  requirePrimary?: true;
  /** Exact rows already verified in an immutable source snapshot. */
  inheritedContents?: string;
  /** Additional historical directories accepted only during this derivation transaction. */
  allowedHistoricalCwds?: readonly string[];
}

interface DerivedLocator {
  boundCwd: string;
  targetProjectSlug: string;
  inheritedPrefixRows: number;
  inheritedPrefixSha256: string;
  bindingMarkerId: string;
}

export function codeBuddyProjectSlug(
  cwd: string,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
) {
  const canonical = codeBuddyCanonicalCwd(cwd);
  if (profile.projectDirectoryName) return profile.projectDirectoryName(canonical);
  return canonical
    .replace(/[^a-z0-9]/giu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "")
    .toLowerCase();
}

export function codeBuddyCanonicalCwd(cwd: string) {
  try {
    return realpathSync.native(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

export function codeBuddyConfigRoot(
  environment: NodeJS.ProcessEnv,
  profile: CodeBuddyRuntimeProfile,
  source?: string,
) {
  const value = (name: string) =>
    process.platform === "win32" ? environmentValue(environment, name) : environment[name];
  const configuredRoot = profile.configDirectoryEnvironmentVariables
    .map((name) => value(name))
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const root =
    configuredRoot ||
    path.join(
      value("HOME") || value("USERPROFILE") || homedir(),
      profile.defaultConfigDirectoryName,
    );
  profile.validateConfigRoot?.(root, source);
  return root;
}

export function codeBuddyPrimaryHistoryPath(
  cwd: string,
  ref: NativeSessionRef,
  environment: NodeJS.ProcessEnv,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
) {
  return path.join(
    codeBuddyConfigRoot(environment, profile),
    "projects",
    codeBuddyProjectSlug(cwd, profile),
    `${ref.nativeSessionId}.jsonl`,
  );
}

function derivedLocator(
  ref: NativeSessionRef,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
): DerivedLocator | undefined {
  const locator = record(ref.locator);
  if (locator.codebuddyDerived !== 1) return undefined;
  const provenanceFields = [
    locator.targetProjectSlug,
    locator.inheritedPrefixRows,
    locator.inheritedPrefixSha256,
    locator.bindingMarkerId,
  ];
  // Same-directory derivation profiles omit cross-directory provenance fields,
  // while session initialization records boundCwd for workspace binding.
  // Profiles with forkAcrossCwd enabled and any partial provenance locator must fail closed.
  if (
    profile.historyCapabilities?.forkAcrossCwd !== true &&
    provenanceFields.every((value) => value === undefined)
  ) {
    if (
      locator.boundCwd !== undefined &&
      (typeof locator.boundCwd !== "string" || !locator.boundCwd)
    )
      throw new CodeBuddyError("protocolError", "Derived Native Session locator is incomplete");
    return undefined;
  }
  if (
    typeof locator.boundCwd !== "string" ||
    !locator.boundCwd ||
    typeof locator.targetProjectSlug !== "string" ||
    !locator.targetProjectSlug ||
    !Number.isSafeInteger(locator.inheritedPrefixRows) ||
    Number(locator.inheritedPrefixRows) < 0 ||
    typeof locator.inheritedPrefixSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(locator.inheritedPrefixSha256) ||
    typeof locator.bindingMarkerId !== "string" ||
    !locator.bindingMarkerId
  )
    throw new CodeBuddyError("protocolError", "Derived Native Session locator is incomplete");
  return {
    boundCwd: locator.boundCwd,
    targetProjectSlug: locator.targetProjectSlug,
    inheritedPrefixRows: Number(locator.inheritedPrefixRows),
    inheritedPrefixSha256: locator.inheritedPrefixSha256,
    bindingMarkerId: locator.bindingMarkerId,
  };
}

const FORK_STRIPPED_PROVIDER_DATA_KEYS = ["goalStatus", "goalSnapshot", "goalScopeId"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Drop per-session goal metadata stripped by CodeBuddy's fork clone when absent on the copy. */
export function normalizeForkProviderData(
  source: Record<string, unknown>,
  copied: Record<string, unknown>,
): { source: Record<string, unknown>; copied: Record<string, unknown> } {
  if (!isPlainRecord(source.providerData) || !isPlainRecord(copied.providerData)) {
    return { source, copied };
  }
  let sourceProviderData: Record<string, unknown> | undefined;
  for (const key of FORK_STRIPPED_PROVIDER_DATA_KEYS) {
    if (key in source.providerData && !(key in copied.providerData)) {
      sourceProviderData ??= { ...source.providerData };
      delete sourceProviderData[key];
    }
  }
  return {
    source: sourceProviderData ? { ...source, providerData: sourceProviderData } : source,
    copied,
  };
}

/**
 * Compare a source row against a native `--fork-session` copy.
 * Native `--fork-session` preserves message IDs, parent links, and content while stripping
 * `sessionId` and per-session goal metadata.
 */
export function sameInheritedCopyRow(
  source: Record<string, unknown>,
  copied: Record<string, unknown>,
  targetSessionId?: string,
): boolean {
  const copiedSessionId = copied.sessionId;
  if (
    copiedSessionId !== undefined &&
    copiedSessionId !== source.sessionId &&
    (targetSessionId === undefined || copiedSessionId !== targetSessionId)
  ) {
    return false;
  }
  const normalized = normalizeForkProviderData(source, copied);
  const left = { ...normalized.source };
  const right = { ...normalized.copied };
  delete left.sessionId;
  delete right.sessionId;
  return isDeepStrictEqual(left, right);
}

export function nativeRowsDigest(rows: readonly Record<string, unknown>[]) {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

export function validateNativeRef(
  ref: NativeSessionRef,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
) {
  if (
    ref.harnessId !== profile.harnessId ||
    ref.formatVersion !== 1 ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u.test(ref.nativeSessionId)
  ) {
    throw new CodeBuddyError(
      "invalidRequest",
      `Invalid ${profile.displayName} Native Session identity`,
    );
  }
}

async function sameCwd(left: string, right: string) {
  const b = await realpath(right);
  const a = await realpath(left).catch((error) => {
    if (["ENOENT", "ENOTDIR"].includes(String(record(error).code)))
      throw new CodeBuddyError(
        "invalidRequest",
        "Native Session historical working directory is unavailable; ownership cannot be verified",
      );
    throw error;
  });
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function matchesAnyHistoricalCwd(value: string, candidates: readonly string[]) {
  const resolved = path.resolve(value);
  for (const candidate of candidates) {
    const other = path.resolve(candidate);
    if (
      process.platform === "win32"
        ? resolved.toLowerCase() === other.toLowerCase()
        : resolved === other
    )
      return true;
    try {
      if (await sameCwd(value, candidate)) return true;
    } catch (error) {
      if (
        !(error instanceof CodeBuddyError) &&
        !["ENOENT", "ENOTDIR"].includes(text(record(error).code))
      )
        throw error;
    }
  }
  return false;
}

export async function codeBuddyNativeHistory(
  cwd: string,
  ref: NativeSessionRef,
  environment: NodeJS.ProcessEnv,
  profileOrVerifiedSource: CodeBuddyRuntimeProfile | string = CODEBUDDY_RUNTIME_PROFILE,
  transaction?: CodeBuddyHistoryTransaction,
): Promise<CodeBuddyHistorySource> {
  const profile =
    typeof profileOrVerifiedSource === "string"
      ? CODEBUDDY_RUNTIME_PROFILE
      : profileOrVerifiedSource;
  const effectiveTransaction =
    typeof profileOrVerifiedSource === "string"
      ? { inheritedContents: profileOrVerifiedSource }
      : transaction;
  return codeBuddyHistory(cwd, ref, environment, false, profile, effectiveTransaction);
}

/** Live child observation may see one final record before CodeBuddy appends its newline. */
export async function codeBuddyLiveNativeHistory(
  cwd: string,
  ref: NativeSessionRef,
  environment: NodeJS.ProcessEnv,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
): Promise<CodeBuddyHistorySource> {
  return codeBuddyHistory(cwd, ref, environment, true, profile);
}

async function codeBuddyHistory(
  cwd: string,
  ref: NativeSessionRef,
  environment: NodeJS.ProcessEnv,
  tolerateIncompleteTail: boolean,
  profile: CodeBuddyRuntimeProfile,
  transaction?: CodeBuddyHistoryTransaction,
) {
  validateNativeRef(ref, profile);
  const configRoot = codeBuddyConfigRoot(environment, profile);
  const root = path.join(configRoot, "projects");
  const slug = codeBuddyProjectSlug(cwd, profile);
  const primary = path.join(root, slug, `${ref.nativeSessionId}.jsonl`);
  const provenance = derivedLocator(ref, profile);
  let candidates: string[] = [];
  try {
    await access(primary);
    candidates = [primary];
  } catch (error) {
    if (record(error).code !== "ENOENT") throw error;
    if (transaction?.requirePrimary || provenance)
      throw new CodeBuddyError("sessionNotFound", "Native Session history was not found");
    const directories = await readdir(root, { withFileTypes: true }).catch((error) => {
      if (record(error).code === "ENOENT") return [];
      throw error;
    });
    for (const directory of directories) {
      if (!directory.isDirectory()) continue;
      const file = path.join(root, directory.name, `${ref.nativeSessionId}.jsonl`);
      try {
        await access(file);
        candidates.push(file);
      } catch (error) {
        if (record(error).code !== "ENOENT") throw error;
      }
    }
  }
  if (candidates.length !== 1)
    throw new CodeBuddyError(
      "sessionNotFound",
      candidates.length
        ? "Ambiguous Native Session history"
        : "Native Session history was not found",
    );
  const file = candidates[0];
  if (!file) throw new CodeBuddyError("sessionNotFound", "Native Session history was not found");
  if (
    profile.historyCapabilities?.fork &&
    !transaction &&
    path.resolve(file) !== path.resolve(primary)
  )
    throw new CodeBuddyError(
      "invalidRequest",
      "Native Session is not stored in the requested working directory",
    );
  const source = await readCodeBuddyVersionedText(
      file,
      64_000_000,
      "Native history exceeds the supported 64 MB snapshot size",
    ),
    parsed = parseJsonl(source.contents, tolerateIncompleteTail);
  const checkedDirectories = new Set<string>();
  const inheritedRows = new Map<string, Record<string, unknown>[]>();
  for (const row of transaction?.inheritedContents
    ? parseRows(transaction.inheritedContents)
    : []) {
    const id = text(row.id);
    const candidates = inheritedRows.get(id) ?? [];
    candidates.push(row);
    inheritedRows.set(id, candidates);
  }
  const inherited = (row: Record<string, unknown>) =>
    inheritedRows
      .get(text(row.id))
      ?.some((candidate) => sameInheritedCopyRow(candidate, row, ref.nativeSessionId)) === true;
  if (transaction) {
    for (const row of parsed.rows) {
      if (inherited(row)) {
        if (typeof row.cwd === "string") checkedDirectories.add(row.cwd);
        continue;
      }
      if (row.sessionId && row.sessionId !== ref.nativeSessionId)
        throw new CodeBuddyError(
          "protocolError",
          "Native history has a different Session identity",
        );
      if (typeof row.cwd === "string" && !checkedDirectories.has(row.cwd)) {
        const allowed = [cwd, ...(transaction.allowedHistoricalCwds ?? [])];
        if (!(await matchesAnyHistoricalCwd(row.cwd, allowed)))
          throw new CodeBuddyError(
            "invalidRequest",
            "Native Session belongs to a different working directory",
          );
        checkedDirectories.add(row.cwd);
      }
    }
  } else if (provenance) {
    if (
      !(await sameCwd(provenance.boundCwd, cwd)) ||
      provenance.targetProjectSlug !== slug ||
      path.resolve(file) !== path.resolve(primary)
    )
      throw new CodeBuddyError("invalidRequest", "Derived Native Session target binding changed");
    const active = nativeHistoryRows(parsed.contents);
    if (
      provenance.inheritedPrefixRows > active.length ||
      nativeRowsDigest(active.slice(0, provenance.inheritedPrefixRows)) !==
        provenance.inheritedPrefixSha256
    )
      throw new CodeBuddyError(
        "protocolError",
        "Derived Native Session prefix verification failed",
      );
    const marker = parsed.rows.find((row) => text(row.id) === provenance.bindingMarkerId);
    if (
      !marker ||
      marker.sessionId !== ref.nativeSessionId ||
      typeof marker.cwd !== "string" ||
      !(await sameCwd(marker.cwd, cwd))
    )
      throw new CodeBuddyError("protocolError", "Derived Native Session target marker is missing");
    // Inherited prefix rows are pinned by the provenance digest. Only the target
    // workspace is reusable for current child-observer validation.
    checkedDirectories.add(cwd);
    const verifiedSuffixCwds = new Set<string>();
    for (const row of active.slice(provenance.inheritedPrefixRows)) {
      if (row.sessionId && row.sessionId !== ref.nativeSessionId)
        throw new CodeBuddyError(
          "protocolError",
          "Derived Native Session appended foreign history",
        );
      if (typeof row.cwd === "string" && !verifiedSuffixCwds.has(row.cwd)) {
        if (!(await sameCwd(row.cwd, cwd)))
          throw new CodeBuddyError(
            "invalidRequest",
            "Derived Native Session left its target directory",
          );
        verifiedSuffixCwds.add(row.cwd);
      }
    }
  } else {
    const locator = record(ref.locator);
    if (
      locator.codebuddyDerived === 1 &&
      typeof locator.boundCwd === "string" &&
      !(await sameCwd(locator.boundCwd, cwd))
    )
      throw new CodeBuddyError("invalidRequest", "Derived Native Session target binding changed");
    for (const row of parsed.rows) {
      if (row.sessionId && row.sessionId !== ref.nativeSessionId)
        throw new CodeBuddyError(
          "protocolError",
          "Native history has a different Session identity",
        );
      if (typeof row.cwd === "string" && !checkedDirectories.has(row.cwd)) {
        if (!(await sameCwd(row.cwd, cwd)))
          throw new CodeBuddyError(
            "invalidRequest",
            "Native Session belongs to a different working directory",
          );
        checkedDirectories.add(row.cwd);
      }
    }
  }
  return {
    file,
    contents: parsed.contents,
    historicalCwds: [...checkedDirectories],
    reusableVersion: source.reusableVersion,
  };
}

export async function readNativeHistory(
  cwd: string,
  ref: NativeSessionRef,
  environment: NodeJS.ProcessEnv,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
): Promise<string> {
  return (await codeBuddyNativeHistory(cwd, ref, environment, profile)).contents;
}

function parseRows(contents: string, tolerateIncompleteTail = false) {
  return parseJsonl(contents, tolerateIncompleteTail).rows;
}

export function nativeRawHistoryRows(contents: string) {
  return parseRows(contents);
}

function parseJsonl(contents: string, tolerateIncompleteTail: boolean) {
  const lines = contents.split(/\r?\n/u);
  const completeLines: string[] = [],
    rows: Record<string, unknown>[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      rows.push(record(JSON.parse(line)));
      completeLines.push(line);
    } catch {
      if (tolerateIncompleteTail && index === lines.length - 1 && !contents.endsWith("\n"))
        continue;
      throw new CodeBuddyError(
        "protocolError",
        "Native history contains an incomplete or invalid record",
      );
    }
  }
  return {
    rows,
    contents: tolerateIncompleteTail ? completeLines.join("\n") : contents,
  };
}

export const NATIVE_MESSAGE_TYPES = new Set([
  "message",
  "reasoning",
  "function_call",
  "function_call_result",
]);

/** A trailing rewind still needs a live cursor; a later message anchors the branch itself. */
export function pendingNativeHistoryRewind(contents: string) {
  const last = parseRows(contents).findLast(
    (row) => row.type === "resend-fork-notice" || NATIVE_MESSAGE_TYPES.has(text(row.type)),
  );
  return last?.type === "resend-fork-notice"
    ? { forkPointId: text(last.parentId) || null }
    : undefined;
}

/** CodeBuddy's cache-expired automatic compaction writes its summary as a new physical root:
 *  `parentId` is absent while `logicalParentId` points at the last row before it. The row is an
 *  internal compaction record, not a user prompt. */
function isNativeCompactionSummary(row: Record<string, unknown>): boolean {
  const data = record(row.providerData);
  return row.type === "message" && row.role === "user" && data.isCompactInternal === true;
}

/** Follow the current native parent chain, not every branch in the append-only file. */
export function nativeHistoryRows(contents: string) {
  return collectNativeHistoryRows(parseRows(contents), { followCompactionParent: false });
}

/** Display history additionally crosses a cache-expired compaction's logical edge so the
 *  pre-compaction conversation remains readable. Administrative readers keep the physical
 *  chain above so existing derived-session provenance stays valid. Only this read-only
 *  display path tolerates a dangling parent or parent cycle; derivation, provenance checks
 *  and rewind validation keep failing closed on the same input. */
function nativeDisplayHistoryRows(contents: string) {
  return collectNativeHistoryRows(parseRows(contents), {
    followCompactionParent: true,
    tolerateMissingParent: true,
  });
}

function collectNativeHistoryRows(
  parsedRows: Record<string, unknown>[],
  options: { followCompactionParent?: boolean; tolerateMissingParent?: boolean } = {},
) {
  const { followCompactionParent = false, tolerateMissingParent = false } = options;
  const ordered: { id: string; row: Record<string, unknown>; segment: number }[] = [];
  const forkAnchors = new Map<number, string>();
  let leaf = "";
  let segment = 0;
  for (const row of parsedRows) {
    if (row.type === "resend-fork-notice") {
      // The notice records the desired branch, but native load may ignore it.
      // Session opening restores this cursor before allowing a new prompt.
      leaf = text(row.parentId);
      segment++;
      forkAnchors.set(segment, leaf);
      continue;
    }
    if (!NATIVE_MESSAGE_TYPES.has(text(row.type))) continue;
    if (!text(row.id))
      throw new CodeBuddyError("protocolError", "Native message is missing its stable ID");
    ordered.push({ id: text(row.id), row, segment });
    leaf = text(row.id);
  }
  const entries = new Map(ordered.map(({ id, row }) => [id, row]));
  const rowIndex = new Map(ordered.map((entry, index) => [entry.row, index]));
  const chain: Record<string, unknown>[] = [],
    seen = new Set<string>();
  const resumeAboveGap = (cursor: string): string => {
    // Resume only within the same fork segment: rows across a resend-fork-notice belong to
    // a rolled-back branch and must never re-enter the active chain. The candidate also
    // has to root cleanly inside its segment, so a broken sibling branch is not spliced in.
    // An empty chain means the leaf itself is missing — typically a trailing
    // resend-fork-notice whose parent is absent. Use the scan-end segment, not
    // the last physical message, so a rolled-back branch behind that notice is
    // not treated as the active segment.
    const childIndex = chain.length ? rowIndex.get(chain.at(-1)!) : undefined;
    const childSegment = childIndex !== undefined ? ordered[childIndex]!.segment : segment;
    const segmentAnchor = forkAnchors.get(childSegment) ?? "";
    const start = childIndex ?? ordered.length - 1;
    const segmentOf = new Map(ordered.map((entry) => [entry.id, entry.segment]));
    for (let i = start; i >= 0; i--) {
      const candidate = ordered[i];
      if (!candidate || candidate.segment !== childSegment) break;
      if (candidate.id === cursor || seen.has(candidate.id) || !entries.has(candidate.id)) continue;
      let probe: string | undefined = candidate.id;
      const probed = new Set<string>();
      while (probe && !probed.has(probe)) {
        probed.add(probe);
        const parentRow = entries.get(probe);
        if (!parentRow) {
          probe = undefined;
          break;
        }
        let parentId = text(parentRow.parentId);
        if (!parentId && followCompactionParent && isNativeCompactionSummary(parentRow))
          parentId = text(parentRow.logicalParentId);
        if (parentId) {
          // A rewind branch legitimately roots at this segment's fork anchor in an earlier
          // segment; reaching it means the candidate chain is legal, not cross-segment pollution.
          if (parentId === segmentAnchor) break;
          if (segmentOf.get(parentId) !== candidate.segment) {
            probe = undefined;
            break;
          }
        }
        probe = parentId;
      }
      if (probe !== undefined) return candidate.id;
    }
    // Nothing roots cleanly inside the current segment: the fork notice re-anchored the
    // active branch, so resuming from its parent is the one boundary crossing that is safe.
    if (
      segmentAnchor &&
      entries.has(segmentAnchor) &&
      segmentAnchor !== cursor &&
      !seen.has(segmentAnchor)
    )
      return segmentAnchor;
    return "";
  };
  let cursor = leaf;
  while (cursor) {
    const row = entries.get(cursor);
    if (!row) {
      if (!tolerateMissingParent)
        throw new CodeBuddyError("protocolError", "Native history parent is missing");
      cursor = resumeAboveGap(cursor);
      continue;
    }
    if (seen.has(cursor)) {
      // Tolerant display/usage reads recover above the repeated node within the same segment,
      // just like a missing parent, so a legacy self-parent row never amputates earlier history.
      // Strict derivation, provenance and rewind reads keep failing closed.
      if (!tolerateMissingParent)
        throw new CodeBuddyError("protocolError", "Native history contains a parent cycle");
      cursor = resumeAboveGap(cursor);
      continue;
    }
    seen.add(cursor);
    chain.push(row);
    cursor = text(row.parentId);
    if (!cursor && followCompactionParent && isNativeCompactionSummary(row)) {
      cursor = text(row.logicalParentId);
      // A missing compaction logical parent ends the walk; never jump across fork
      // boundaries to physically adjacent rows.
      if (cursor && !entries.has(cursor)) {
        if (!tolerateMissingParent)
          throw new CodeBuddyError("protocolError", "Native compaction parent is missing");
        cursor = "";
      }
    }
  }
  return chain.reverse();
}

export function snapshotFromHistory(
  contents: string,
  ref: NativeSessionRef,
  cwd: string,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
  options: { includeCompactionHistory?: boolean } = {},
): HostThreadSnapshot {
  const supportsNativeCommands = nativeCommandsEnabled(profile);
  const supportsFork = capabilitiesForProfile(profile).history.fork;
  const turns: HostTurnSnapshot[] = [];
  let current: HostTurnSnapshot | undefined;
  const tools = new Map<string, HostItemSnapshot>();
  // CodeBuddy persists a Tool call and its result from separate writers, so a call that
  // is refused before it runs can land its result first. Hold such a result until its
  // call arrives instead of failing the whole read.
  const earlyResults = new Map<string, Record<string, unknown>>();
  const applyResult = (snapshot: HostItemSnapshot, row: Record<string, unknown>) => {
    snapshot.outcome = toolOutcome(row.status, profile);
    if (snapshot.item.type === "subagentDelegation") {
      const childId = codeBuddyChildId(row);
      snapshot.item.subagents = snapshot.item.subagents.map((child) => ({
        ...child,
        ...(childId ? { subagentId: childId, nativeSubagentId: childId } : {}),
        status:
          snapshot.outcome.status === "failed"
            ? "failed"
            : child.background
              ? "interrupted"
              : "completed",
        resultSummary: child.background
          ? "Live background observation is unavailable after reload"
          : contentText(row.output).slice(0, 2000),
      }));
    }
    if (snapshot.item.type === "toolExecution") snapshot.item.output = toolOutput(row.output);
    if (snapshot.item.type === "commandExecution") {
      const output = toolOutput(row.output);
      snapshot.item.output = contentText(output.content);
      snapshot.item.outputTruncated = Boolean(output.truncated);
    }
  };
  const includeCompactionHistory = options.includeCompactionHistory !== false;
  const history = includeCompactionHistory
    ? nativeDisplayHistoryRows(contents)
    : nativeHistoryRows(contents);
  // Only manual compaction creates a command Turn. Native automatic compaction
  // also has an internal user prompt, which must not split the current user Turn.
  const manualCompactions = new Set<string>();
  let compactUser: string | undefined;
  if (supportsNativeCommands)
    for (const row of history) {
      const data = record(row.providerData);
      if (row.type === "message" && row.role === "user")
        compactUser = data.agent === "compact" ? text(row.id) : undefined;
      if (compactUser && row.role === "assistant" && data.compactType === "user-command")
        manualCompactions.add(compactUser);
    }
  for (const row of history) {
    const data = record(row.providerData);
    const body = contentText(row.content);
    const localCommand =
      supportsNativeCommands && data.skipRun === true
        ? /^<command-name>([^<]+)<\/command-name>(?:\s*<command-args>([\s\S]*)<\/command-args>)?$/u.exec(
            body,
          )
        : null;
    const localOutput =
      supportsNativeCommands && data.skipRun === true
        ? /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/u.exec(body)
        : null;
    if (localOutput) {
      if (current) {
        current.items.push({
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse(`agentMessage-${text(row.id)}`),
            text: localOutput[1] ?? "",
          },
          outcome: { status: "succeeded" },
        });
        current.outcome = { status: "succeeded" };
      }
      continue;
    }
    if (
      supportsNativeCommands &&
      data.skipRun === true &&
      body.startsWith('<system-reminder data-role="command-caveat">')
    )
      continue;
    if (
      supportsNativeCommands &&
      row.type === "message" &&
      row.role === "user" &&
      data.agent === "compact" &&
      !manualCompactions.has(text(row.id))
    )
      continue;
    // Native notifications can include instructions after the XML. The same text
    // pasted by a user is still a prompt, so rely on the native interaction type.
    const notification = data.__codebuddyInteractionType === "notification";
    // Real user steer messages stay on the active Turn with its pending Tools.
    if (
      row.type === "message" &&
      row.role === "user" &&
      data.startsNewUserRequest === false &&
      !localCommand &&
      data.agent !== "compact" &&
      !isNativeCompactionSummary(row)
    ) {
      const contextOnly =
        body.trim().length > 0 &&
        body
          .replace(
            /<system-reminder\b[^>]*\sdata-role=(["'])user-context\1[^>]*>[\s\S]*?<\/system-reminder>/gu,
            "",
          )
          .trim().length === 0;
      if (notification || data.isMeta === true || contextOnly) {
        continue;
      }
      if (current) {
        if (body) current.input.push({ type: "text", text: body });
        continue;
      }
    }
    // A cache-expired automatic compaction persists its summary as an internal user row.
    // It is not a user prompt: keep it inside the Turn it compacted and project the
    // native evidence as a compaction Item instead of a raw <cb_summary> message.
    if (includeCompactionHistory && isNativeCompactionSummary(row)) {
      if (supportsNativeCommands && current) {
        const outcome: HostItemSnapshot["outcome"] =
          data.isCompacted === true
            ? { status: "succeeded" }
            : {
                status: "failed",
                error: nativeError(
                  new CodeBuddyError("nativeFailure", "Native compaction did not complete"),
                  profile,
                ),
              };
        current.items.push({
          item: {
            type: "contextCompaction",
            itemId: hostItemIdSchema.parse(`compact-${text(row.id)}`),
          },
          outcome,
        });
      }
      continue;
    }
    if (row.type === "message" && row.role === "user") {
      const prompt =
        supportsNativeCommands && data.agent === "compact"
          ? "/compact"
          : localCommand
            ? `${localCommand[1]}${localCommand[2] ? ` ${localCommand[2]}` : ""}`
            : body;
      current = {
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId: profile.harnessId,
          nativeSessionId: ref.nativeSessionId,
          nativeTurnKey: row.id,
          formatVersion: 1,
        }),
        input: notification ? [] : [{ type: "text", text: prompt }],
        items: [],
        outcome: { status: "unknown", reason: "Native terminal outcome was not recorded" },
        ...(typeof row.timestamp === "number" ? { startedAtMs: row.timestamp } : {}),
      };
      turns.push(current);
      tools.clear();
      earlyResults.clear();
      continue;
    }
    if (!current) continue;
    if (supportsNativeCommands && (data.agent === "compact" || data.isCompactInternal === true)) {
      if (row.role === "assistant") {
        const outcome: HostItemSnapshot["outcome"] =
          row.status === "completed" && data.isCompacted === true
            ? { status: "succeeded" }
            : row.status === "cancelled" || row.status === "interrupted"
              ? { status: "cancelled" }
              : {
                  status: "failed",
                  error: nativeError(
                    new CodeBuddyError("nativeFailure", "Native compaction did not complete"),
                    profile,
                  ),
                };
        current.items.push({
          item: {
            type: "contextCompaction",
            itemId: hostItemIdSchema.parse(`compact-${text(row.id)}`),
          },
          outcome,
        });
        if (data.compactType === "user-command") current.outcome = outcome;
      }
      continue;
    }
    const model = text(record(row.providerData).model);
    if (model) current.model = modelRef(model);
    if ((row.type === "message" && row.role === "assistant") || row.type === "reasoning") {
      const type = row.type === "reasoning" ? "reasoning" : "agentMessage";
      const body = contentText(row.content) || contentText(row.rawContent);
      if (body)
        current.items.push({
          item: { type, itemId: hostItemIdSchema.parse(`${type}-${text(row.id)}`), text: body },
          outcome: { status: "succeeded" },
        });
      if (row.role === "assistant" && row.status === "completed") {
        current.outcome = { status: "succeeded" };
        if (typeof row.timestamp === "number") current.completedAtMs = row.timestamp;
      }
    } else if (row.type === "function_call") {
      // Aborted streams can persist discarded argument fragments. Keep their parent-chain
      // nodes, but do not parse or render them as Tools that actually started.
      if (row.status === "incomplete" && data.isPartialAborted === true && data.discard === true)
        continue;
      let input: unknown = row.arguments;
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {
          throw new CodeBuddyError("protocolError", "Invalid native Tool arguments");
        }
      }
      const callId = text(row.callId);
      const snapshot = {
        item:
          row.name === "Agent"
            ? codeBuddyDelegation(callId, input, "running", undefined, profile.displayName)
            : toolItem(callId, text(row.name), input, typeof row.cwd === "string" ? row.cwd : cwd),
        outcome: toolOutcome("unknown", profile),
      };
      tools.set(callId, snapshot);
      current.items.push(snapshot);
      current.outcome = { status: "unknown", reason: "Native Tool has not completed" };
      const early = earlyResults.get(callId);
      if (early) {
        earlyResults.delete(callId);
        applyResult(snapshot, early);
      }
    } else if (row.type === "function_call_result") {
      // A result may precede its call: a Tool refused before it runs records its result
      // without waiting for the call row. A result whose call never appears cannot be
      // attributed to a renderable Tool, so it is dropped rather than failing the read.
      const callId = text(row.callId);
      const snapshot = tools.get(callId);
      if (snapshot) applyResult(snapshot, row);
      else earlyResults.set(callId, row);
    }
  }
  if (supportsFork)
    for (const turn of turns)
      turn.checkpoint = nativeCheckpointRefSchema.parse({
        harnessId: profile.harnessId,
        nativeSessionId: ref.nativeSessionId,
        checkpointId: turn.nativeTurnRef.nativeTurnKey,
        formatVersion: 1,
      });
  return { turns };
}

/** Persisted compaction Items directly attributable to one Native Turn: its own body (excluding
 *  any trailing pre-message compaction on a later Turn's parent edge) plus any pre-message
 *  compaction directly on this Turn's parent edge. */
export function compactionEvidenceForTurn(
  contents: string,
  snapshot: HostThreadSnapshot,
  turnKey: string,
  beforeItems: ReadonlySet<string>,
  profile: CodeBuddyRuntimeProfile = CODEBUDDY_RUNTIME_PROFILE,
): HostItemSnapshot[] {
  if (!nativeCommandsEnabled(profile)) return [];
  const turnIndex = snapshot.turns.findIndex(
    (turn) => turn.nativeTurnRef.nativeTurnKey === turnKey,
  );
  if (turnIndex < 0) return [];
  const history = nativeDisplayHistoryRows(contents);
  const start = history.findIndex(
    (row) => row.type === "message" && row.role === "user" && text(row.id) === turnKey,
  );
  if (start < 0) return [];
  const turnKeys = new Set(snapshot.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey));
  const attributable = new Set<string>();
  for (let index = start - 1; index >= 0; index -= 1) {
    const row = history[index];
    if (!row || !isNativeCompactionSummary(row)) break;
    attributable.add(`compact-${text(row.id)}`);
  }
  let nextTurn = history.length;
  for (let index = start + 1; index < history.length; index += 1) {
    const row = history[index];
    if (row?.type === "message" && row.role === "user" && turnKeys.has(text(row.id))) {
      nextTurn = index;
      break;
    }
  }
  let bodyEnd = nextTurn - 1;
  if (nextTurn < history.length) {
    while (bodyEnd > start && isNativeCompactionSummary(history[bodyEnd] ?? {})) bodyEnd -= 1;
  }
  for (let index = start + 1; index <= bodyEnd; index += 1) {
    const row = history[index];
    if (!row) continue;
    const data = record(row.providerData);
    if (
      isNativeCompactionSummary(row) ||
      (row.role === "assistant" && (data.agent === "compact" || data.isCompactInternal === true))
    ) {
      attributable.add(`compact-${text(row.id)}`);
    }
  }
  const candidates = [
    ...(turnIndex > 0 ? (snapshot.turns[turnIndex - 1]?.items ?? []) : []),
    ...(snapshot.turns[turnIndex]?.items ?? []),
  ];
  return candidates.filter(
    ({ item }) =>
      item.type === "contextCompaction" &&
      !beforeItems.has(item.itemId) &&
      attributable.has(item.itemId),
  );
}

/** One Usage entry per model request; duplicated tool rows do not multiply spend. */
function usageCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Host usage metering for CodeBuddy and WorkBuddy. Each `providerData.messageId` across all
 * native branches is one model request; its rows share one OpenAI-compatible `rawUsage`. Verified against
 * local CodeBuddy history (deepseek-v4.1-flash, hy4-preview-f): `prompt_tokens` includes cached
 * input and cache writes (= `prompt_cache_hit_tokens` + `prompt_cache_miss_tokens` +
 * `prompt_cache_write_tokens` on all 368 local CodeBuddy and WorkBuddy rows), cached input is
 * `prompt_tokens_details.cached_tokens` (equal to `prompt_cache_hit_tokens`), and
 * `completion_tokens` includes `completion_thinking_tokens`. The Anthropic-style
 * `cache_read_input_tokens` and `cache_creation_input_tokens` were always zero; a request that
 * reports either has unverified semantics and is left unmetered rather than guessed. Subagent
 * requests belong to their own transcripts.
 */
export function historyUsageRequests(
  contents: string,
  historical: boolean,
): { requests: HostUsageRequest[]; complete: boolean } {
  const usages = new Map<string, Record<string, unknown>>();
  // Transcript display follows the active branch; metering must also replay older requests
  // already counted while this Session was open, or reopening would silently reduce its cost.
  for (const row of nativeRawHistoryRows(contents)) {
    if (!NATIVE_MESSAGE_TYPES.has(text(row.type))) continue;
    const data = record(row.providerData);
    if (data.isSubAgent === true || !Object.keys(record(data.rawUsage)).length) continue;
    if (text(data.messageId)) usages.set(text(data.messageId), data);
  }
  const requests: HostUsageRequest[] = [];
  let complete = true;
  for (const [requestId, data] of usages) {
    const request = providerUsageRequest(requestId, data, historical);
    if (request) requests.push(request);
    else complete = false;
  }
  return { requests, complete };
}

/** The request one native message's `providerData` describes, or null when not verifiable. */
export function providerUsageRequest(
  requestId: string,
  data: Record<string, unknown>,
  historical: boolean,
): HostUsageRequest | null {
  const usage = record(data.rawUsage);
  const model = text(data.model) || text(data.requestModelId);
  const input = usageCount(usage.prompt_tokens);
  const output = usageCount(usage.completion_tokens);
  const cached = usageCount(record(usage.prompt_tokens_details).cached_tokens ?? 0);
  const written = usageCount(usage.prompt_cache_write_tokens ?? 0);
  const thinking = usageCount(usage.completion_thinking_tokens);
  const unverifiedCache = [usage.cache_read_input_tokens, usage.cache_creation_input_tokens].some(
    (value) => value !== undefined && value !== 0,
  );
  if (
    !model ||
    input === null ||
    output === null ||
    cached === null ||
    written === null ||
    unverifiedCache
  ) {
    return null;
  }
  try {
    return parseHostUsageRequest({
      requestId,
      ...(historical ? { historical: true } : {}),
      model,
      inputTokens: input,
      cachedInputTokens: cached,
      cacheWriteInputTokens: written,
      outputTokens: output,
      ...(thinking !== null && thinking <= output ? { reasoningOutputTokens: thinking } : {}),
    });
  } catch {
    return null;
  }
}

function roundCredit(value: number): number {
  return Math.round(100 * value) / 100;
}

/** Session credits follow the native CLI's `collectRequestCreditsFromHistory` identity: model
 *  usage dedupes per requestId + messageId (so a `model-usage` mirror never double counts),
 *  while `credit-usage` rows (team members, generation tools) dedupe per requestId + stageId.
 *  Like native `selectCreditHistory`, off-tree `model-usage`/`credit-usage` rows attach only when
 *  their immediate `parentId` is on the active branch. Rows without a numeric credit (for example
 *  BYOK calls billed by the user's own key) are skipped rather than hiding recorded credits. */
function historyTotalCredits(
  parsedRows: Record<string, unknown>[],
  activeRows: Record<string, unknown>[],
): number | undefined {
  const activeIds = new Set(
    activeRows.map((row) => row.id).filter((id): id is string => typeof id === "string"),
  );
  const rows = [
    ...activeRows,
    ...parsedRows.filter(
      (row) =>
        (row.type === "model-usage" || row.type === "credit-usage") &&
        typeof row.parentId === "string" &&
        activeIds.has(row.parentId),
    ),
  ];
  const entries = new Map<string, { requestId: string; credit: number }>();
  rows.forEach((row, index) => {
    const data = record(row.providerData);
    const isCreditUsage = row.type === "credit-usage";
    const credit = isCreditUsage ? data.credit : record(data.rawUsage).credit;
    const requestId =
      data.conversationRequestId ??
      data.requestId ??
      // Native rows meter by `messageId` above; rows from older writers or synthetic clients
      // may carry `rawUsage.credit` without a conversationRequestId. Team `credit-usage` rows
      // still require a native request ID so unrelated stages never pool together.
      (isCreditUsage ? undefined : data.messageId);
    if (
      typeof requestId !== "string" ||
      !requestId ||
      typeof credit !== "number" ||
      !Number.isFinite(credit) ||
      credit < 0
    )
      return;
    const unit = isCreditUsage
      ? `stage:${typeof data.stageId === "string" ? data.stageId : `#${index}`}`
      : `message:${typeof data.messageId === "string" ? data.messageId : `#${index}`}`;
    entries.set(`${requestId}\n${unit}`, { requestId, credit });
  });
  if (!entries.size) return undefined;
  const perRequest = new Map<string, number>();
  for (const { requestId, credit } of entries.values())
    perRequest.set(requestId, roundCredit((perRequest.get(requestId) ?? 0) + credit));
  return roundCredit([...perRequest.values()].reduce((sum, value) => sum + value, 0));
}

export function historyUsage(contents: string): HostUsage | null {
  const parsedRows = parseRows(contents);
  // Usage accounting rides the same tolerant display read as `snapshotFromHistory`: opening a
  // session or continuing a conversation must not fail because the history has a broken parent
  // link or parent cycle. Strict `nativeHistoryRows()` stays for derivation, provenance and rewind.
  const activeRows = collectNativeHistoryRows(parsedRows, {
    followCompactionParent: true,
    tolerateMissingParent: true,
  });
  const requests = new Map<string, Record<string, unknown>>();
  for (const row of activeRows) {
    const data = record(row.providerData),
      usage = record(data.rawUsage);
    if (Object.keys(usage).length && text(data.messageId))
      requests.set(text(data.messageId), usage);
  }
  const result: HostUsage = {};
  if (requests.size) {
    // Cache fields as verified in `historyUsageRequests`: cached input is
    // `prompt_tokens_details.cached_tokens` and writes are `prompt_cache_write_tokens`; the
    // Anthropic-style `cache_read_input_tokens` stayed zero even for cached DeepSeek requests.
    const fields = {
      inputTokens: (usage: Record<string, unknown>) => usage.prompt_tokens,
      outputTokens: (usage: Record<string, unknown>) => usage.completion_tokens,
      totalTokens: (usage: Record<string, unknown>) => usage.total_tokens,
      cachedInputTokens: (usage: Record<string, unknown>) =>
        record(usage.prompt_tokens_details).cached_tokens,
      cacheWriteInputTokens: (usage: Record<string, unknown>) => usage.prompt_cache_write_tokens,
      reasoningOutputTokens: (usage: Record<string, unknown>) => usage.completion_thinking_tokens,
    } as const;
    const latest = [...requests.values()].at(-1);
    const input = usageCount(latest?.prompt_tokens);
    const cached = usageCount(record(latest?.prompt_tokens_details).cached_tokens);
    if (input !== null && input > 0 && cached !== null && cached <= input)
      result.cacheHitRatePercent = (cached / input) * 100;
    for (const [host, native] of Object.entries(fields)) {
      const values = [...requests.values()].map((usage) => native(usage));
      if (
        values.every(
          (value): value is number =>
            typeof value === "number" && Number.isFinite(value) && value >= 0,
        )
      ) {
        result[host as keyof typeof fields] = values.reduce((sum, value) => sum + value, 0);
      }
    }
  }
  const totalCredits = historyTotalCredits(parsedRows, activeRows);
  if (totalCredits !== undefined) result.totalCredits = totalCredits;
  return Object.keys(result).length ? result : null;
}

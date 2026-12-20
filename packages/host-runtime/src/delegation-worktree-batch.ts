import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { DelegationStatus } from "@codexhost/mapping-store";
import {
  hostThreadIdSchema,
  overlappingWorktreeOwners,
  WORKTREE_CHILD_EXECUTION,
  type WorktreeLaunchParams,
  type WorktreeLaunchResult,
  type WorktreePreviewParams,
  type WorktreePreviewResult,
} from "@codexhost/shared-contracts";

import { delegationWorktreeTarget, readGit } from "./delegation-worktree.js";
import {
  createWorktreeBatchManifest,
  readWorktreeBatchManifest,
  saveWorktreeBatchOutcomes,
  worktreeBatchIdentity,
  type WorktreeBatchManifest,
} from "./delegation-worktree-batch-store.js";
import {
  DelegationControlError,
  type DelegationStartInput,
  type DelegationStartResult,
} from "./delegation-types.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import { taskDigest } from "./harness-delegation-coordinator.js";

type Issue = WorktreePreviewResult["targets"][number]["issues"][number];
type LaunchRow = Extract<WorktreeLaunchResult, { status: "result" }>["targets"][number];
type DraftTarget = WorktreePreviewParams["targets"][number];

/** A persisted delegation recorded under a request ID. */
export interface RecordedWorktreeChild {
  status: DelegationStatus;
  threadId: string;
  parentThreadId: string;
  harnessId: string;
  taskDigest: string;
}

export interface WorktreeBatchDependencies {
  environment(): NodeJS.ProcessEnv;
  /** Local workspace of an existing parent Thread, resolved by the Host and never by the client. */
  parentCwd(parentThreadId: string): Promise<string | undefined>;
  /** Execution Host of the parent when it does not run on this machine (e.g. Desktop SSH). */
  executionHostId(parentThreadId: string): string | undefined;
  /** The Host's normal delegation start; it creates the worktree itself. */
  start(input: DelegationStartInput): Promise<DelegationStartResult>;
  /** The durable delegation already recorded for this request ID, if any. */
  findRequest(requestId: string): Promise<RecordedWorktreeChild | null>;
}

interface Source {
  readonly root: string;
  readonly base: string;
}

function unsupported(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

const DIFFERENT_LAUNCH = "This request ID was already used for a different launch";

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Read-only state of a planned checkout folder. `occupied`: something is already there, including
 * a dangling link. `unavailable`: it cannot be created, because the nearest existing ancestor is
 * not a directory (e.g. an ordinary file where a folder is needed) or could not be inspected.
 */
async function destinationState(target: string): Promise<"free" | "occupied" | "unavailable"> {
  try {
    await lstat(target);
    return "occupied";
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return "unavailable";
  }
  let current = path.dirname(target);
  for (;;) {
    const found = await lstat(current).then(
      () => true,
      (error: unknown) => (errorCode(error) === "ENOENT" ? false : undefined),
    );
    if (found === undefined) return "unavailable";
    if (found) {
      // Follow a link here: a link to a directory can hold the checkout, anything else cannot.
      const directory = await stat(current).then(
        (info) => info.isDirectory(),
        () => false,
      );
      return directory ? "free" : "unavailable";
    }
    const parent = path.dirname(current);
    if (parent === current) return "unavailable";
    current = parent;
  }
}

/** Git refuses `a` beside `a/b`; case-insensitive file systems also conflate `A` and `a`. */
function branchesCollide(left: string, right: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const a = fold ? left.toLowerCase() : left;
  const b = fold ? right.toLowerCase() : right;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Per-child request ID: one launch ID plus the draft's target ID. */
export function worktreeChildRequestId(requestId: string, targetId: string): string {
  return `${requestId}:${targetId}`;
}

/**
 * Read-only isolation preview and confirmed launch for a multi-agent delegation draft. Preview
 * never fetches, initializes, creates folders, probes writes, runs hooks or writes the index.
 */
export class WorktreeBatch {
  readonly #deps: WorktreeBatchDependencies;
  readonly #launches = new Map<
    string,
    { fingerprint: string; result: Promise<WorktreeLaunchResult> }
  >();

  constructor(deps: WorktreeBatchDependencies) {
    this.#deps = deps;
  }

  async preview(params: WorktreePreviewParams): Promise<WorktreePreviewResult> {
    const source = await this.#source(params.parentThreadId);
    return this.#plan(params, source);
  }

  /** Concurrent or repeated calls with one request ID share a single outcome; nothing is retried. */
  launch(params: WorktreeLaunchParams): Promise<WorktreeLaunchResult> {
    const fingerprint = worktreeBatchIdentity(params);
    const existing = this.#launches.get(params.requestId);
    if (existing && existing.fingerprint !== fingerprint)
      return Promise.reject(unsupported(DIFFERENT_LAUNCH));
    // Recovery reads durable progress even if a child is still starting.
    if (params.lookupOnly || params.retireIfMissing) return this.#launch(params, fingerprint);
    if (existing) return existing.result;
    const result = this.#launch(params, fingerprint);
    this.#launches.set(params.requestId, { fingerprint, result });
    // A stale or rejected request dispatched nothing, so the same ID may be confirmed again.
    void result.then(
      (outcome) => {
        if (outcome.status === "stale") this.#launches.delete(params.requestId);
      },
      () => this.#launches.delete(params.requestId),
    );
    return result;
  }

  async #launch(params: WorktreeLaunchParams, identity: string): Promise<WorktreeLaunchResult> {
    const environment = this.#deps.environment();
    // The durable launch record decides first: a recorded launch is never planned or started again.
    const stored = await readWorktreeBatchManifest(environment, params.requestId);
    if (stored.kind === "invalid")
      throw unsupported("This request ID has an unreadable launch record; nothing was started");
    if (stored.kind === "retired") {
      if (stored.identity !== identity) throw unsupported(DIFFERENT_LAUNCH);
      return { status: "retired" };
    }
    if (stored.kind === "found" && stored.manifest.identity !== identity)
      throw unsupported(DIFFERENT_LAUNCH);
    if (params.lookupOnly && stored.kind !== "found") return { status: "stale" };
    const recorded = await Promise.all(
      params.targets.map((target) =>
        this.#deps.findRequest(worktreeChildRequestId(params.requestId, target.id)),
      ),
    );
    if (stored.kind === "found") {
      return this.#replay(params, stored.manifest, recorded);
    }
    // Children without their launch record cannot be attributed to this draft.
    if (recorded.some((child) => child !== null)) throw unsupported(DIFFERENT_LAUNCH);
    if (params.retireIfMissing) {
      // Compete with the original launch for the same exclusive file. If it won,
      // fail closed and let the next status check read its progress.
      await createWorktreeBatchManifest(environment, {
        formatVersion: 1,
        requestId: params.requestId,
        identity,
        retired: true,
      });
      return { status: "retired" };
    }
    const source = await this.#source(params.parentThreadId);
    const preview = await this.#plan(params, source);
    if (preview.revision !== params.revision) return { status: "stale" };
    if (preview.targets.some((target) => target.issues.length > 0))
      throw unsupported("Resolve the preview conflicts before launching");
    const manifest: WorktreeBatchManifest = {
      formatVersion: 1,
      requestId: params.requestId,
      identity,
      root: source.root,
      base: source.base,
      targets: params.targets.map((target) => ({
        id: target.id,
        branch: target.branch,
        path: preview.targets.find((row) => row.id === target.id)!.path,
      })),
    };
    // Persist the identity and original plan before the first side effect.
    try {
      await createWorktreeBatchManifest(environment, manifest);
    } catch (error) {
      throw new DelegationControlError(
        "INTERNAL_ERROR",
        `Cannot record this launch; nothing was started: ${error instanceof Error ? error.message : String(error)}`.slice(
          0,
          512,
        ),
      );
    }
    const rows: LaunchRow[] = [];
    for (const [index, target] of params.targets.entries()) {
      const row = await this.#startOne(params, target, manifest.targets[index]!.path, source);
      rows.push(row);
      manifest.targets[index] = {
        id: row.id,
        branch: row.branch,
        path: row.path,
        outcome: {
          status: row.status,
          retained: row.status === "started" ? true : row.retained,
          message: row.status === "started" ? "" : row.message,
        },
      };
    }
    // Best effort: without outcomes a replay still reports from the durable child records.
    await saveWorktreeBatchOutcomes(environment, manifest).catch(() => undefined);
    return { status: "result", targets: rows };
  }

  /**
   * Report a recorded launch after a lost response or restart. Paths come from the record, never
   * from current settings, and a Thread is only named when its own durable record matches.
   */
  async #replay(
    params: WorktreeLaunchParams,
    manifest: WorktreeBatchManifest,
    recorded: readonly (RecordedWorktreeChild | null)[],
  ): Promise<WorktreeLaunchResult> {
    if (
      manifest.targets.length !== params.targets.length ||
      manifest.targets.some(
        (row, index) =>
          row.id !== params.targets[index]!.id || row.branch !== params.targets[index]!.branch,
      )
    )
      throw unsupported(DIFFERENT_LAUNCH);
    // Verify every record before reporting any, so a reused ID never reveals another launch.
    for (const [index, child] of recorded.entries()) {
      const target = params.targets[index]!;
      if (
        child &&
        (child.parentThreadId !== params.parentThreadId ||
          child.harnessId !== target.harnessId ||
          child.taskDigest !==
            taskDigest(
              { task: target.task, cwd: manifest.targets[index]!.path, model: undefined },
              target.harnessId === "codex" ? "native" : "external",
            ))
      )
        throw unsupported(DIFFERENT_LAUNCH);
    }
    const targets = await Promise.all(
      manifest.targets.map(async (planned, index): Promise<LaunchRow> => {
        const child = recorded[index];
        const row = { id: planned.id, branch: planned.branch, path: planned.path };
        // A durable creating record precedes dispatch. It cannot prove that a turn started.
        if (child && (child.status === "running" || child.status === "completed"))
          return { ...row, status: "started", threadId: hostThreadIdSchema.parse(child.threadId) };
        const present = (await destinationState(row.path)) !== "free";
        // A recorded failure dispatched nothing, and no child record contradicts it.
        if (!child && planned.outcome?.status === "failed")
          return {
            ...row,
            status: "failed",
            retained: planned.outcome.retained || present,
            message: planned.outcome.message || "Start failed",
          };
        return {
          ...row,
          status: "unknown",
          retained: present,
          message: "This launch was already submitted; its outcome for this target is unknown",
        };
      }),
    );
    return { status: "result", targets };
  }

  async #startOne(
    params: WorktreeLaunchParams,
    target: DraftTarget,
    plannedPath: string,
    source: Source,
  ): Promise<LaunchRow> {
    const row = { id: target.id, branch: target.branch, path: plannedPath };
    const failed = (message: string, retained: boolean): LaunchRow => ({
      ...row,
      status: "failed",
      retained,
      message: message.slice(0, 512) || "Start failed",
    });
    // Earlier siblings may have changed the repository; recheck this child's plan before mutation.
    try {
      const head = await readGit(source.root, ["rev-parse", "--verify", "HEAD^{commit}"]);
      const current = await this.#target(source.root, target.branch);
      const state = await destinationState(plannedPath);
      if (state === "unavailable")
        return failed(
          "The destination became unavailable after preview. Nothing was started.",
          false,
        );
      const occupied = state === "occupied";
      if (head !== source.base || current !== plannedPath || occupied)
        return failed(
          occupied
            ? "The destination changed after preview. The existing folder was left untouched."
            : "The repository changed after preview. Nothing was started.",
          occupied,
        );
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error), false);
    }
    try {
      const result = await this.#deps.start({
        parentThreadId: params.parentThreadId,
        harnessId: target.harnessId,
        task: target.task,
        cwd: source.root,
        worktree: target.branch,
        base: source.base,
        requestId: worktreeChildRequestId(params.requestId, target.id),
        // Allocation re-resolves with its write probe; any drift from preview fails before mutation.
        expectedWorktree: { path: plannedPath, root: source.root, base: source.base },
      });
      return {
        ...row,
        path: result.worktree?.path ?? result.cwd ?? plannedPath,
        status: "started",
        threadId: hostThreadIdSchema.parse(result.threadId),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const details = error instanceof DelegationControlError ? error.details : undefined;
      const retainedPath = (details?.worktree as { path?: unknown } | undefined)?.path;
      if (details?.worktreeRetained === true && details.childNotStarted === true) {
        // The checkout exists but was rejected before dispatch; no Thread can have started.
        return {
          ...failed(message, true),
          path: typeof retainedPath === "string" ? retainedPath : plannedPath,
        };
      }
      if (details?.worktreeRetained === true) {
        // The checkout existed when the child was dispatched; its Thread may have started.
        return {
          ...row,
          path: typeof retainedPath === "string" ? retainedPath : plannedPath,
          status: "unknown",
          retained: true,
          message: message.slice(0, 512),
        };
      }
      return failed(message, (await destinationState(plannedPath)) === "occupied");
    }
  }

  async #target(root: string, branch: string): Promise<string> {
    // The first entry is the main working tree, as for a normal worktree start.
    const listed = await readGit(root, ["worktree", "list", "--porcelain", "-z"]);
    const main = listed.split("\0")[0]?.slice("worktree ".length);
    if (!main || !path.isAbsolute(main))
      throw unsupported("Cannot determine the main Git worktree");
    return (await delegationWorktreeTarget(main, branch, this.#deps.environment())).path;
  }

  async #source(parent: string): Promise<Source> {
    if (isSyntheticOrigin(parent))
      throw unsupported("Separate worktrees require an existing local parent Thread");
    const executionHost = this.#deps.executionHostId(parent);
    if (executionHost !== undefined && executionHost !== "local")
      throw unsupported("Separate worktrees are unavailable for remote or SSH Threads");
    const cwd = await this.#deps.parentCwd(parent);
    if (!cwd || !path.isAbsolute(cwd))
      throw unsupported("The parent Thread has no local workspace");
    try {
      const root = await realpath(await readGit(cwd, ["rev-parse", "--show-toplevel"]));
      return { root, base: await readGit(root, ["rev-parse", "--verify", "HEAD^{commit}"]) };
    } catch {
      throw unsupported("The parent workspace is not a Git repository with a commit");
    }
  }

  async #plan(
    params: WorktreePreviewParams,
    { root, base }: Source,
  ): Promise<WorktreePreviewResult> {
    const status = await readGit(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]);
    const branches = (
      await readGit(root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"])
    )
      .split("\n")
      .filter(Boolean);
    const overlaps = new Set(overlappingWorktreeOwners(params.targets));
    const targets: WorktreePreviewResult["targets"] = [];
    for (const target of params.targets) {
      const issues = new Set<Issue>();
      let valid = !target.branch.startsWith("-") && target.branch !== "HEAD";
      if (valid) {
        valid = await readGit(root, ["check-ref-format", `refs/heads/${target.branch}`]).then(
          () => true,
          () => false,
        );
      }
      if (!valid || branches.some((name) => branchesCollide(name, target.branch)))
        issues.add("branch");
      const targetPath = await this.#target(root, target.branch);
      const state = await destinationState(targetPath);
      if (state === "occupied") issues.add("path");
      if (state === "unavailable") issues.add("unavailable");
      if (overlaps.has(target.id)) issues.add("overlap");
      targets.push({ id: target.id, branch: target.branch, path: targetPath, issues: [...issues] });
    }
    for (const [index, row] of targets.entries()) {
      for (const other of targets.slice(index + 1)) {
        if (branchesCollide(row.branch, other.branch)) {
          for (const r of [row, other]) if (!r.issues.includes("branch")) r.issues.push("branch");
        }
        if (row.path.toLowerCase() === other.path.toLowerCase()) {
          for (const r of [row, other]) if (!r.issues.includes("path")) r.issues.push("path");
        }
      }
    }
    const revision = createHash("sha256")
      .update(
        JSON.stringify({
          parent: params.parentThreadId,
          root,
          base,
          status: createHash("sha256").update(status).digest("hex"),
          drafts: params.targets,
          targets,
        }),
      )
      .digest("hex");
    // Children start through ordinary delegation, which opens them unattended with full access
    // and does not inherit the parent's sandbox or approval limits.
    const execution = WORKTREE_CHILD_EXECUTION;
    return { revision, base, cwd: root, dirty: status.length > 0, execution, targets };
  }
}

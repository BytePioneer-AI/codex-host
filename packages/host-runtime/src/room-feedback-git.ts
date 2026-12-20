import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { promisify } from "node:util";
import type { RoomFeedbackSelection } from "@codexhost/shared-contracts";

const run = promisify(execFile);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PATCH_BYTES = 128_000;
const MAX_QUOTE_LENGTH = 4_000;

function gitEnvironment() {
  // Inherited Git variables can redirect repository, index, config and object reads.
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)),
  );
}

// Read only the effective line policies. Keep hooks, filters and other user
// configuration out of the commands that process repository content.
async function linePolicy(root: string, key: "core.autocrlf" | "diff.suppressBlankEmpty"): Promise<string> {
  // Let Git canonicalize its own boolean spellings (valueless entries, integers, yes/on...).
  // core.autocrlf additionally accepts the string "input".
  const type = key === "core.autocrlf" ? "bool-or-str" : "bool";
  const { stdout } = await run(
    "git",
    ["config", `--type=${type}`, "--default", "false", "--get", key],
    {
      cwd: root,
      env: gitEnvironment(),
      windowsHide: true,
      timeout: 3_000,
      maxBuffer: 128,
    },
  );
  const value = stdout.trim().toLowerCase();
  const allowed = type === "bool" ? /^(?:true|false)$/u : /^(?:true|false|input)$/u;
  if (!allowed.test(value)) throw new Error("Invalid Git line policy");
  return key + "=" + value;
}

async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(
    "git",
    [
      "--no-optional-locks",
      "--no-pager",
      "--literal-pathspecs",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.quotepath=false",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "diff.autoRefreshIndex=false",
      ...args,
    ],
    {
      cwd: root,
      windowsHide: true,
      timeout: 3_000,
      maxBuffer: MAX_PATCH_BYTES,
      encoding: "buffer",
      env: {
        ...gitEnvironment(),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
    },
  );
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
}

function safePath(path: string): boolean {
  return (
    path.length <= 512 &&
    !path.startsWith("-") &&
    !/[\\:*?\p{Cc}]/u.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          !/[. ]$/u.test(part) &&
          part.toLowerCase() !== ".git" &&
          !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part),
      )
  );
}

async function matchesHead(root: string, selection: RoomFeedbackSelection): Promise<boolean> {
  const identity = await git(
    root,
    "rev-parse",
    "--show-toplevel",
    "HEAD",
    "--symbolic-full-name",
    "HEAD",
  );
  const [top, sha, branch, end] = identity.split("\n");
  return (
    !!top &&
    normalize(top) === root &&
    sha === selection.headSha &&
    branch === `refs/heads/${selection.branch}` &&
    end === ""
  );
}

async function worktreeFile(root: string, path: string): Promise<"safe" | "missing" | "unsafe"> {
  const target = join(root, path);
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "unsafe";
    if (current === target) {
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return "unsafe";
    } else if (!stat.isDirectory()) return "unsafe";
  }
  return (await realpath(current)) === target ? "safe" : "unsafe";
}

async function trackedFile(root: string, selection: RoomFeedbackSelection): Promise<boolean> {
  const { path, scope } = selection;
  const [tree, index] = await Promise.all([
    git(root, "ls-tree", "-lz", "HEAD", "--", path),
    git(root, "ls-files", "--stage", "-z", "--", path),
  ]);
  if (!tree && !index) return false;
  if (tree) {
    const entry = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t([^\0]+)\0$/u.exec(tree);
    if (!entry || entry[2] !== path || Number(entry[1]) > MAX_FILE_BYTES) return false;
  }
  if (index) {
    const entry = /^100(?:644|755) ([a-f0-9]+) 0\t([^\0]+)\0$/u.exec(index);
    if (!entry || entry[2] !== path) return false;
    const size = Number(await git(root, "cat-file", "-s", entry[1]!));
    if (!Number.isSafeInteger(size) || size > MAX_FILE_BYTES) return false;
  }
  const file = await worktreeFile(root, path);
  if (file === "unsafe" || (!index && file !== "missing")) return false;
  if (!tree || !index || (scope === "head" && file === "missing")) {
    // A path-limited diff hides renames as additions/deletions. Avoid reading unrelated
    // blobs for similarity detection and decline ambiguous pairs.
    const opposite = await git(
      root,
      "diff-index",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      "-z",
      tree ? "--diff-filter=A" : "--diff-filter=D",
      "HEAD",
      "--",
    );
    if (opposite) return false;
    // HEAD also sees deletions that have not been staged.
    if (!tree && scope === "head" && (await git(root, "ls-files", "--deleted", "-z"))) return false;
  }
  return true;
}

function selectedLines(patch: string, selection: RoomFeedbackSelection): string | null {
  const { side, lineStart, lineEnd } = selection;
  const change = side === "old" ? "-" : "+";
  const lines: string[] = [];
  let changed = false;
  let cursor: number | undefined;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (header) {
      if (cursor !== undefined) return null;
      const offset = side === "old" ? 1 : 3;
      const start = Number(header[offset]);
      const count = Number(header[offset + 1] ?? 1);
      if (lineStart >= start && lineEnd < start + count) cursor = start;
      continue;
    }
    // diff.suppressBlankEmpty removes the space prefix from blank context lines.
    if (cursor === undefined || (line !== "" && line[0] !== " " && line[0] !== change)) continue;
    if (cursor >= lineStart) {
      if (/\p{Cc}/u.test(line.replaceAll("\t", ""))) return null;
      changed ||= line[0] === change;
      lines.push(line.slice(1));
    }
    if (cursor === lineEnd) {
      const quote = lines.join("\n");
      return changed && quote.length <= MAX_QUOTE_LENGTH ? quote : null;
    }
    cursor++;
  }
  return null;
}

/** Re-read WebGit's unified patch on both preview and send. Never quote client text. */
export async function verifyFeedbackDiff(
  trustedRoot: string,
  selection: RoomFeedbackSelection,
): Promise<string | null> {
  try {
    const { path, scope, side, lineStart, lineEnd, patch } = selection;
    if (
      !isAbsolute(trustedRoot) ||
      !safePath(path) ||
      !["staged", "unstaged", "head"].includes(scope) ||
      (side !== "old" && side !== "new") ||
      !Number.isSafeInteger(lineStart) ||
      !Number.isSafeInteger(lineEnd) ||
      lineStart < 1 ||
      lineEnd < lineStart ||
      lineEnd - lineStart >= 100 ||
      !patch ||
      Buffer.byteLength(patch) > MAX_PATCH_BYTES
    ) {
      return null;
    }

    const root = await realpath(trustedRoot);
    if (selection.repoRoot !== root || !(await matchesHead(root, selection))) return null;
    if (!(await trackedFile(root, selection))) return null;

    // External clean filters can run during an ordinary worktree diff.
    const attributes = await git(root, "check-attr", "-z", "--all", "--", path);
    if (attributes.split("\0").some((value, i) => i % 3 === 1 && value === "filter")) return null;
    const base = scope === "staged" ? ["--cached", "-M"] : scope === "head" ? ["-M", "HEAD"] : [];
    const [autoCrlf, suppressBlank] = await Promise.all([
      linePolicy(root, "core.autocrlf"),
      linePolicy(root, "diff.suppressBlankEmpty"),
    ]);
    const current = await git(
      root,
      "-c",
      autoCrlf,
      "-c",
      suppressBlank,
      "diff",
      ...base,
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "-U3",
      "--",
      path,
    );
    const normalized = current.replaceAll("\r\n", "\n");
    if (normalized !== patch.replaceAll("\r\n", "\n") || normalized.includes("\0")) return null;
    if (!(await matchesHead(root, selection))) return null;
    return selectedLines(normalized, selection);
  } catch {
    return null;
  }
}

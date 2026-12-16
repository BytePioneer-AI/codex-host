/**
 * Pure patch-header validation and stash-list parsing helpers for `WebGit`.
 */

import { WEB_GIT_ERROR_CODES, type GitStashEntry } from "@codexhost/shared-contracts";
import { RpcError } from "./transport.ts";

const RECORD_SEPARATOR = "\x1e";
const FIELD_SEPARATOR = "\x1f";
const STASH_INDEX_PATTERN = /^stash@\{(\d+)\}$/u;

/** Decode a Git C-quoted path (surrounded by `"..."`) into its raw UTF-8 string. */
function decodeGitQuotedToken(
  raw: string,
): { readonly value: string; readonly endIndex: number } | undefined {
  if (!raw.startsWith('"')) return undefined;
  const bytes: number[] = [];
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') {
      return { value: Buffer.from(bytes).toString("utf8"), endIndex: i + 1 };
    }
    if (ch === "\\") {
      i += 1;
      if (i >= raw.length) return undefined;
      const esc = raw[i]!;
      if (esc >= "0" && esc <= "7") {
        let oct = esc;
        if (i + 1 < raw.length && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") {
          oct += raw[++i]!;
          if (i + 1 < raw.length && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") {
            oct += raw[++i]!;
          }
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
      } else {
        const mapped =
          esc === "n"
            ? 0x0a
            : esc === "r"
              ? 0x0d
              : esc === "t"
                ? 0x09
                : esc === "b"
                  ? 0x08
                  : esc === "f"
                    ? 0x0c
                    : esc === "a"
                      ? 0x07
                      : esc === "v"
                        ? 0x0b
                        : esc === '"'
                          ? 0x22
                          : esc === "\\"
                            ? 0x5c
                            : undefined;
        if (mapped === undefined) return undefined;
        bytes.push(mapped);
      }
      i += 1;
      continue;
    }
    const encoded = Buffer.from(ch, "utf8");
    for (const b of encoded) bytes.push(b);
    i += 1;
  }
  return undefined;
}

function unquoteSingleHeaderPath(raw: string): string | undefined {
  if (raw.startsWith('"')) {
    const decoded = decodeGitQuotedToken(raw);
    if (!decoded) return undefined;
    const trailing = raw.slice(decoded.endIndex);
    // Unified diffs may append `\t<timestamp>` after the path.
    if (trailing.length > 0 && !trailing.startsWith("\t")) return undefined;
    return decoded.value;
  }
  const tabIndex = raw.indexOf("\t");
  return tabIndex === -1 ? raw : raw.slice(0, tabIndex);
}

function parseDiffGitHeaderPaths(rest: string): readonly [string, string] | undefined {
  if (rest.startsWith('"')) {
    const first = decodeGitQuotedToken(rest);
    if (!first) return undefined;
    const afterFirst = rest.slice(first.endIndex);
    if (!afterFirst.startsWith(" ")) return undefined;
    const secondRaw = afterFirst.slice(1);
    if (secondRaw.startsWith('"')) {
      const second = decodeGitQuotedToken(secondRaw);
      if (!second || second.endIndex !== secondRaw.length) return undefined;
      return [first.value, second.value];
    }
    return secondRaw.length > 0 ? [first.value, secondRaw] : undefined;
  }

  if (rest.endsWith('"')) {
    const quoteSplit = rest.indexOf(' "');
    if (quoteSplit !== -1) {
      const first = rest.slice(0, quoteSplit);
      const second = decodeGitQuotedToken(rest.slice(quoteSplit + 1));
      if (first.length > 0 && second && second.endIndex === rest.length - quoteSplit - 1) {
        return [first, second.value];
      }
    }
    return undefined;
  }

  // Fast path: identical old/new path (handles spaces and even paths containing " b/").
  if (rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === " ") {
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      if (left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
        return [left, right];
      }
    }
  }

  const splitIndex = rest.indexOf(" b/");
  if (splitIndex <= 0) return undefined;
  return [rest.slice(0, splitIndex), rest.slice(splitIndex + 1)];
}

function stripRequiredPrefix(rawPath: string, prefix: "a/" | "b/"): string {
  if (!rawPath.startsWith(prefix)) {
    throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid patch file header path.");
  }
  return rawPath.slice(prefix.length);
}

/**
 * Extract all repository-relative file paths referenced by headers in a unified/git patch.
 *
 * Rejects malformed headers, missing `a/`/`b/` prefixes (which could otherwise let `git apply -p1`
 * strip a fake prefix into `.git/` or an absolute path), and patches with no target file headers.
 */
export function extractPatchHeaderPaths(patch: string): readonly string[] {
  const lines = patch.split(/\r?\n/u);
  const paths = new Set<string>();
  let inHunk = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (line.startsWith("diff --git ")) {
      inHunk = false;
      const pair = parseDiffGitHeaderPaths(line.slice("diff --git ".length));
      if (!pair) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid diff --git patch header.");
      }
      paths.add(stripRequiredPrefix(pair[0], "a/"));
      paths.add(stripRequiredPrefix(pair[1], "b/"));
      continue;
    }

    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }

    if (inHunk) {
      // Detect non-git multi-file unified diffs transitioning directly from a hunk to `---`/`+++`/`@@`.
      if (
        line.startsWith("--- ") &&
        lines[i + 1]?.startsWith("+++ ") &&
        lines[i + 2]?.startsWith("@@ ")
      ) {
        inHunk = false;
      } else if (
        line.length > 0 &&
        !line.startsWith(" ") &&
        !line.startsWith("+") &&
        !line.startsWith("-") &&
        !line.startsWith("\\")
      ) {
        inHunk = false;
      } else {
        continue;
      }
    }

    if (line.startsWith("--- ")) {
      const parsed = unquoteSingleHeaderPath(line.slice(4));
      if (parsed === undefined) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid patch source path header.");
      }
      if (parsed !== "/dev/null") {
        paths.add(stripRequiredPrefix(parsed, "a/"));
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const parsed = unquoteSingleHeaderPath(line.slice(4));
      if (parsed === undefined) {
        throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid patch target path header.");
      }
      if (parsed !== "/dev/null") {
        paths.add(stripRequiredPrefix(parsed, "b/"));
      }
      continue;
    }

    for (const prefix of ["rename from ", "rename to ", "copy from ", "copy to "] as const) {
      if (line.startsWith(prefix)) {
        const parsed = unquoteSingleHeaderPath(line.slice(prefix.length));
        if (parsed === undefined) {
          throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid patch rename/copy header.");
        }
        paths.add(parsed);
        break;
      }
    }
  }

  if (paths.size === 0) {
    throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Patch contains no file headers.");
  }

  return [...paths];
}

export function parseStashListOutput(output: string): GitStashEntry[] {
  const rawRecords = output.split(RECORD_SEPARATOR).filter(Boolean);
  const entries: GitStashEntry[] = [];

  for (const record of rawRecords) {
    const fields = record.split(FIELD_SEPARATOR);
    const ref = fields[0]?.trim() ?? "";
    const sha = fields[1]?.trim() ?? "";
    if (!ref || !sha) continue;

    const shortSha = fields[2]?.trim() || sha.slice(0, 7);
    const rawSubject = (fields[3] ?? "").trim();
    const authoredAt = fields[4]?.trim() ?? "";
    const indexMatch = ref.match(STASH_INDEX_PATTERN);
    const index = indexMatch ? Number.parseInt(indexMatch[1]!, 10) : entries.length;

    let branch: string | undefined;
    let message = rawSubject;
    const subjectMatch = rawSubject.match(/^(WIP on|On) ([^:]+): (.*)$/su);
    if (subjectMatch) {
      const prefix = subjectMatch[1];
      const rawBranch = subjectMatch[2]?.trim() ?? "";
      const rest = subjectMatch[3]?.trim() ?? "";
      if (rawBranch && rawBranch !== "(no branch)") {
        branch = rawBranch;
      }
      if (prefix === "WIP on") {
        message = rest ? `WIP: ${rest}` : rawSubject;
      } else {
        message = rest || rawSubject;
      }
    }

    entries.push({
      ref,
      index,
      sha,
      shortSha,
      message,
      ...(branch === undefined ? {} : { branch }),
      authoredAt,
    });
  }

  return entries;
}

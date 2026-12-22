import { resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";

function trimTrailingSeparator(path: string): string {
  const trimmed = path.replace(/[/\\]+$/u, "");
  if (trimmed === "") return path.startsWith("/") ? "/" : path;
  if (/^[A-Za-z]:$/u.test(trimmed)) return `${trimmed}${path.includes("\\") ? "\\" : "/"}`;
  return trimmed;
}

/**
 * The addressable path of one child entry under a listed directory.
 *
 * Joined with `/` whatever the parent's separators: the Host resolves mixed
 * separators, and the tree only needs a stable key.
 */
export function childPath(parent: string, name: string): string {
  if (parent === ".") return name;
  return `${parent.replace(/[/\\]+$/u, "")}/${name}`;
}

export function filesRoot(
  cwd: string | undefined,
  directory: string | undefined,
  remoteFilesReady: boolean,
): string | undefined {
  if (directory === ".") return cwd ?? directory;
  const resolved =
    directory === undefined
      ? (cwd ?? (remoteFilesReady ? "." : undefined))
      : resolveWorkspacePath(cwd, directory);
  return resolved === undefined ? undefined : trimTrailingSeparator(resolved);
}

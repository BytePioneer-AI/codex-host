/** Host-local calls for an explicit delegation draft. No requests are sent by mention insertion. */
export const WORKTREE_PREVIEW_METHOD = "codexhost/delegation/worktrees/preview";
export const WORKTREE_LAUNCH_METHOD = "codexhost/delegation/worktrees/launch";
export const WORKTREE_BATCH_LIMIT = 8;

/** Compare literal file/directory claims on path boundaries, never by raw string prefix. */
export function overlappingWorktreeOwners(
  targets: readonly { id: string; files: readonly string[] }[],
): string[] {
  const claims: { owner: string; path: string }[] = [];
  const collisions = new Set<string>();
  for (const { id, files } of targets) {
    for (const name of files) {
      const path = name.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
      for (const prior of claims) {
        if (id === prior.owner) continue;
        if (
          path === prior.path ||
          path.startsWith(prior.path + "/") ||
          prior.path.startsWith(path + "/")
        ) {
          collisions.add(prior.owner);
          collisions.add(id);
        }
      }
      claims.push({ owner: id, path });
    }
  }
  return [...collisions];
}

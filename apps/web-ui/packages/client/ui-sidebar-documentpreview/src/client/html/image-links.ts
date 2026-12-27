import type { ClientRemote } from "@deepseek-ai/dsh-api-gateway/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  isAbsoluteWorkspacePath,
  pathPartsOf,
  sessionFileAddress,
} from "@deepseek-ai/dsh-util-workspace-path";
import { imagePath } from "../document/image-path.ts";
import { isRemoteSessionId } from "../edit-state.ts";

export type ImageWatch = Pick<ClientRemote["workspaceFiles"], "changes" | "stat">;

/** The Host follows symlinks before watching. Watch their containing directories for retargets. */
export function watchImageLinks(
  files: ImageWatch,
  session: SessionId,
  documentPath: string,
  references: ReadonlyMap<string, string>,
  signal: AbortSignal,
  changed: () => void,
): void {
  if (isRemoteSessionId(session)) {
    return;
  }
  const directories = new Map<string, Map<string, string>>();
  for (const [path, target] of references) {
    // Match readBytes: baseFile resolves relative dots lexically. Absolute paths keep
    // physical traversal through symlinks, including the directory passed to changes.
    const original = isAbsoluteWorkspacePath(path) ? path : imagePath(documentPath, path);
    if (sessionFileAddress(session, original) === target) {
      continue;
    }
    const { directory } = pathPartsOf(original);
    const links = directories.get(directory) ?? new Map<string, string>();
    links.set(original, target);
    directories.set(directory, links);
  }
  async function follow(directory: string, links: Map<string, string>) {
    // Recheck on ready too, covering a replacement between read and watch setup.
    for await (const _frame of files.changes(session, directory, signal)) {
      for (const [path, target] of links) {
        const result = await files.stat(session, path, signal);
        if (signal.aborted) {
          return;
        }
        if (
          result.ok
            ? sessionFileAddress(session, result.value.absolutePath) !== target
            : result.error.code === "workspace-file/not-found" ||
              result.error.code === "workspace-file/not-regular-file"
        ) {
          changed();
          return;
        }
      }
    }
  }
  for (const [directory, links] of directories) {
    // An unavailable directory watch must not affect the regular target subscription.
    void follow(directory, links).catch(() => undefined);
  }
}

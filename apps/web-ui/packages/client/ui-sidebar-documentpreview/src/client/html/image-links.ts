import type { ClientRemote } from "@deepseek-ai/dsh-api-gateway/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  isAbsoluteWorkspacePath,
  pathPartsOf,
  sessionFileAddress,
} from "@deepseek-ai/dsh-util-workspace-path";
import { imagePath } from "../document/image-path.ts";
import { isRemoteSessionId } from "../edit-state.ts";

export type ImageWatch = Pick<ClientRemote["workspaceFiles"], "changes" | "stat"> &
  Pick<ClientRemote, "$stream">;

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
    let directory = pathPartsOf(original).directory;
    while (directory !== "") {
      if (directory === "/" || /^[A-Za-z]:[\\/]*$/u.test(directory)) {
        break;
      }
      const links = directories.get(directory) ?? new Map<string, string>();
      links.set(original, target);
      directories.set(directory, links);
      const parent = pathPartsOf(directory).directory;
      if (parent === directory) {
        break;
      }
      directory = parent;
    }
  }
  async function follow(directory: string, links: Map<string, string>) {
    const stream = files.$stream({
      name: `HTML image links of ${session}`,
      open: (lifetime) => files.changes(session, directory, lifetime),
      ended: () => new Error(`HTML image link watch ended: ${directory}`),
    });
    const abort = (): void => {
      void stream.dispose();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      for await (const item of stream) {
        if (signal.aborted) {
          return;
        }
        if (item.value.kind === "ready") {
          item.accept();
        }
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
    } finally {
      signal.removeEventListener("abort", abort);
      await stream.dispose();
    }
  }
  for (const [directory, links] of directories) {
    // Link checks are opportunistic; target-file subscriptions remain independent.
    void follow(directory, links).catch(() => undefined);
  }
}

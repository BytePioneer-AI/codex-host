/** Refcounted caller-signal flight & bounded multi-repo status reader for `GitWorkbenchStore`. */
import type { GitApi } from "./git-api.ts";
import type { GitRepoDescriptor, WebGitStatusResult } from "./git-workbench-types.ts";

export interface StatusFlightSlot {
  inFlightStatus: Promise<WebGitStatusResult | undefined> | undefined;
  statusAbort: AbortController | undefined;
  statusFlightCallers: number;
  pendingRefreshDiff: boolean;
}

export function attachStatusFlightCaller(
  slot: StatusFlightSlot,
  request: Promise<WebGitStatusResult | undefined>,
  controller: AbortController,
  signal?: AbortSignal,
): Promise<WebGitStatusResult | undefined> {
  slot.statusFlightCallers += 1;
  if (signal === undefined) {
    return request;
  }
  return new Promise<WebGitStatusResult | undefined>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      if (slot.inFlightStatus === request) {
        slot.statusFlightCallers -= 1;
        if (slot.statusFlightCallers <= 0) {
          slot.inFlightStatus = undefined;
          slot.statusAbort = undefined;
          slot.statusFlightCallers = 0;
          slot.pendingRefreshDiff = false;
          controller.abort(signal.reason);
        }
      }
      resolve(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function abortStatusFlight(slot: StatusFlightSlot): void {
  slot.statusAbort?.abort();
  slot.statusAbort = undefined;
  slot.inFlightStatus = undefined;
  slot.statusFlightCallers = 0;
  slot.pendingRefreshDiff = false;
}

export async function readRepoStatusesBounded(
  api: Pick<GitApi, "status">,
  sessionId: string,
  repos: readonly GitRepoDescriptor[],
  signal: AbortSignal,
): Promise<{
  readonly statusByRepo: Record<string, WebGitStatusResult | undefined>;
  readonly loadingByRepo: Record<string, boolean>;
}> {
  const statusResults = new Array<WebGitStatusResult | undefined>(repos.length);
  let nextIndex = 0;
  const readStatuses = async (): Promise<void> => {
    while (!signal.aborted && nextIndex < repos.length) {
      const index = nextIndex++;
      const repoPath = repos[index]!.repoRoot;
      try {
        statusResults[index] = await api.status({ sessionId, repoPath }, { signal });
      } catch {
        statusResults[index] = undefined;
      }
    }
  };
  await Promise.all([readStatuses(), readStatuses()]);
  const statusByRepo: Record<string, WebGitStatusResult | undefined> = {};
  const loadingByRepo: Record<string, boolean> = {};
  for (const [index, repo] of repos.entries()) {
    const status = statusResults[index];
    if (status) statusByRepo[repo.repoRoot] = status;
    loadingByRepo[repo.repoRoot] = false;
  }
  return { statusByRepo, loadingByRepo };
}

/** Web file discovery uses server-owned workspace identities and DSH's path index. */
import { basename, isAbsolute, join } from "node:path";
import {
  WORKSPACE_CONTENT_SEARCH_METHOD,
  desktopProjectPathKey,
  workspaceContentSearchParamsSchema,
} from "@codexhost/shared-contracts";
import { isRemoteWorkspaceScopeId } from "./remote-peer-workspace-files.ts";
import {
  DEFAULT_CONTENT_SEARCH_MAX_RESULTS,
  searchWorkspaceContent,
} from "./workspace-content-search.ts";
import {
  DEFAULT_FILE_SEARCH_MAX_RESULTS,
  WorkspaceFileSearchCache,
  type FileReferenceCandidate,
} from "./workspace-file-search.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

export type RemoteFileReferencesSearch = (
  sessionId: string,
  query: string,
  signal: AbortSignal,
) => Promise<FileReferenceCandidate[]>;

function normalizeSearchRoots(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return [];
  const items = typeof raw === "string" ? [raw] : raw;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item) continue;
    const key = desktopProjectPathKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function toDisplayAbsolute(root: string, path: string): string {
  const absolute = isAbsolute(path) ? path : join(root, path);
  return absolute.replaceAll("\\", "/");
}

/** Bounded workspace cache shared by local Threads and their drafts, with remote Peer delegation. */
export class WebFileReferences {
  private readonly cache: WorkspaceFileSearchCache;
  private readonly ownsCache: boolean;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly workspace: (sessionId: string) => string | readonly string[] | undefined,
    private remoteSearch?: RemoteFileReferencesSearch,
    cache?: WorkspaceFileSearchCache,
  ) {
    this.cache = cache ?? new WorkspaceFileSearchCache();
    this.ownsCache = cache === undefined;
  }

  setRemoteSearch(search: RemoteFileReferencesSearch | undefined): void {
    this.remoteSearch = search;
  }

  register(rpc: RpcRegistry): void {
    rpc.register("fileReferences/list", async (args, context) => {
      if (typeof args.agentId !== "string" || typeof args.query !== "string")
        throw new RpcError("gateway/bad-request", "A session and file query are required.");
      this.lifetime.signal.throwIfAborted();
      const signal = context.signal
        ? AbortSignal.any([this.lifetime.signal, context.signal])
        : this.lifetime.signal;
      if (isRemoteWorkspaceScopeId(args.agentId)) {
        if (!this.remoteSearch) {
          throw new RpcError(
            "remote/workspace-files-unsupported",
            "Remote workspace file search is unavailable.",
          );
        }
        return this.remoteSearch(args.agentId, args.query, signal);
      }
      const roots = normalizeSearchRoots(this.workspace(args.agentId));
      if (roots.length === 0)
        throw new RpcError("gateway/lookup-not-found", "This session has no local workspace.");
      if (roots.length === 1) {
        return this.cache.list(roots[0]!, args.query, signal);
      }
      return this.listAcrossRoots(roots, args.query, signal);
    });
    rpc.register(WORKSPACE_CONTENT_SEARCH_METHOD, async (args, context) => {
      const raw =
        typeof args.request === "object" && args.request !== null && !Array.isArray(args.request)
          ? args.request
          : args;
      const parsed = workspaceContentSearchParamsSchema.safeParse(raw);
      if (!parsed.success) {
        throw new RpcError(
          "gateway/bad-request",
          "A session and non-empty search query are required.",
        );
      }
      this.lifetime.signal.throwIfAborted();
      const signal = context.signal
        ? AbortSignal.any([this.lifetime.signal, context.signal])
        : this.lifetime.signal;
      if (isRemoteWorkspaceScopeId(parsed.data.sessionId)) {
        throw new RpcError(
          "remote/workspace-files-unsupported",
          "Remote workspace content search is unavailable.",
        );
      }
      const roots = normalizeSearchRoots(this.workspace(parsed.data.sessionId));
      if (roots.length === 0) {
        throw new RpcError("gateway/lookup-not-found", "This session has no local workspace.");
      }
      const searchOptions = {
        ...(parsed.data.maxResults === undefined ? {} : { maxResults: parsed.data.maxResults }),
        ...(parsed.data.caseSensitive === undefined
          ? {}
          : { caseSensitive: parsed.data.caseSensitive }),
        signal,
      };
      if (roots.length === 1) {
        return searchWorkspaceContent(roots[0]!, parsed.data.query, searchOptions);
      }
      const maxResults = parsed.data.maxResults ?? DEFAULT_CONTENT_SEARCH_MAX_RESULTS;
      const matches: Awaited<ReturnType<typeof searchWorkspaceContent>>["matches"] = [];
      let truncated = false;
      let timedOut = false;
      for (const [index, root] of roots.entries()) {
        const remaining = maxResults - matches.length;
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        const partial = await searchWorkspaceContent(root, parsed.data.query, {
          ...searchOptions,
          maxResults: remaining,
        });
        for (const match of partial.matches) {
          matches.push(
            index === 0 ? match : { ...match, path: toDisplayAbsolute(root, match.path) },
          );
        }
        if (partial.truncated) truncated = true;
        if (partial.timedOut) timedOut = true;
      }
      return {
        matches,
        truncated,
        ...(timedOut ? { timedOut: true } : {}),
      };
    });
  }

  private async listAcrossRoots(
    roots: readonly string[],
    rawQuery: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]> {
    const query = rawQuery.replaceAll("\\", "/");
    const slash = query.indexOf("/");
    const prefix = slash > 0 ? query.slice(0, slash) : undefined;
    const remainder = slash > 0 ? query.slice(slash + 1) : undefined;
    const settled = await Promise.all(
      roots.map(async (root, index) => {
        const rootName = basename(root);
        const scopedQuery =
          prefix !== undefined &&
          remainder !== undefined &&
          rootName.toLowerCase() === prefix.toLowerCase()
            ? remainder
            : rawQuery;
        const hits = await this.cache.list(root, scopedQuery, signal).catch((error: unknown) => {
          if (signal.aborted) throw error;
          return [];
        });
        if (index === 0) return hits;
        return hits.map((candidate) => ({
          ...candidate,
          path: toDisplayAbsolute(root, candidate.path),
        }));
      }),
    );
    const merged: FileReferenceCandidate[] = [];
    const seen = new Set<string>();
    // Round-robin across roots so secondary folders remain discoverable under the result cap.
    let cursor = 0;
    while (merged.length < DEFAULT_FILE_SEARCH_MAX_RESULTS) {
      let progressed = false;
      for (const bucket of settled) {
        const candidate = bucket[cursor];
        if (!candidate) continue;
        progressed = true;
        if (seen.has(candidate.path)) continue;
        seen.add(candidate.path);
        merged.push(candidate);
        if (merged.length >= DEFAULT_FILE_SEARCH_MAX_RESULTS) break;
      }
      if (!progressed) break;
      cursor += 1;
    }
    return merged;
  }

  close(): void {
    this.lifetime.abort();
    if (this.ownsCache) this.cache.close();
  }
}

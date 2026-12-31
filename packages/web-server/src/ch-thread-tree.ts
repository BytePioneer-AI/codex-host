import {
  clientThreadTreeSchema,
  THREAD_CATALOG_READ_METHOD,
  type ThreadCatalogReadResult,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { RpcError } from "./transport.ts";

/** Bound only ancestor metadata reads; archive traversal uses the complete Host relationship map. */
export const THREAD_TREE_ANCESTOR_LIMIT = 64;

export class ChThreadTree {
  private archiveHints = new Set<string>();
  private parents: Record<string, string> = {};
  private handoffs: Readonly<Record<string, { sourceThreadId: string; createdAtMs: number }>> = {};
  private continuations = new Map<string, string>();
  constructor(
    private readonly host: Pick<ChHostClient, "request">,
    private readonly includeHandoffs = false,
    private readonly readArchiveHints?: (parents: Record<string, string>) => Set<string>,
    private readonly publishHints?: (ids: ReadonlySet<string>) => void,
  ) {}

  withArchives(ids: Iterable<string>): Set<string> {
    return new Set([...ids, ...this.archiveHints]);
  }

  forgetArchiveHint(id: string): void {
    if (this.archiveHints.delete(id)) this.publishHints?.(this.archiveHints);
  }

  clear(): void {
    this.archiveHints.clear();
    this.publishHints?.(this.archiveHints);
    this.parents = {};
    this.handoffs = {};
    this.continuations.clear();
  }

  forget(id: string): void {
    this.archiveHints.delete(id);
    delete this.parents[id];
    for (const [child, parent] of Object.entries(this.parents)) {
      if (parent === id) {
        this.archiveHints.delete(child);
        delete this.parents[child];
      }
    }
    this.publishHints?.(this.archiveHints);
    if (Object.hasOwn(this.handoffs, id)) {
      this.handoffs = Object.fromEntries(
        Object.entries(this.handoffs).filter(([target]) => target !== id),
      );
      this.indexContinuations();
    }
  }

  async refresh(isCurrent: () => boolean = () => true): Promise<boolean> {
    const method = "codexhost/thread/tree/read";
    let raw: unknown;
    if (this.includeHandoffs) {
      try {
        raw = await this.host.request(method, { includeHandoffs: true });
      } catch (error) {
        const hostCode =
          error instanceof RpcError
            ? (error.details as { hostCode?: unknown } | undefined)?.hostCode
            : undefined;
        if (hostCode !== -32602) throw error;
        raw = await this.host.request(method, {});
      }
    } else {
      raw = await this.host.request(method, {});
    }
    const tree = clientThreadTreeSchema.parse(raw);
    if (!isCurrent()) return false;
    this.parents = tree.parents;
    if (this.readArchiveHints) {
      this.archiveHints = this.readArchiveHints(tree.parents);
      this.publishHints?.(this.archiveHints);
    }
    this.handoffs = tree.handoffs ?? {};
    this.indexContinuations();
    return true;
  }

  private indexContinuations(): void {
    this.continuations = new Map(
      Object.entries(this.handoffs)
        .sort(
          ([leftId, left], [rightId, right]) =>
            left.createdAtMs - right.createdAtMs || leftId.localeCompare(rightId),
        )
        .map(([target, handoff]) => [handoff.sourceThreadId, target]),
    );
  }

  continuation(id: string): string | null {
    const visited = new Set([id]);
    let current = id;
    for (;;) {
      const next = this.continuations.get(current);
      if (next === undefined) return current === id ? null : current;
      if (visited.has(next)) return null;
      visited.add(next);
      current = next;
    }
  }

  parent(id: string): string | null {
    return Object.hasOwn(this.parents, id) ? (this.parents[id] ?? null) : null;
  }

  parentEntries(): ReadonlyArray<readonly [string, string]> {
    return Object.entries(this.parents);
  }

  ancestorsOf(id: string): string[] {
    const ancestors: string[] = [];
    const visited = new Set([id]);
    let current = id;
    for (let depth = 0; depth < THREAD_TREE_ANCESTOR_LIMIT; depth++) {
      const parent = this.parent(current);
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      ancestors.push(parent);
      current = parent;
    }
    return ancestors;
  }

  withAncestors(ids: Iterable<string>): Set<string> {
    const result = new Set(ids);
    for (const seed of [...result]) {
      const visited = new Set([seed]);
      let id = seed;
      for (let depth = 0; depth < THREAD_TREE_ANCESTOR_LIMIT; depth++) {
        const parent = this.parent(id);
        if (!parent || visited.has(parent)) break;
        visited.add(parent);
        result.add(parent);
        id = parent;
      }
    }
    return result;
  }

  async supplement(
    rows: Map<string, ChThread>,
    read: (id: string) => Promise<ChThread>,
  ): Promise<void> {
    const missing = [...this.withAncestors(rows.keys())].filter((id) => !rows.has(id));
    if (missing.length === 0) return;
    let offset = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, missing.length) }, async () => {
        while (offset < missing.length) {
          const id = missing[offset++];
          if (id === undefined || rows.has(id)) continue;
          try {
            rows.set(id, await read(id));
          } catch {
            // A deleted or unconfirmable ancestor leaves its children visible at the top level.
          }
        }
      }),
    );
  }

  private async readArchivedIds(): Promise<ReadonlySet<string>> {
    const ids = new Set<string>();
    const seen = new Set<string>();
    let archived: string | undefined;
    for (;;) {
      const page = await this.host.request<ThreadCatalogReadResult>(THREAD_CATALOG_READ_METHOD, {
        includeArchived: true,
        officialCursor: { live: null, ...(archived === undefined ? {} : { archived }) },
      });
      for (const id of page.archivedThreadIds) ids.add(id);
      const next = page.officialCursor?.archived;
      if (next == null) return ids;
      if (seen.has(next))
        throw new RpcError("host/catalog-invalid", "Host archive cursor did not advance.");
      seen.add(next);
      archived = next;
    }
  }

  async archive(
    id: string,
    archived: boolean,
    archivedIds: ReadonlySet<string>,
    setArchived: (id: string) => Promise<void>,
    extraParents: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    await this.refresh();
    const children = new Map<string, string[]>();
    for (const [child, parent] of Object.entries(this.parents)) {
      const list = children.get(parent) ?? [];
      list.push(child);
      children.set(parent, list);
    }
    // Local Codex Fork lineage sits outside the Host delegation map; a delegation
    // parent stays authoritative when both describe the same child.
    for (const [child, parent] of Object.entries(extraParents)) {
      if (Object.hasOwn(this.parents, child) || child === parent) continue;
      const list = children.get(parent) ?? [];
      list.push(child);
      children.set(parent, list);
    }
    const queue = [id];
    const visited = new Set<string>();
    const failedSessionIds: string[] = [];
    let confirmedArchiveIds: Promise<ReadonlySet<string>> | undefined;
    for (const next of queue) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(...(children.get(next) ?? []));
      if (next !== id && archived && archivedIds.has(next)) continue;
      try {
        if (next !== id && !archived && !archivedIds.has(next)) {
          // Native archive IDs cover only loaded pages; absence needs a complete archive read.
          confirmedArchiveIds ??= this.readArchivedIds();
          if (!(await confirmedArchiveIds).has(next)) continue;
        }
        await setArchived(next);
      } catch (error) {
        if (next === id) throw error;
        failedSessionIds.push(next);
      }
    }
    if (failedSessionIds.length)
      throw new RpcError(
        "session/archive-partial",
        "Some Threads could not be archived or restored.",
        { failedSessionIds },
      );
  }
}

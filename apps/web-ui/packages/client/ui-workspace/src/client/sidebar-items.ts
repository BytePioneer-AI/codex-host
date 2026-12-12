import type {
  WebExtensionSidebarAction,
  WebExtensionSidebarKey,
  WebExtensionStashedItem,
} from "@codexhost/shared-contracts";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";

type Command = {
  readonly title: () => string;
  readonly run: WebExtensionSidebarAction["run"];
};
type Action = Command & {
  readonly key: string;
  readonly kind?: WebExtensionSidebarKey["kind"] | undefined;
  readonly restore?: Command;
};
type Mask = Record<WebExtensionSidebarKey["kind"], Set<string>>;
type Keys = Readonly<Record<WebExtensionSidebarKey["kind"], ReadonlySet<string>>>;

export const emptyMask = (): Mask => ({
  thread: new Set(),
  group: new Set(),
  project: new Set(),
  section: new Set(),
});
export interface StashEntry {
  readonly item: WebExtensionStashedItem;
  readonly edit: Command["run"];
  readonly restore: Command;
}
export interface SidebarItemsSnapshot {
  readonly actions: readonly (Action & { readonly owned?: Keys })[];
  readonly hidden: Keys;
  /** Filters without a reverse action remain in force even when showing the stash. */
  readonly stash?: {
    readonly keys: Keys;
    readonly other: Keys;
    readonly entries: ReadonlyMap<string, StashEntry>;
    readonly error: string;
  };
  readonly only?: {
    readonly recent: ReadonlySet<string>;
    readonly rooms: ReadonlySet<string>;
    readonly unplaced: readonly StashEntry[];
  };
}
const emptyHidden = emptyMask();
const kinds = Object.keys(emptyHidden) as (keyof Mask)[];
export const EMPTY_SIDEBAR_ITEMS: SidebarItemsSnapshot = { actions: [], hidden: emptyHidden };

export function sidebarActionsFor(
  actions: SidebarItemsSnapshot["actions"],
  kind: keyof Mask,
  id: string | undefined,
): readonly Action[] {
  const matching = actions.some((action) => action.kind && action.kind !== kind)
    ? actions.filter((action) => !action.kind || action.kind === kind)
    : actions;
  if (!id || !matching.some((action) => action.owned?.[kind].has(id))) return matching;
  return matching.map((action) =>
    action.restore && action.owned?.[kind].has(id)
      ? { key: action.key, ...action.restore }
      : action,
  );
}

function union(masks: readonly Mask[]): Mask {
  if (masks.length < 2) return masks[0] ?? emptyHidden;
  const result = emptyMask();
  for (const mask of masks)
    for (const kind of kinds) for (const id of mask[kind]) result[kind].add(id);
  return result;
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

type Source = {
  actions: Map<string, Action>;
  mask: Mask | undefined;
  items: readonly WebExtensionStashedItem[];
  error: string;
};

/** Filters belong to a Web extension activation, not to a thread or its Agent. */
export class SidebarItems {
  private readonly sources = new Set<Source>();
  private readonly state = createSnapshotStore<SidebarItemsSnapshot>(EMPTY_SIDEBAR_ITEMS);
  readonly subscribe = this.state.subscribe;
  readonly getSnapshot = this.state.getSnapshot;

  bind(extensionId: string, signal: AbortSignal) {
    const source: Source = { actions: new Map(), mask: undefined, items: [], error: "" };
    const publish = () => {
      if (source.actions.size || source.mask) this.sources.add(source);
      else this.sources.delete(source);
      this.publish();
    };
    signal.addEventListener(
      "abort",
      () => {
        if (this.sources.delete(source)) this.publish();
      },
      { once: true },
    );
    const replace = (
      keys: readonly WebExtensionSidebarKey[],
      items: readonly WebExtensionStashedItem[],
      error: string,
    ) => {
      signal.throwIfAborted();
      const mask = keys.length ? emptyMask() : emptyHidden;
      for (const { kind, id } of keys) {
        if (!Object.hasOwn(mask, kind) || typeof id !== "string" || !id.length)
          throw new TypeError("Sidebar visibility requires a CH item kind and ID");
        mask[kind].add(id);
      }
      const previous = source.mask ?? emptyHidden;
      if (keys.length) {
        for (const kind of kinds)
          if (sameIds(mask[kind], previous[kind])) mask[kind] = previous[kind];
      }
      const unchanged = kinds.every((kind) => mask[kind] === previous[kind]);
      if (unchanged && !items.length && !source.items.length && source.error === error) return;
      if (!unchanged) source.mask = keys.length ? mask : undefined;
      source.items = items;
      source.error = error;
      publish();
    };
    return {
      registerAction: (id: string, { title, run, restore, kind }: Omit<Action, "key">) => {
        signal.throwIfAborted();
        if (
          !id.trim() ||
          !title()?.trim() ||
          typeof run !== "function" ||
          (restore && !restore.title()?.trim())
        ) {
          throw new TypeError(`Invalid sidebar action: ${extensionId}/${id}`);
        }
        if (source.actions.has(id))
          throw new Error(`Duplicate sidebar action: ${extensionId}/${id}`);
        const action = {
          key: `${extensionId}/${id}`,
          kind,
          title,
          run,
          ...(restore && { restore }),
        };
        source.actions.set(id, action);
        publish();
        return () => {
          if (signal.aborted || source.actions.get(id) !== action) return;
          source.actions.delete(id);
          publish();
        };
      },
      setHidden: (keys: readonly WebExtensionSidebarKey[]) => replace(keys, [], ""),
      setStashed: (items: readonly WebExtensionStashedItem[], error = "") => {
        signal.throwIfAborted();
        if (typeof error !== "string") throw new TypeError("Invalid stash sync error");
        const previous = source.items;
        let sameKeys = items.length === previous.length;
        let records: WebExtensionStashedItem[] | undefined;
        for (let i = 0; i < items.length; i++) {
          const { kind, id, title, harnessId, projectTitle, dueAt } = items[i]!;
          const old = previous[i];
          if (!old || old.kind !== kind || old.id !== id) sameKeys = false;
          else if (
            old.title === title &&
            old.harnessId === harnessId &&
            old.projectTitle === projectTitle &&
            old.dueAt === dueAt
          ) {
            records?.push(old);
            continue;
          }
          if (
            typeof title !== "string" ||
            (harnessId !== undefined && typeof harnessId !== "string") ||
            (projectTitle !== undefined && typeof projectTitle !== "string") ||
            (dueAt !== null && (!Number.isSafeInteger(dueAt) || Math.abs(dueAt) > 8.64e15))
          )
            throw new TypeError("Invalid stashed item");
          records ??= previous.slice(0, i);
          records.push({ kind, id, title, harnessId, projectTitle, dueAt });
        }
        // An empty stash can also replace a nonempty setHidden contribution.
        if (!sameKeys || (!items.length && source.mask)) {
          const next = records ?? previous.slice(0, items.length);
          replace(next, next, error);
        } else if (records || error !== source.error) {
          source.items = records ?? previous;
          source.error = error;
          publish();
        }
      },
    };
  }

  private publish(): void {
    if (this.sources.size === 0) return this.state.set(EMPTY_SIDEBAR_ITEMS);
    const actions: (Action & { owned?: Keys })[] = [];
    const stashed: Mask[] = [],
      other: Mask[] = [];
    let entries: Map<string, StashEntry> | undefined,
      error = "";
    for (const source of this.sources) {
      let fallback: Action | undefined;
      let specific: Partial<Record<keyof Mask, Action>> | undefined;
      for (const action of source.actions.values()) {
        actions.push(action.restore && source.mask ? { ...action, owned: source.mask } : action);
        if (!action.restore) continue;
        if (action.kind) (specific ??= {})[action.kind] ??= action;
        else fallback ??= action;
      }
      if (!specific && !fallback) {
        if (source.mask) other.push(source.mask);
        continue;
      }
      if (source.mask) stashed.push(source.mask);
      entries ??= new Map();
      error ||= source.error;
      for (const item of source.items) {
        const action = specific?.[item.kind] ?? fallback;
        if (action?.restore)
          entries.set(`${item.kind}:${item.id}`, {
            item,
            edit: action.run,
            restore: action.restore,
          });
      }
    }
    const keys = union(stashed),
      permanent = union(other);
    const hidden = !other.length ? keys : !stashed.length ? permanent : union([keys, permanent]);
    this.state.set({
      actions,
      hidden,
      ...(entries && { stash: { keys, other: permanent, entries, error } }),
    });
  }
}

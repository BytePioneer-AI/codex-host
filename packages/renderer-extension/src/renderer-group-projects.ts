import { octaneObserversOf } from "./renderer-octane-observers.js";

type RecordValue = Record<PropertyKey, unknown>;
const record = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null;
const isKeys = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((key) => typeof key === "string");

interface Project {
  projectKind: string;
  hostId?: string | null;
  threadKeys: string[];
  totalThreadCount?: number;
}

interface Summary {
  allCodexProjectGroups: Project[];
  orderedPinnedProjectGroups: Project[];
  codexProjectGroups: Project[];
  entries: { kind: string; key: string; pinned?: boolean }[];
  layout: { pinnedKeys: string[]; chatKeys: string[]; projectChatKeys: string[] };
  codexProjectKeyByThreadKey?: Map<string, string>;
  chatGptProjectIdByCodexThreadKey?: Map<string, string>;
  chatGptProjectTargets?: { localThreadKeys?: unknown }[];
}

function projects(value: unknown): value is Project[] {
  return (
    Array.isArray(value) &&
    value.every(
      (group) => record(group) && typeof group.projectKind === "string" && isKeys(group.threadKeys),
    )
  );
}

function isSummary(value: unknown): value is Summary {
  return (
    record(value) &&
    projects(value.allCodexProjectGroups) &&
    projects(value.orderedPinnedProjectGroups) &&
    projects(value.codexProjectGroups) &&
    Array.isArray(value.entries) &&
    record(value.layout) &&
    isKeys(value.layout.pinnedKeys) &&
    isKeys(value.layout.chatKeys) &&
    isKeys(value.layout.projectChatKeys)
  );
}

function localGroup(group: Project): boolean {
  return group.projectKind === "local" && (group.hostId == null || group.hostId === "local");
}

function omit(keys: string[], hidden: ReadonlySet<string>): string[] {
  return keys.some((key) => hidden.has(key)) ? keys.filter((key) => !hidden.has(key)) : keys;
}

const THREAD_KEY_PREFIX = "codex:thread:";

/** Apply after native project assignment. Removing a task before assignment moves it into Chats. */
function projectSummary(value: Summary, threadKeys: ReadonlySet<string>): Summary {
  const hidden = new Set<string>();
  const { layout } = value;
  for (const group of [...value.allCodexProjectGroups, ...value.orderedPinnedProjectGroups]) {
    if (!localGroup(group)) continue;
    for (const key of group.threadKeys) {
      if (threadKeys.has(key)) hidden.add(key);
    }
  }
  // A manually pinned Thread stays visible through layout.pinnedKeys whatever owns it.
  const pinnedKeys = new Set(layout.pinnedKeys);
  for (const key of layout.chatKeys) {
    const threadKey = key.startsWith(THREAD_KEY_PREFIX)
      ? key.slice(THREAD_KEY_PREFIX.length)
      : null;
    if (threadKey !== null && threadKeys.has(threadKey) && !pinnedKeys.has(key))
      hidden.add(threadKey);
  }
  for (const target of Array.isArray(value.chatGptProjectTargets)
    ? value.chatGptProjectTargets
    : []) {
    if (record(target) && isKeys(target.localThreadKeys)) {
      for (const key of target.localThreadKeys) if (threadKeys.has(key)) hidden.add(key);
    }
  }
  if (!hidden.size) return value;
  const groups = (items: Project[]) =>
    items.map((group) => {
      if (!localGroup(group)) return group;
      const keys = omit(group.threadKeys, hidden);
      if (keys === group.threadKeys) return group;
      const count = group.totalThreadCount;
      return {
        ...group,
        threadKeys: keys,
        ...(typeof count === "number"
          ? { totalThreadCount: Math.max(0, count - group.threadKeys.length + keys.length) }
          : {}),
      };
    });
  const entryKeys = new Set(Array.from(hidden, (key) => `codex:thread:${key}`));
  const result: Summary = {
    ...value,
    allCodexProjectGroups: groups(value.allCodexProjectGroups),
    orderedPinnedProjectGroups: groups(value.orderedPinnedProjectGroups),
    codexProjectGroups: groups(value.codexProjectGroups),
    entries: value.entries.filter((item) => item.pinned || !entryKeys.has(item.key)),
    layout: {
      ...layout,
      chatKeys: omit(layout.chatKeys, entryKeys),
      projectChatKeys: omit(layout.projectChatKeys, entryKeys),
    },
  };
  for (const name of ["codexProjectKeyByThreadKey", "chatGptProjectIdByCodexThreadKey"] as const) {
    const source = value[name];
    if (source instanceof Map && [...hidden].some((key) => source.has(key))) {
      const next = new Map(source);
      for (const key of hidden) next.delete(key);
      result[name] = next;
    }
  }
  if (Array.isArray(value.chatGptProjectTargets)) {
    const targets = value.chatGptProjectTargets.map((target) => {
      if (!record(target) || !isKeys(target.localThreadKeys)) return target;
      const localThreadKeys = omit(target.localThreadKeys, hidden);
      return localThreadKeys === target.localThreadKeys ? target : { ...target, localThreadKeys };
    });
    if (targets.some((target, index) => target !== value.chatGptProjectTargets![index])) {
      result.chatGptProjectTargets = targets;
    }
  }
  return result;
}

interface Page {
  key: string;
  hostIds: string[];
  filter: { includeThreadIds: string[]; excludeThreadIds: string[] };
}

function isLocalPage(value: unknown, key: unknown): value is Page {
  return (
    record(value) &&
    typeof key === "string" &&
    value.key === `project:${key}` &&
    Array.isArray(value.hostIds) &&
    value.hostIds.length === 1 &&
    value.hostIds[0] === "local" &&
    record(value.filter) &&
    isKeys(value.filter.includeThreadIds) &&
    isKeys(value.filter.excludeThreadIds)
  );
}

// Desktop fingerprints the whole page scope. Replacing the filter only at readPage would
// leave the old cursor in the paginator, breaking the next "Show more".
function projectPage(value: Page, ids: ReadonlySet<string>): Page {
  const { filter } = value;
  const includeThreadIds = omit(filter.includeThreadIds, ids);
  const excluded = new Set([...filter.excludeThreadIds, ...ids]);
  if (
    includeThreadIds === filter.includeThreadIds &&
    excluded.size === filter.excludeThreadIds.length
  )
    return value;
  return {
    ...value,
    filter: { ...filter, includeThreadIds, excludeThreadIds: [...excluded].sort() },
  };
}

interface Reader {
  get(): unknown;
  last: unknown;
  subs?: unknown;
}

/** `unfiltered`: a recognized sidebar summary in another mode (e.g. Recent), left untouched. */
type Binding = { kind: "summary" } | { kind: "page"; key: string } | { kind: "unfiltered" };
export type GroupProjectReaders = Map<Reader, Binding>;
type Projection = { restore(): void; refresh(): void };

/** 26.1209 useFamily memoizes a component-local derived reader with
 * [cacheKey, scopeChain, enabled, family, directValue]. Never patch a shared directValue.
 */
export function collectGroupProjectReaders(
  owner: Record<string, unknown>,
  readers: GroupProjectReaders,
): void {
  let hook = owner.memoizedState;
  for (let n = 0; n < 512 && record(hook); n++, hook = hook.next) {
    const memo = hook.memoizedState;
    if (!Array.isArray(memo) || !Array.isArray(memo[1])) continue;
    const [signal, deps] = memo;
    if (
      deps.length !== 5 ||
      deps[4] !== undefined ||
      deps[3]?.kind !== "readable-family" ||
      !record(signal) ||
      signal[Symbol.for("octane.signal-handle")] !== true ||
      signal.kind !== "derived" ||
      typeof signal.get !== "function"
    )
      continue;
    const key: unknown = deps[0];
    if (
      record(key) &&
      key.sidebarMode === "codex" &&
      key.mode === "project" &&
      isSummary(signal.last)
    ) {
      readers.set(signal as unknown as Reader, { kind: "summary" });
    } else if (
      record(key) &&
      typeof key.sidebarMode === "string" &&
      typeof key.mode === "string" &&
      isSummary(signal.last)
    ) {
      readers.set(signal as unknown as Reader, { kind: "unfiltered" });
    } else if (typeof key === "string" && isLocalPage(signal.last, key)) {
      readers.set(signal as unknown as Reader, { kind: "page", key });
    }
  }
}

/** Only project the mounted sidebar's reads; the catalog, search and other consumers
 * retain the original snapshots. Reuse each projection until its inputs change.
 */
export function createGroupProjectFilter() {
  const bound = new Map<Reader, Projection>();
  let ids = new Set<string>();
  let threadKeys = new Set<string>();
  let mismatchLogged = false;
  const notify = (reader: Reader) => {
    for (const listener of octaneObserversOf(reader)) listener.notify();
  };
  function bind(reader: Reader, binding: Binding): Projection {
    const descriptor = Object.getOwnPropertyDescriptor(reader, "get");
    const original = reader.get;
    let previous: unknown;
    let previousIds: Set<string> | undefined;
    let projected: unknown;
    const snapshot = () => {
      const value = original.call(reader);
      if (previousIds === ids && previous === value) return projected;
      previousIds = ids;
      previous = value;
      projected = value;
      if (binding.kind === "summary" && isSummary(value)) {
        projected = projectSummary(value, threadKeys);
      } else if (binding.kind === "page" && isLocalPage(value, binding.key)) {
        projected = projectPage(value, ids);
      }
      return projected;
    };
    Object.defineProperty(reader, "get", { value: snapshot, writable: true, configurable: true });
    return {
      refresh() {
        const before = previousIds ? projected : reader.last;
        if (before !== snapshot()) notify(reader);
      },
      restore() {
        if (reader.get !== snapshot) return;
        if (descriptor) Object.defineProperty(reader, "get", descriptor);
        else Reflect.deleteProperty(reader, "get");
        if (projected !== reader.last) notify(reader);
      },
    };
  }
  function restoreAll() {
    for (const projection of bound.values()) projection.restore();
    bound.clear();
  }
  function clear() {
    mismatchLogged = false;
    restoreAll();
  }
  return {
    get enabled() {
      return ids.size > 0;
    },
    setIds(next: readonly string[]) {
      if (ids.size === next.length && next.every((id) => ids.has(id))) return false;
      ids = new Set(next);
      threadKeys = new Set(next.map((id) => `local:${id}`));
      if (!ids.size) clear();
      return ids.size > 0;
    },
    reconcile(readers: GroupProjectReaders, sidebarMounted: boolean) {
      // A paginator must not hide an entry unless the sidebar navigation and rendered
      // project groups can consume the same exclusion set.
      const canBind = (reader: Reader) =>
        bound.has(reader) ||
        (Object.getOwnPropertyDescriptor(reader, "get")?.configurable !== false &&
          Object.isExtensible(reader) &&
          octaneObserversOf(reader).length > 0);
      if (
        ![...readers].some(([reader, binding]) => binding.kind === "summary" && canBind(reader))
      ) {
        restoreAll();
        // A Recent ("list") sidebar legitimately has no project summary reader.
        const otherMode = [...readers.values()].some((binding) => binding.kind === "unfiltered");
        if (sidebarMounted && !otherMode && !mismatchLogged) {
          mismatchLogged = true;
          console.warn(
            "codexhost: group member project filter found no bindable sidebar summary reader",
          );
        }
        return;
      }
      mismatchLogged = false;
      for (const [reader, projection] of bound) {
        if (readers.has(reader)) continue;
        projection.restore();
        bound.delete(reader);
      }
      for (const [reader, binding] of readers) {
        if (binding.kind === "unfiltered" || bound.has(reader) || !canBind(reader)) continue;
        bound.set(reader, bind(reader, binding));
      }
      for (const projection of bound.values()) projection.refresh();
    },
    clear,
  };
}

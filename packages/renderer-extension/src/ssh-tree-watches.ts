import { RendererMethodUnavailableError } from "./renderer-request-sender.js";
import { isDesktopSshHostId, type ThreadTreeSnapshot } from "@codexhost/shared-contracts";
import type { RendererModelClient } from "./renderer-model-client.js";

type Receive = (snapshot: ThreadTreeSnapshot | null) => void;
interface Entry {
  listeners: Set<Receive>;
  client: Pick<RendererModelClient, "watchThreadTree"> | null;
  stop?: (() => void) | undefined;
  generation: number;
  publication: number;
  snapshot: ThreadTreeSnapshot | null;
  retryAt: number;
  failures: number;
}

/** Share a single notification stream per observed SSH route. The timer checks local client
 * identity (including reconnects); a healthy stream never polls for tree data. */
export function createSshTreeWatches(
  resolve: (host: string) => Pick<RendererModelClient, "watchThreadTree"> | null,
) {
  const entries = new Map<string, Entry>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const publish = (e: Entry, value: ThreadTreeSnapshot | null) => {
    const publication = ++e.publication;
    e.snapshot = value;
    for (const fn of [...e.listeners]) {
      if (publication !== e.publication) break;
      if (e.listeners.has(fn)) fn(structuredClone(value));
    }
  };
  const retire = (e: Entry) => {
    e.generation++;
    const stop = e.stop;
    e.stop = undefined;
    stop?.();
  };
  const refresh = (host: string, e: Entry) => {
    const client = resolve(host);
    if (e.client !== client) {
      retire(e);
      e.client = client;
      e.retryAt = e.failures = 0;
      if (e.snapshot) publish(e, null);
    }
    if (entries.get(host) !== e || !client?.watchThreadTree || e.stop || Date.now() < e.retryAt)
      return;
    const generation = ++e.generation;
    const current = () => entries.get(host) === e && e.generation === generation;
    const failed = (reason?: unknown) => {
      if (!current()) return;
      retire(e);
      e.retryAt =
        reason instanceof RendererMethodUnavailableError
          ? Infinity
          : Date.now() + Math.min(60000, 1000 * 2 ** Math.min(e.failures++, 6));
      if (e.snapshot) publish(e, null);
    };
    e.stop = () => {};
    try {
      const stop = client.watchThreadTree((value) => {
        if (!current() || resolve(host) !== client) return;
        e.failures = 0;
        publish(e, value);
      }, failed);
      if (current()) e.stop = stop;
      else stop();
    } catch {
      failed();
    }
  };
  return {
    nodesFor(host: string, connection: object) {
      const entry = entries.get(host);
      return entry?.client === connection && resolve(host) === connection
        ? entry.snapshot?.nodes
        : undefined;
    },
    subscribe(host: string, listener: Receive) {
      if (!isDesktopSshHostId(host)) throw new Error("Expected an SSH Host");
      let e = entries.get(host);
      if (!e) {
        e = {
          listeners: new Set(),
          client: null,
          generation: 0,
          publication: 0,
          snapshot: null,
          retryAt: 0,
          failures: 0,
        };
        entries.set(host, e);
      }
      const entry = e;
      let delivered = false;
      const receive: Receive = (value) => {
        delivered = true;
        listener(value);
      };
      const unsubscribe = () => {
        if (!entry.listeners.delete(receive) || entry.listeners.size || entries.get(host) !== entry)
          return;
        entries.delete(host);
        retire(entry);
        if (!entries.size) {
          clearInterval(timer);
          timer = undefined;
        }
      };
      entry.listeners.add(receive);
      try {
        refresh(host, entry);
        if (!delivered && entry.snapshot) receive(structuredClone(entry.snapshot));
      } catch (error) {
        unsubscribe();
        throw error;
      }
      if (entries.size) {
        timer ??= setInterval(() => {
          for (const [id, current] of entries) refresh(id, current);
        }, 1000);
      }
      return unsubscribe;
    },
    dispose() {
      clearInterval(timer);
      timer = undefined;
      for (const e of entries.values()) {
        e.listeners.clear();
        retire(e);
      }
      entries.clear();
    },
  };
}

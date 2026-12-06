import type { RendererHostRoot } from "./renderer-host-discovery.js";
import type { RendererHostRpcStore } from "./renderer-host-rpc-discovery.js";
import { committedReactAncestors } from "./renderer-react-ownership.js";

export interface RendererAppScope {
  readonly node: RendererHostRpcStore;
  get(...args: unknown[]): unknown;
  watch(observe: (scope: Pick<RendererAppScope, "get">) => void): () => void;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Root useScope handles share one app store. Never borrow a Composer's draft scope. */
export function readRendererAppScope(root: RendererHostRoot): RendererAppScope | null {
  const scopes = new Map<unknown, RendererAppScope>();
  const seen = new Set<unknown>();
  for (const main of root.querySelectorAll("main")) {
    const keys = Object.getOwnPropertyNames(main).filter((key) => key.startsWith("__reactFiber$"));
    const key = keys[0];
    if (keys.length !== 1 || !key) continue;
    for (const fiber of committedReactAncestors(Reflect.get(main, key))) {
      if (seen.has(fiber)) break;
      seen.add(fiber);
      let hook = fiber.memoizedState;
      for (let n = 0; record(hook) && "next" in hook && n < 150; n++, hook = hook.next) {
        const state = hook.memoizedState;
        const handle = Array.isArray(state) ? state[0] : record(state) ? state.current : null;
        if (
          !record(handle) ||
          !record(handle.node) ||
          handle.node.parent != null ||
          !("chain" in handle) ||
          !("scope" in handle) ||
          typeof handle.get !== "function" ||
          typeof handle.set !== "function" ||
          typeof handle.watch !== "function" ||
          !(handle.node.familyBindings instanceof Map)
        )
          continue;
        scopes.set(handle.node, handle as unknown as RendererAppScope);
      }
    }
  }
  return scopes.size === 1 ? (scopes.values().next().value ?? null) : null;
}

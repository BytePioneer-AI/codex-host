import { expect, it } from "vitest";
import { readRendererAppScope } from "../src/renderer-app-scope.js";
import { findRendererAppScopeStore } from "../src/renderer-host-rpc-discovery.js";

it.each(["ref", "memo"] as const)("finds the root app scope through a %s handle", (layout) => {
  const store = { familyBindings: new Map() };
  const provider = { chain: new Map(), node: { parent: store } };
  const handle = {
    ...provider,
    scope: {},
    get: () => undefined,
    set: () => undefined,
    watch: () => undefined,
  };
  const hook =
    layout === "memo"
      ? { memoizedState: { current: provider }, next: { memoizedState: [handle, []], next: null } }
      : { memoizedState: { current: handle }, next: null };
  const container = { __reactContainer$app: { memoizedState: hook } };

  expect(findRendererAppScopeStore({ getElementById: () => container })).toBe(store);
});

it.each(["ref", "memo"] as const)("reads the root app scope through a %s handle", (layout) => {
  const store = { familyBindings: new Map() };
  const provider = { chain: new Map(), node: store };
  const handle = {
    ...provider,
    scope: {},
    get: () => undefined,
    set: () => undefined,
    watch: () => undefined,
  };
  const hook =
    layout === "memo"
      ? { memoizedState: { current: provider }, next: { memoizedState: [handle, []], next: null } }
      : { memoizedState: { current: handle }, next: null };
  const appFiber = { memoizedState: hook, return: null };
  const mainEl = { __reactFiber$app: { return: appFiber } };

  expect(readRendererAppScope({ querySelectorAll: () => [mainEl] })).toBe(handle);
});

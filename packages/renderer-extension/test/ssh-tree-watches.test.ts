import { RendererMethodUnavailableError } from "../src/renderer-request-sender.js";
import { afterEach, expect, it, vi } from "vitest";
import { threadTreeSnapshotSchema, type ThreadTreeSnapshot } from "@codexhost/shared-contracts";
import { createSshTreeWatches } from "../src/ssh-tree-watches.js";

afterEach(() => vi.useRealTimers());
const snapshot = (revision: number) =>
  threadTreeSnapshotSchema.parse({ revision, parents: {}, nodes: {}, truncated: false });
it("shares an SSH watch, drops stale deliveries and releases the final subscriber", () => {
  vi.useFakeTimers();
  let push: (value: ThreadTreeSnapshot) => void = () => {};
  const make = () => ({
    watchThreadTree: vi.fn((cb: (value: ThreadTreeSnapshot) => void) => {
      push = cb;
      cb(snapshot(1));
      return off;
    }),
  });
  const off = vi.fn();
  let route: ReturnType<typeof make> | null = make();
  const service = createSshTreeWatches(() => route);
  const first = vi.fn(),
    second = vi.fn();
  const a = service.subscribe("remote-ssh:fixture", first),
    b = service.subscribe("remote-ssh:fixture", second);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  expect(route.watchThreadTree).toHaveBeenCalledTimes(1);
  const old = push;
  const previousRoute = route;
  expect(service.nodesFor("remote-ssh:fixture", previousRoute)).toEqual({});
  route = null;
  expect(service.nodesFor("remote-ssh:fixture", previousRoute)).toBeUndefined();
  vi.advanceTimersByTime(1000);
  expect(first).toHaveBeenLastCalledWith(null);
  old(snapshot(99));
  expect(first).toHaveBeenLastCalledWith(null);
  route = make();
  vi.advanceTimersByTime(1000);
  push(snapshot(2));
  expect(second).toHaveBeenLastCalledWith(snapshot(2));
  a();
  b();
  expect(off).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  old(snapshot(100));
  expect(second).toHaveBeenLastCalledWith(snapshot(2));
  service.dispose();
});
it("retries failed subscriptions with backoff and never polls an established tree", () => {
  vi.useFakeTimers();
  let attempt = 0;
  const client = {
    watchThreadTree: vi.fn((cb: (v: ThreadTreeSnapshot) => void, failed?: () => void) => {
      if (++attempt < 3) failed?.();
      else cb(snapshot(1));
      return () => {};
    }),
  };
  const svc = createSshTreeWatches(() => client);
  const receive = vi.fn();
  svc.subscribe("remote-ssh:test", receive);
  vi.advanceTimersByTime(2000);
  expect(client.watchThreadTree).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(60000);
  expect(client.watchThreadTree).toHaveBeenCalledTimes(3);
  expect(receive).toHaveBeenCalledTimes(1);
  svc.dispose();
});

it("does not retry an unsupported watch on the same SSH connection", () => {
  vi.useFakeTimers();
  const first = {
    watchThreadTree: vi.fn((_cb: unknown, failed?: (reason?: unknown) => void) => {
      failed?.(new RendererMethodUnavailableError("codexhost/thread/tree/watch", {}));
      return () => {};
    }),
  };
  const second = { watchThreadTree: vi.fn(() => () => {}) };
  let client: Pick<
    import("../src/renderer-model-client.js").RendererModelClient,
    "watchThreadTree"
  > = first;
  const watches = createSshTreeWatches(() => client);
  try {
    expect(() => watches.subscribe("remote-ssh:x\u0000y", () => {})).toThrow();
    watches.subscribe("remote-ssh-WSL:fixture", () => {});
    vi.advanceTimersByTime(125000);
    expect(first.watchThreadTree).toHaveBeenCalledTimes(1);
    client = second;
    vi.advanceTimersByTime(1000);
    expect(second.watchThreadTree).toHaveBeenCalledTimes(1);
  } finally {
    watches.dispose();
  }
});

it("keeps a new subscriber when the old one unsubscribes during route invalidation", () => {
  vi.useFakeTimers();
  const host = "remote-ssh:reentrant";
  const makeClient = (rev: number) => ({
    watchThreadTree: vi.fn((receive: (value: ThreadTreeSnapshot) => void) => {
      receive(snapshot(rev));
      return () => {};
    }),
  });
  let route = makeClient(1);
  const service = createSshTreeWatches(() => route);
  const stopFirst = service.subscribe(host, (value) => {
    if (!value) stopFirst();
  });
  route = makeClient(2);
  const second = vi.fn();
  const stopSecond = service.subscribe(host, second);
  expect(second).toHaveBeenLastCalledWith(snapshot(2));
  expect(second.mock.calls.filter(([value]) => value?.revision === 2)).toHaveLength(1);
  const third = vi.fn();
  const stopThird = service.subscribe(host, third);
  stopSecond();
  route = makeClient(3);
  vi.advanceTimersByTime(1000);
  expect(third).toHaveBeenLastCalledWith(snapshot(3));
  stopThird();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not deliver an old invalidation after a nested publication or after unsubscribe", () => {
  vi.useFakeTimers();
  const host = "remote-ssh:nested";
  const makeClient = (revision: number) => ({
    watchThreadTree: (receive: (value: ThreadTreeSnapshot) => void) => {
      receive(snapshot(revision));
      return () => {};
    },
  });
  let route = makeClient(1);
  const service = createSshTreeWatches(() => route);
  const third = vi.fn();
  let stopThird: (() => void) | undefined;
  const dropped = vi.fn();
  let stopDropped: (() => void) | undefined;
  const stopFirst = service.subscribe(host, (value) => {
    if (value) return;
    stopFirst();
    stopDropped?.();
    stopThird = service.subscribe(host, third);
  });
  stopDropped = service.subscribe(host, dropped);
  route = makeClient(2);
  const second = vi.fn();
  const stopSecond = service.subscribe(host, second);
  try {
    expect(second.mock.calls).toEqual([[snapshot(2)]]);
    expect(third.mock.calls).toEqual([[snapshot(2)]]);
    expect(dropped.mock.calls).toEqual([[snapshot(1)]]);
  } finally {
    stopSecond();
    stopThird?.();
    service.dispose();
  }
});

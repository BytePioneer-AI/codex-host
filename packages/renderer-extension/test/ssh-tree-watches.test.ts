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
  route = null;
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

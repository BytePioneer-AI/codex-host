import type { JsonObject } from "@codexhost/protocol-core";
import type {
  RendererHostRoute,
  RendererHostRouting,
} from "@codexhost/desktop-control/renderer-bindings";
import { threadTreeSnapshotSchema, type ThreadTreeSnapshot } from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { createRendererHostClients } from "../../packages/renderer-extension/src/renderer-host-clients.js";
import { createSshTreeWatches } from "../../packages/renderer-extension/src/ssh-tree-watches.js";
import type { RendererMessageTarget } from "../../packages/renderer-extension/src/renderer-manual-compaction.js";
import { ThreadTreeWatch } from "../../packages/host-runtime/src/thread-tree-watch.js";
import { ThreadTree } from "../../packages/host-runtime/src/thread-tree.js";
import { ClientChannelEvents } from "../../packages/host-runtime/src/client-channel-events.js";
import type { SharedThreadBridge } from "../../packages/host-runtime/src/shared-thread-bridge.js";

it("delivers split-store SSH edges and completion over the pre-filtered Desktop notification channel", async () => {
  const host = "remote-ssh:test";
  type Listener = Parameters<RendererMessageTarget["addEventListener"]>[1];
  const listeners = new Set<Listener>();
  const messages: RendererMessageTarget = {
    addEventListener: (_, fn) => {
      listeners.add(fn);
    },
    removeEventListener: (_, fn) => {
      listeners.delete(fn);
    },
  };
  let notifyOwner: ((s: ThreadTreeSnapshot | null) => void) | undefined;
  const bridge = {
    watchTree(fn: NonNullable<typeof notifyOwner>) {
      notifyOwner = fn;
      return () => {
        notifyOwner = undefined;
      };
    },
    knowsTreeOwner: () => false,
    options: {},
  } as unknown as SharedThreadBridge;
  let respond: ((result: unknown) => void) | undefined;
  const listener = new ThreadTreeWatch({
    codexHome: "unused",
    tree: new ThreadTree({ listDelegations: async () => [] }, async () => []),
    events: new ClientChannelEvents(),
    externalOnly: true,
    repository: { listSummaries: async () => [] },
    shared: bridge,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async () => ({}),
    diagnose: (err) => {
      throw err;
    },
    send: async (msg: JsonObject) => {
      if ("id" in msg) {
        respond?.(msg.result);
        return;
      }
      for (const fn of listeners)
        fn({ source: messages, data: { type: "mcp-notification", hostId: host, ...msg } });
    },
  });
  let seq = 0;
  const route = {
    hostId: host,
    manager: {
      sendRequest: (method: string, params: JsonObject) =>
        new Promise((resolve, reject) => {
          respond = resolve;
          void listener.handle({ id: ++seq, method, params }).catch(reject);
        }),
      addNotificationCallback: () => () => {},
    },
    policy: {},
  } as unknown as RendererHostRoute;
  const clients = createRendererHostClients(
    () => ({ forHost: (id: string) => (id === host ? route : null) }) as RendererHostRouting,
    messages,
  );
  const watches = createSshTreeWatches((id) => clients.forHost(id));
  const got = vi.fn();
  try {
    watches.subscribe(host, got);
    await vi.waitFor(() => expect(got).toHaveBeenCalled());
    for (const [revision, status] of [
      [2, "running"],
      [3, "idle"],
    ] as const) {
      notifyOwner?.(
        threadTreeSnapshotSchema.parse({
          revision,
          parents: { child: "parent" },
          nodes: {
            parent: { harnessId: "codex", archived: false, status: "idle" },
            child: { harnessId: "codex", archived: false, status, title: "Old owner title" },
          },
          truncated: false,
        }),
      );
      await vi.waitFor(
        () =>
          expect(got.mock.lastCall?.[0]).toMatchObject({
            parents: { child: "parent" },
            nodes: { child: { status } },
          }),
        { timeout: 2500 },
      );
    }
    listener.observe(
      {
        method: "thread/name/updated",
        params: { threadId: "child", threadName: "Current official title" },
      },
      true,
    );
    await vi.waitFor(
      () => expect(got.mock.lastCall?.[0]?.nodes.child.title).toBe("Current official title"),
      { timeout: 2500 },
    );
    notifyOwner?.(null);
    await vi.waitFor(() => expect(got.mock.lastCall?.[0]?.parents).toEqual({}), { timeout: 2500 });
  } finally {
    watches.dispose();
    clients.dispose();
    listener.close();
  }
});

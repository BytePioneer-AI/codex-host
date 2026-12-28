import { execFileSync } from "node:child_process";
import {
  encodeJsonFrame,
  jsonRpcRequestSchema,
  parseJsonFrame,
  readLfFrames,
} from "@codexhost/protocol-core";
import {
  THREAD_QUESTIONS_PENDING_METHOD,
  THREAD_QUESTIONS_UPDATED_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
  THREAD_TREE_WATCH_METHOD,
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";

function fixture() {
  const owner = new SharedThreadOwner();
  return {
    owner,
    dispose() {
      owner.close();
      owner.output.end();
    },
  };
}

describe("shared Thread owner lifetime", () => {
  it("closes every live peer on shutdown, including peers connected after shutdown", async () => {
    const { owner, dispose } = fixture();
    try {
      const first = owner.connect();
      const peers = [first, owner.connect(), owner.connect()];
      first.close();
      owner.close();
      owner.close();
      peers.push(owner.connect());
      await Promise.all(peers.map((peer) => peer.closed));
      for (const peer of peers) {
        await expect(peer.request("thread/list", {})).rejects.toThrow("closed");
      }
    } finally {
      dispose();
    }
  });

  it("closes viewers when the underlying Host output ends", async () => {
    const { owner, dispose } = fixture();
    try {
      const peer = owner.connect();
      owner.output.end();
      await peer.closed;
      await expect(peer.request("thread/list", {})).rejects.toThrow("closed");
    } finally {
      dispose();
    }
  });

  it("detaches one viewer without closing or notifying the others", async () => {
    const { owner, dispose } = fixture();
    try {
      const retired = owner.connect();
      const live = owner.connect();
      const retiredListener = vi.fn();
      const liveListener = vi.fn();
      retired.subscribe(retiredListener);
      live.subscribe(liveListener);
      retired.close();
      const message = { method: "thread/started", params: { thread: { id: "external" } } };
      owner.output.write(`${JSON.stringify(message)}\n`);
      await vi.waitFor(() => expect(liveListener).toHaveBeenCalledWith(message));
      expect(retiredListener).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("delivers delegation timestamps to an upgraded bridge and legacy snapshots to an older viewer", async () => {
    const { owner, dispose } = fixture();
    const legacy = owner.connect();
    const legacyUpdates = vi.fn();
    legacy.subscribe(legacyUpdates);
    const bridge = new SharedThreadBridge({
      connect: async () => owner.connect(),
      delegateCreates: false,
      diagnose: (error) => {
        throw error;
      },
    });
    const upgradedUpdates = vi.fn();
    const legacySnapshot = {
      revision: 1,
      parents: { child: "parent" },
      nodes: {
        child: { harnessId: "pi", status: "idle", archived: false },
        parent: { harnessId: "codex", status: "idle", archived: false },
      },
      truncated: false,
    };
    const snapshot = { ...legacySnapshot, delegations: { child: { createdAtMs: 123 } } };
    let nextSubscription = 0;
    const serve = async () => {
      for await (const frame of readLfFrames(owner.input)) {
        const request = jsonRpcRequestSchema.parse(parseJsonFrame(frame));
        const result =
          request.method === THREAD_TREE_WATCH_METHOD
            ? {
                subscriptionId: String(++nextSubscription),
                snapshot: nextSubscription === 1 ? snapshot : { ...snapshot, futureField: true },
              }
            : {};
        owner.output.write(encodeJsonFrame({ id: request.id, result }));
      }
    };
    const serving = serve();
    try {
      const legacyReply = await legacy.request(THREAD_TREE_WATCH_METHOD, {});
      expect(legacyReply.result).toEqual({ subscriptionId: "1", snapshot: legacySnapshot });
      const stop = bridge.watchTree(upgradedUpdates);
      await vi.waitFor(() => expect(upgradedUpdates).toHaveBeenLastCalledWith(snapshot));
      const update = { ...snapshot, revision: 2 };
      for (const subscriptionId of ["1", "2"]) {
        owner.output.write(
          encodeJsonFrame({
            method: THREAD_TREE_SNAPSHOT_METHOD,
            params: {
              subscriptionId,
              snapshot: subscriptionId === "1" ? update : { ...update, futureField: true },
            },
          }),
        );
      }
      await vi.waitFor(() => {
        expect(legacyUpdates).toHaveBeenLastCalledWith({
          method: THREAD_TREE_SNAPSHOT_METHOD,
          params: {
            subscriptionId: "1",
            snapshot: { ...legacySnapshot, revision: 2 },
          },
        });
        expect(upgradedUpdates).toHaveBeenLastCalledWith(update);
      });
      stop();
    } finally {
      bridge.close();
      dispose();
      await serving;
    }
  });

  it("allows closed viewers to be collected while the owner remains alive", () => {
    // An isolated process exposes GC without changing the test runner's V8 flags.
    // Workspace tests build dist first; the child exercises that production module.
    const moduleUrl = new URL("../dist/shared-thread-owner.js", import.meta.url).href;
    const output = execFileSync(
      process.execPath,
      [
        "--expose-gc",
        "--input-type=module",
        "-e",
        `
          import { setImmediate } from 'node:timers/promises';
          import { SharedThreadOwner } from ${JSON.stringify(moduleUrl)};
          const owner = new SharedThreadOwner();
          function closedViewers() {
            return Array.from({ length: 1000 }, () => {
              const peer = owner.connect();
              peer.close();
              return new WeakRef(peer);
            });
          }
          const refs = closedViewers();
          for (let i = 0; i < 10; i++) {
            await setImmediate();
            global.gc();
          }
          const retained = refs.filter(ref => ref.deref() !== undefined).length;
          const live = owner.connect();
          const received = new Promise(resolve => live.subscribe(resolve));
          owner.output.write(JSON.stringify({ method: 'audit/alive', params: {} }) + '\\n');
          await received;
          owner.close();
          owner.output.end();
          console.log(JSON.stringify({ retained }));
        `,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(JSON.parse(output)).toEqual({ retained: 0 });
  });

  it("routes pending question hydration through delegating and non-delegating shared bridges and fans out updates", async () => {
    const { owner, dispose } = fixture();
    const delegated = new SharedThreadBridge({
      connect: async () => owner.connect(),
      delegateCreates: true,
      diagnose: (error) => {
        throw error;
      },
    });
    const direct = new SharedThreadBridge({
      connect: async () => owner.connect(),
      delegateCreates: false,
      diagnose: (error) => {
        throw error;
      },
    });
    const peerSnapshot = {
      threads: [
        {
          threadId: "thread-peer",
          threadTitle: "Peer Thread",
          questions: [{ interactionId: "q-1", turnId: "turn-1", questionCount: 2 }],
        },
      ],
    };
    let replyMode: "ok" | "unsupported" | "transientError" | "invalid" = "ok";
    const serve = async () => {
      for await (const frame of readLfFrames(owner.input)) {
        const request = jsonRpcRequestSchema.parse(parseJsonFrame(frame));
        if (request.method === UPDATE_RECOVERY_GET_METHOD) {
          owner.output.write(encodeJsonFrame({ id: request.id, result: { recovery: null } }));
        }
        if (request.method === UPDATE_RECOVERY_DISMISS_METHOD) {
          owner.output.write(encodeJsonFrame({ id: request.id, result: { dismissed: true } }));
        }
        if (request.method === THREAD_QUESTIONS_PENDING_METHOD) {
          const response =
            replyMode === "unsupported"
              ? { id: request.id, error: { code: -32601, message: "Method not found" } }
              : replyMode === "transientError"
                ? {
                    id: request.id,
                    error: { code: -32000, message: "Peer temporarily unavailable" },
                  }
                : replyMode === "invalid"
                  ? { id: request.id, result: { threads: null } }
                  : { id: request.id, result: peerSnapshot };
          owner.output.write(encodeJsonFrame(response));
        }
      }
    };
    const serving = serve();
    const viewer = owner.connect();
    const received = vi.fn();
    viewer.subscribe(received);
    try {
      expect(delegated.handlesControl(THREAD_QUESTIONS_PENDING_METHOD)).toBe(true);
      expect(direct.handlesControl(THREAD_QUESTIONS_PENDING_METHOD)).toBe(false);
      expect(delegated.handlesControl(UPDATE_RECOVERY_GET_METHOD)).toBe(true);
      expect(delegated.handlesControl(UPDATE_RECOVERY_DISMISS_METHOD)).toBe(true);
      expect(direct.handlesControl(UPDATE_RECOVERY_GET_METHOD)).toBe(false);
      expect(direct.handlesControl(UPDATE_RECOVERY_DISMISS_METHOD)).toBe(false);
      expect(
        await delegated.route({ id: 44, method: UPDATE_RECOVERY_GET_METHOD, params: {} }),
      ).toEqual({ id: 44, result: { recovery: null } });
      expect(
        await delegated.route({ id: 45, method: UPDATE_RECOVERY_DISMISS_METHOD, params: {} }),
      ).toEqual({ id: 45, result: { dismissed: true } });
      expect(
        await direct.route({ id: 46, method: UPDATE_RECOVERY_GET_METHOD, params: {} }),
      ).toBeNull();
      expect(
        await direct.route({ id: 47, method: UPDATE_RECOVERY_DISMISS_METHOD, params: {} }),
      ).toBeNull();

      // Delegating bridge routes pending requests directly to the SharedThreadOwner.
      const routed = await delegated.route({
        id: 42,
        method: THREAD_QUESTIONS_PENDING_METHOD,
        params: {},
      });
      expect(routed).toEqual({ id: 42, result: peerSnapshot });

      // Non-delegating bridge leaves route() to local handling and exposes pendingSharedQuestions() for merging.
      expect(
        await direct.route({
          id: 43,
          method: THREAD_QUESTIONS_PENDING_METHOD,
          params: {},
        }),
      ).toBeNull();
      expect(await direct.pendingSharedQuestions()).toEqual(peerSnapshot.threads);

      // Older peers returning -32601 degrade cleanly to empty list.
      replyMode = "unsupported";
      expect(await direct.pendingSharedQuestions()).toEqual([]);

      // Transient peer errors and invalid snapshots propagate so Renderer hydration retries.
      replyMode = "transientError";
      await expect(direct.pendingSharedQuestions()).rejects.toThrow("Peer temporarily unavailable");
      replyMode = "invalid";
      await expect(direct.pendingSharedQuestions()).rejects.toThrow(
        "Invalid shared pending Questions snapshot",
      );

      const notification = {
        method: THREAD_QUESTIONS_UPDATED_METHOD,
        params: peerSnapshot.threads[0],
      };
      owner.output.write(`${JSON.stringify(notification)}\n`);
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith(notification));
    } finally {
      viewer.close();
      delegated.close();
      direct.close();
      dispose();
      await serving;
    }
  });
});

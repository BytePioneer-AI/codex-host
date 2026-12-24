import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { nativeProjectCommands } from "../src/ch-project-commands.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry, StreamRegistry, type StreamHandler } from "../src/transport.ts";
import { Workspaces, type WorkspaceView } from "../src/workspaces.ts";

for (const { destination, failAt } of [
  { destination: "a", failAt: 1 },
  { destination: "b", failAt: 1 },
  { destination: "b", failAt: 2 },
]) {
  it(`persists a fallback session move to ${destination} atomically with failure injected at write ${failAt}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "workspace-session-move-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const data = new DataDir(root);
    const items: WorkspaceView[] = ["a", "b"].map((id) => ({
      workspaceId: id,
      title: id,
      path: join(root, id),
      sessionIds: id === "a" ? ["a-anchor", "moving"] : ["hidden", "b-anchor"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      origin: "web",
    }));
    data.writeJson("workspaces.json", { items, archivedSessionIds: [], pinnedSessionIds: [] });
    const workspaces = new Workspaces(data, root);
    const alpha = workspaces.get("a");
    const beta = workspaces.get("b");
    assert.ok(alpha && beta);
    if (failAt === 1) workspaces.setReferenceGroups(new Map([["hidden", alpha.path]]));
    const remote: WorkspaceView = {
      ...items[0]!,
      workspaceId: "remote",
      sessionIds: ["remote-session"],
      remote: { hostId: "peer", displayName: "Peer", state: "online" },
    };
    workspaces.setRemoteGroups([remote]);

    const rpc = new RpcRegistry();
    const streams = new StreamRegistry();
    let follow: StreamHandler | undefined;
    const register = streams.register.bind(streams);
    streams.register = (name, handler) => {
      if (name === "workspace/follow") follow = handler;
      register(name, handler);
    };
    const unexpectedNativeCall = async (): Promise<never> => {
      assert.fail("The fallback must not mutate native projects");
    };
    workspaces.register(
      rpc,
      streams,
      nativeProjectCommands(
        { request: unexpectedNativeCall },
        workspaces,
        async () => {},
        unexpectedNativeCall,
      ),
    );
    const frames: unknown[] = [];
    const publishedStates: { memory: WorkspaceView[]; disk: readonly WorkspaceView[] }[] = [];
    assert.ok(follow);
    await follow(
      {},
      {
        id: "follower",
        closed: false,
        push(frame) {
          frames.push(structuredClone(frame));
          publishedStates.push({
            memory: structuredClone([alpha, beta]),
            disk: new Workspaces(data, root).list(),
          });
        },
        end() {},
        fail(code, message) {
          assert.fail(`${code}: ${message}`);
        },
        onClose() {},
      },
    );
    frames.length = 0;
    publishedStates.length = 0;
    const before = structuredClone(workspaces.list());
    const saved = readFileSync(data.path("workspaces.json"), "utf8");
    const writeJson = data.writeJson.bind(data);
    let attempts = 0;
    t.mock.method(data, "writeJson", (...args: Parameters<DataDir["writeJson"]>) => {
      if (++attempts === failAt) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      writeJson(...args);
    });
    const move = (workspaceId = destination) =>
      rpc.dispatch("workspace/insertSessionBefore", {
        args: {
          request: { workspaceId, sessionId: "moving", beforeSessionId: `${destination}-anchor` },
        },
      });

    const denied = await move(remote.workspaceId);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "workspace/remote-read-only");
    assert.equal(attempts, 0);
    assert.deepEqual(frames, []);
    let reply = await move();
    if (failAt === 1) {
      assert.equal(reply.ok, false);
      assert.deepEqual([alpha, beta], items);
      assert.deepEqual(workspaces.list(), before);
      assert.equal(workspaces.ownerOf("moving")?.workspaceId, "a");
      assert.equal(readFileSync(data.path("workspaces.json"), "utf8"), saved);
      assert.deepEqual(new Workspaces(data, root).list(), items);
      assert.deepEqual(frames, []);
      reply = await move();
    }
    assert.ok(reply.ok, reply.ok ? undefined : reply.error.message);
    assert.equal(attempts, failAt === 1 ? 2 : 1);
    assert.strictEqual(workspaces.get("a"), alpha);
    assert.strictEqual(workspaces.get("b"), beta);
    assert.deepEqual(alpha.sessionIds, destination === "a" ? ["moving", "a-anchor"] : ["a-anchor"]);
    assert.deepEqual(
      beta.sessionIds,
      destination === "b" ? ["hidden", "moving", "b-anchor"] : ["hidden", "b-anchor"],
    );
    assert.equal(workspaces.ownerOf("moving")?.workspaceId, destination);
    assert.deepEqual(reply.value, { workspace: destination === "a" ? alpha : beta });
    assert.deepEqual(new Workspaces(data, root).list(), [alpha, beta]);
    assert.deepEqual(
      frames,
      workspaces
        .list()
        .filter(
          (item) => item.workspaceId === "a" || (destination === "b" && item.workspaceId === "b"),
        )
        .map((workspace) => ({ type: "upsert", workspace })),
    );
    for (const snapshot of publishedStates) {
      assert.deepEqual(snapshot.memory, [alpha, beta]);
      assert.deepEqual(snapshot.disk, [alpha, beta]);
    }
  });
}

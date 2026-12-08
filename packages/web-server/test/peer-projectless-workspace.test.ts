import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

it("creates a projectless workspace on the peer without a path", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-projectless-"));
  const fakeHome = mkdtempSync(join(tmpdir(), "peer-projectless-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });

  const previousHome = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root, true);
  const rpc = new RpcRegistry();
  workspaces.register(rpc, new StreamRegistry());

  const result = (await peerEndpoint(
    "POST",
    new URL("http://localhost/api/peer/v1/workspaces"),
    { projectless: true, prompt: "test task", title: "Projectless" },
    workspaces,
    rpc,
    "test-epoch",
    "1.0.0",
  )) as { workspaceId: string };

  const workspace = workspaces.get(result.workspaceId);
  assert.ok(workspace, "projectless workspace is registered");
  assert.equal(workspace.title, "Projectless");
  assert.ok(
    workspace.path.startsWith(join(fakeHome, "Documents", "Codex")),
    `allocated under scratch root, got ${workspace.path}`,
  );
});

it("rejects a projectless request that also carries a path", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-projectless-conflict-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root, true);
  const rpc = new RpcRegistry();
  workspaces.register(rpc, new StreamRegistry());

  await assert.rejects(
    peerEndpoint(
      "POST",
      new URL("http://localhost/api/peer/v1/workspaces"),
      { projectless: true, path: "/tmp/somewhere" },
      workspaces,
      rpc,
      "test-epoch",
      "1.0.0",
    ),
  );
});

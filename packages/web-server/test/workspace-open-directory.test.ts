import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { DataDir } from "../src/store.ts";
import { RpcRegistry, StreamRegistry } from "../src/transport.ts";
import {
  openWorkspaceFile,
  registerWorkspaceDirectoryOpen,
} from "../src/workspace-file-actions.ts";
import { Workspaces } from "../src/workspaces.ts";

test(
  "workspace/openDirectory opens empty and multi-root local workspaces via open-file",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ch-workspace-open-dir-"));
    const primary = join(root, "primary");
    const secondary = join(root, "secondary");
    const launcher = join(root, "launcher");
    const receipt = join(root, "receipt.json");
    try {
      await mkdir(primary);
      await mkdir(secondary);
      await writeFile(
        launcher,
        `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2)));\n`,
      );
      await chmod(launcher, 0o700);

      const workspaces = new Workspaces(new DataDir(root), primary);
      const { workspace } = workspaces.create(primary, false, {
        title: "Multi",
        rootPaths: [primary, secondary],
      });
      assert.equal(workspace.sessionIds.length, 0);

      const rpc = new RpcRegistry();
      workspaces.register(rpc, new StreamRegistry());
      registerWorkspaceDirectoryOpen(rpc, workspaces, (path, action, app) =>
        openWorkspaceFile(launcher, path, action, app),
      );

      // Omitted path opens the primary root of an empty workspace using `open-file` (not `reveal-file`).
      assert.deepEqual(
        await rpc.dispatch("workspace/openDirectory", {
          args: { request: { workspaceId: workspace.workspaceId } },
        }),
        { ok: true, value: { opened: true } },
      );
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file",
        await realpath(primary),
      ]);

      // Explicit secondary root (including trailing separator) opens that exact root.
      assert.deepEqual(
        await rpc.dispatch("workspace/openDirectory", {
          args: { request: { workspaceId: workspace.workspaceId, path: `${secondary}${sep}` } },
        }),
        { ok: true, value: { opened: true } },
      );
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file",
        await realpath(secondary),
      ]);

      // Native synced project with 0 sessions and multiple roots also works.
      const nativePrimary = join(root, "native-a");
      const nativeSecondary = join(root, "native-b");
      await mkdir(nativePrimary);
      await mkdir(nativeSecondary);
      workspaces.syncNativeProjects(
        [
          {
            id: "proj-1",
            name: "Native Empty",
            rootPaths: [nativePrimary, nativeSecondary],
          },
        ],
        new Map(),
        {},
        new Map(),
      );
      const nativeWs = workspaces.list().find((item) => item.projectId === "proj-1");
      assert.ok(nativeWs);
      assert.deepEqual(
        await rpc.dispatch("workspace/openDirectory", {
          args: { request: { workspaceId: nativeWs.workspaceId, path: nativeSecondary } },
        }),
        { ok: true, value: { opened: true } },
      );
      assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), [
        "open-file",
        await realpath(nativeSecondary),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("workspace/openDirectory enforces caller, remote workspace, and registered-root boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-workspace-open-guard-"));
  const primary = join(root, "primary");
  const nested = join(primary, "nested");
  const outside = join(root, "outside");
  const fileInsteadOfDir = join(root, "not-a-dir");
  try {
    await mkdir(primary);
    await mkdir(nested);
    await mkdir(outside);
    await writeFile(fileInsteadOfDir, "plain file");

    const workspaces = new Workspaces(new DataDir(root), primary);
    const { workspace } = workspaces.create(primary);
    const deletedDir = join(root, "vanished");
    await mkdir(deletedDir);
    const { workspace: vanishedWs } = workspaces.create(deletedDir);
    await rm(deletedDir, { recursive: true, force: true });

    workspaces.setRemoteGroups([
      {
        remote: { hostId: "peer-1", displayName: "Peer", state: "connected" },
        workspaceId: "remote-workspace:peer-1:ws-1",
        path: "/remote/project",
        title: "Remote Project",
        sessionIds: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);

    const openedPaths: unknown[] = [];
    const rpc = new RpcRegistry();
    workspaces.register(rpc, new StreamRegistry());
    registerWorkspaceDirectoryOpen(rpc, workspaces, async (path) => {
      openedPaths.push(path);
      return { opened: true };
    });

    // 1. Remote / relay callers must always be rejected.
    const relayRes = await rpc.dispatch(
      "workspace/openDirectory",
      { args: { request: { workspaceId: workspace.workspaceId } } },
      undefined,
      undefined,
      true,
    );
    assert.equal(relayRes.ok, false);
    if (!relayRes.ok) assert.equal(relayRes.error.code, "workspace/open-unavailable");

    const remoteAuthRes = await rpc.dispatch(
      "workspace/openDirectory",
      { args: { request: { workspaceId: workspace.workspaceId } } },
      { credential: "remote-token", local: false, release() {} },
      undefined,
      false,
    );
    assert.equal(remoteAuthRes.ok, false);
    if (!remoteAuthRes.ok) assert.equal(remoteAuthRes.error.code, "workspace/open-unavailable");

    const nonLoopbackRes = await rpc.dispatch(
      "workspace/openDirectory",
      { args: { request: { workspaceId: workspace.workspaceId } } },
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      false,
    );
    assert.equal(nonLoopbackRes.ok, false);
    if (!nonLoopbackRes.ok) assert.equal(nonLoopbackRes.error.code, "workspace/open-unavailable");

    // 2. Remote workspaces must be rejected.
    const remoteWsRes = await rpc.dispatch("workspace/openDirectory", {
      args: { request: { workspaceId: "remote-workspace:peer-1:ws-1" } },
    });
    assert.equal(remoteWsRes.ok, false);
    if (!remoteWsRes.ok) assert.equal(remoteWsRes.error.code, "workspace/open-unavailable");

    // 3. Unknown or missing workspaceId must be rejected.
    const unknownRes = await rpc.dispatch("workspace/openDirectory", {
      args: { request: { workspaceId: "missing-workspace" } },
    });
    assert.equal(unknownRes.ok, false);
    if (!unknownRes.ok) assert.equal(unknownRes.error.code, "workspace/not-found");

    const emptyIdRes = await rpc.dispatch("workspace/openDirectory", {
      args: { request: { workspaceId: "" } },
    });
    assert.equal(emptyIdRes.ok, false);
    if (!emptyIdRes.ok) assert.equal(emptyIdRes.error.code, "gateway/bad-request");

    // 4. Arbitrary, out-of-bounds, traversal, and unregistered subdirectory paths must be rejected.
    for (const badPath of [
      "/etc",
      outside,
      join(primary, "..", "outside"),
      nested,
      fileInsteadOfDir,
    ]) {
      const rejected = await rpc.dispatch("workspace/openDirectory", {
        args: { request: { workspaceId: workspace.workspaceId, path: badPath } },
      });
      assert.equal(rejected.ok, false, `expected ${badPath} to be rejected`);
      if (!rejected.ok) assert.equal(rejected.error.code, "workspace/open-unavailable");
    }

    for (const malformedPath of ["relative/path", "\\\\server\\share", `${primary}\u0000`, "  "]) {
      const rejected = await rpc.dispatch("workspace/openDirectory", {
        args: { request: { workspaceId: workspace.workspaceId, path: malformedPath } },
      });
      assert.equal(rejected.ok, false, `expected ${JSON.stringify(malformedPath)} to be rejected`);
      if (!rejected.ok) assert.equal(rejected.error.code, "gateway/bad-request");
    }

    // 5. Missing directory on disk is rejected before calling the native opener.
    const vanishedRes = await rpc.dispatch("workspace/openDirectory", {
      args: { request: { workspaceId: vanishedWs.workspaceId } },
    });
    assert.equal(vanishedRes.ok, false);
    if (!vanishedRes.ok) assert.equal(vanishedRes.error.code, "workspace/invalid-path");

    assert.equal(openedPaths.length, 0);

    // 6. Local authenticated caller succeeds.
    const localAuthRes = await rpc.dispatch(
      "workspace/openDirectory",
      { args: { request: { workspaceId: workspace.workspaceId } } },
      { credential: "local", local: true, release() {} },
      undefined,
      false,
    );
    assert.deepEqual(localAuthRes, { ok: true, value: { opened: true } });
    assert.deepEqual(openedPaths, [primary]);

    // 7. Without an opener registered, returns open-unavailable cleanly.
    const rpcNoOpener = new RpcRegistry();
    workspaces.register(rpcNoOpener, new StreamRegistry());
    registerWorkspaceDirectoryOpen(rpcNoOpener, workspaces);
    const noOpenerRes = await rpcNoOpener.dispatch("workspace/openDirectory", {
      args: { request: { workspaceId: workspace.workspaceId } },
    });
    assert.equal(noOpenerRes.ok, false);
    if (!noOpenerRes.ok) assert.equal(noOpenerRes.error.code, "workspace/open-unavailable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

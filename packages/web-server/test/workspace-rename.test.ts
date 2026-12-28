import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { nativeProjectCommands } from "../src/ch-project-commands.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { nativeProjectWorkspaceId, Workspaces } from "../src/workspaces.ts";

describe("workspace/rename display aliases", () => {
  it("persists renamed titles for codexhost-origin workspaces across sync and restart without touching path", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ws-rename-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const appA = join(root, "team-a", "app");
    const appB = join(root, "team-b", "app");
    mkdirSync(appA, { recursive: true });
    mkdirSync(appB, { recursive: true });

    const data = new DataDir(root);
    const workspaces = new Workspaces(data, root);
    const rpc = new RpcRegistry();
    const streams = new StreamRegistry();
    workspaces.register(rpc, streams);

    workspaces.syncReferencedSessions(
      [
        { sessionId: "s-a", cwd: appA, title: "app" },
        { sessionId: "s-b", cwd: appB, title: "app" },
      ],
      new Map([
        ["s-a", appA],
        ["s-b", appB],
      ]),
      new Set(),
      [
        { name: "app", rootPaths: [appA] },
        { name: "app", rootPaths: [appB] },
      ],
    );

    const wsA = workspaces.byPath(appA);
    const wsB = workspaces.byPath(appB);
    assert.ok(wsA && wsB);
    assert.equal(wsA.origin, "codexhost");

    const renamed = await rpc.dispatch("workspace/rename", {
      args: { request: { workspaceId: wsA.workspaceId, title: "  Storefront App  " } },
    });
    assert.ok(renamed.ok, renamed.ok ? undefined : renamed.error.message);
    assert.equal(
      (renamed.value as { workspace: { title: string; path: string } }).workspace.title,
      "Storefront App",
    );
    assert.equal(
      (renamed.value as { workspace: { title: string; path: string } }).workspace.path,
      appA,
    );

    // Subsequent referenced syncs and session attachments must preserve the display alias.
    workspaces.syncReferencedSessions(
      [
        { sessionId: "s-a", cwd: appA, title: "app" },
        { sessionId: "s-b", cwd: appB, title: "app" },
      ],
      new Map([
        ["s-a", appA],
        ["s-b", appB],
      ]),
      new Set(),
      [
        { name: "app", rootPaths: [appA] },
        { name: "app", rootPaths: [appB] },
      ],
    );
    workspaces.attachReferencedSession("s-a-2", appA, "Legacy Desktop Title");
    assert.equal(workspaces.byPath(appA)?.title, "Storefront App");
    assert.equal(workspaces.byPath(appA)?.path, appA);

    await workspaces.updateWorkspace(wsA.workspaceId, { title: "New Storefront" });
    assert.equal(workspaces.byPath(appA)?.title, "New Storefront");

    // Reloading from disk (simulated restart) preserves the custom title through sync.
    const reloaded = new Workspaces(new DataDir(root), root);
    reloaded.syncReferencedSessions(
      [
        { sessionId: "s-a", cwd: appA, title: "app" },
        { sessionId: "s-b", cwd: appB, title: "app" },
      ],
      new Map([
        ["s-a", appA],
        ["s-b", appB],
      ]),
      new Set(),
      [
        { name: "app", rootPaths: [appA] },
        { name: "app", rootPaths: [appB] },
      ],
    );
    assert.equal(reloaded.byPath(appA)?.title, "New Storefront");
    assert.equal(reloaded.byPath(appA)?.path, appA);

    // Restoring back to the default folder name works and persists across syncs.
    const reloadedRpc = new RpcRegistry();
    reloaded.register(reloadedRpc, new StreamRegistry());
    const restored = await reloadedRpc.dispatch("workspace/rename", {
      args: { request: { workspaceId: wsA.workspaceId, title: "app" } },
    });
    assert.ok(restored.ok, restored.ok ? undefined : restored.error.message);
    reloaded.syncReferencedSessions(
      [{ sessionId: "s-a", cwd: appA, title: "Legacy Desktop Title" }],
      new Map([["s-a", appA]]),
      new Set(),
      [{ name: "Legacy Desktop Title", rootPaths: [appA] }],
    );
    assert.equal(reloaded.byPath(appA)?.title, "app");

    // Deleting the workspace cleans up persisted customTitles metadata.
    const deleted = await reloadedRpc.dispatch("workspace/delete", {
      args: { request: { workspaceId: wsA.workspaceId } },
    });
    assert.ok(deleted.ok);
    const saved = JSON.parse(readFileSync(data.path("workspaces.json"), "utf8")) as {
      customTitles?: Record<string, string>;
    };
    assert.equal(saved.customTitles?.[wsA.workspaceId], undefined);
  });

  it("rejects empty or whitespace-only workspace titles", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ws-empty-name-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, "demo");
    mkdirSync(folder, { recursive: true });

    const workspaces = new Workspaces(new DataDir(root), root);
    const rpc = new RpcRegistry();
    workspaces.register(rpc, new StreamRegistry());
    const created = workspaces.create(folder).workspace;

    const reply = await rpc.dispatch("workspace/rename", {
      args: { request: { workspaceId: created.workspaceId, title: "   " } },
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, "workspace/invalid-name");
    assert.equal(workspaces.get(created.workspaceId)?.title, "demo");
  });

  it("holds a restored default native name if legacy Desktop labels mask project/update, then yields to newer Desktop renames", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ws-native-reset-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, "app");
    mkdirSync(folder, { recursive: true });

    let nativeName = "Old Alias";
    const legacyDesktopLabel = "Old Alias";
    const data = new DataDir(root);
    const workspaces = new Workspaces(data, root);
    const rpc = new RpcRegistry();
    const streams = new StreamRegistry();

    const refresh = async () => {
      // Simulate native-workspace-snapshot masking basename(root) with a stale legacy Desktop label.
      const effectiveName = nativeName === "app" ? legacyDesktopLabel : nativeName;
      workspaces.syncNativeProjects(
        [{ id: "proj-1", name: effectiveName, rootPaths: [folder] }],
        new Map(),
        {},
        new Map(),
      );
    };

    const host = {
      request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
        if (method === "project/update") {
          nativeName = String(params.name);
          return { project: { id: "proj-1", name: nativeName } } as T;
        }
        throw new Error(`Unexpected method: ${method}`);
      },
    };

    workspaces.register(
      rpc,
      streams,
      nativeProjectCommands(host, workspaces, refresh, async () => {}),
    );
    await refresh();

    const workspaceId = nativeProjectWorkspaceId("proj-1");
    assert.equal(workspaces.get(workspaceId)?.title, "Old Alias");

    // Restoring default name "app" succeeds even though snapshot falls back to "Old Alias".
    const resetReply = await rpc.dispatch("workspace/rename", {
      args: { request: { workspaceId, title: "app" } },
    });
    assert.ok(resetReply.ok, resetReply.ok ? undefined : resetReply.error.message);
    assert.equal(workspaces.get(workspaceId)?.title, "app");

    // Survives subsequent native refreshes while legacy Desktop label stays unchanged.
    await refresh();
    assert.equal(workspaces.get(workspaceId)?.title, "app");

    // Automatically yields once Desktop/native changes the project name to something newer.
    nativeName = "Desktop New Name";
    await refresh();
    assert.equal(workspaces.get(workspaceId)?.title, "Desktop New Name");
    const saved = JSON.parse(readFileSync(data.path("workspaces.json"), "utf8")) as {
      nativeTitleOverrides?: Record<string, unknown>;
    };
    assert.equal(saved.nativeTitleOverrides, undefined);
  });
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { nativeProjectCommands } from "../src/ch-project-commands.ts";
import { defaultWebDataDirectory, resolveWebBundledPluginSource } from "../src/data-paths.ts";
import { registerMisc } from "../src/misc.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

it("defaults to the Web subdirectory of the Host data root", () => {
  assert.equal(defaultWebDataDirectory(), join(homedir(), ".codexhost", "web"));
  assert.equal(defaultWebDataDirectory("custom-host"), resolve("custom-host", "web"));
});

it("resolves bundled plugin source from CLI flags without inheriting user plugin env vars", () => {
  const defaultRoot = resolve("bundled-plugins");
  assert.equal(resolveWebBundledPluginSource({}, defaultRoot), defaultRoot);
  assert.equal(
    resolveWebBundledPluginSource({ adapters: "custom-adapters" }, defaultRoot),
    resolve("custom-adapters"),
  );
  assert.equal(
    resolveWebBundledPluginSource(
      { "ch-plugins": "explicit-plugins", adapters: "custom-adapters" },
      defaultRoot,
    ),
    resolve("explicit-plugins"),
  );
});

it("expands only ~, ~/, and ~\\ to home across workspace, project, and directory picker paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-tilde-path-"));
  const fakeHome = join(root, "home");
  const subDir = join(fakeHome, "sub");
  const decoyBobRepo = join(fakeHome, "bob", "repo");
  const dataDir = join(root, "data");
  mkdirSync(subDir, { recursive: true });
  mkdirSync(decoyBobRepo, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(root, { recursive: true, force: true });
  });

  const workspaces = new Workspaces(new DataDir(dataDir), fakeHome);
  assert.equal(workspaces.create("~").workspace.path, resolve(fakeHome));
  assert.equal(workspaces.create("~/sub").workspace.path, resolve(subDir));
  assert.equal(workspaces.create("~\\sub").workspace.path, resolve(subDir));
  for (const invalid of ["~bob", "~bob/repo", "~bob\\repo"]) {
    assert.throws(
      () => workspaces.create(invalid),
      (error: unknown) => error instanceof RpcError && error.code === "workspace/invalid-path",
      `Workspaces.create must reject ${invalid}`,
    );
  }

  const createdRoots: string[] = [];
  const nativeWorkspaces = new Workspaces(new DataDir(join(root, "native-data")), fakeHome);
  const commands = nativeProjectCommands(
    {
      request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
        if (method === "codexhost/workspace/read") return { projects: [] } as T;
        if (method === "project/create") {
          const roots = params.roots as Array<{ path: string }>;
          createdRoots.push(roots[0]!.path);
          return { project: { id: `proj-${createdRoots.length}` } } as T;
        }
        throw new Error(`unexpected method: ${method}`);
      },
    },
    nativeWorkspaces,
    async () => {
      nativeWorkspaces.syncNativeProjects(
        createdRoots.map((path, index) => ({
          id: `proj-${index + 1}`,
          name: path,
          rootPaths: [path],
        })),
        new Map(),
        {},
        new Map(),
      );
    },
    async () => {},
  );
  assert.equal((await commands.create("~"))?.workspace.path, resolve(fakeHome));
  assert.equal((await commands.create("~/sub"))?.workspace.path, resolve(subDir));
  assert.equal((await commands.create("~\\sub"))?.workspace.path, resolve(subDir));
  const createdBeforeInvalid = createdRoots.length;
  for (const invalid of ["~bob", "~bob/repo", "~bob\\repo"]) {
    await assert.rejects(
      () => commands.create(invalid),
      (error: unknown) => error instanceof RpcError && error.code === "workspace/invalid-path",
      `nativeProjectCommands.create must reject ${invalid}`,
    );
  }
  assert.equal(createdRoots.length, createdBeforeInvalid);

  const rpc = new RpcRegistry();
  registerMisc(rpc, { events: new EventHub(fakeHome) });
  for (const [input, expected] of [
    ["~", resolve(fakeHome)],
    ["~/sub", resolve(subDir)],
    ["~\\sub", resolve(subDir)],
  ] as const) {
    const reply = await rpc.dispatch("directoryPicker/list", { args: { path: input } });
    assert.ok(reply.ok, reply.ok ? undefined : reply.error.message);
    assert.equal((reply.value as { path: string }).path, expected);
  }
  for (const [input, decoy] of [
    ["~bob", resolve(join(fakeHome, "bob"))],
    ["~bob/repo", resolve(decoyBobRepo)],
    ["~bob\\repo", resolve(decoyBobRepo)],
  ] as const) {
    const reply = await rpc.dispatch("directoryPicker/list", { args: { path: input } });
    if (reply.ok) {
      assert.equal((reply.value as { path: string }).path, resolve(input));
      assert.notEqual((reply.value as { path: string }).path, decoy);
    } else {
      assert.equal(reply.error.code, "directory-picker/unreadable");
      assert.notEqual((reply.error.details as { path?: string }).path, decoy);
    }
  }
});

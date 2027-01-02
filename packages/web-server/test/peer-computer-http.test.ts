import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { computerIdentity, signComputer, verifyComputer } from "../src/peer-computer-identity.ts";
import assert from "node:assert/strict";
import {
  rename,
  readFile,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import {
  peerComputerSettingsSchema,
  PEER_COMPUTER_SETTINGS_FILE,
} from "@codexhost/shared-contracts";
import {
  defaultDriverCandidates,
  driverLaunch,
  isPermissionsPending,
  resolveDriverPath,
  ensureMacosCuaDriver,
} from "../src/peer-computer-driver.ts";
import {
  createWindowsShellResolver,
  PeerComputerService,
  servePeerComputer,
} from "../src/peer-computer-http.ts";

function windowsLauncher() {
  const configured = process.env.CODEXHOST_LAUNCHER_EXECUTABLE;
  if (configured && isAbsolute(configured)) return configured;

  // Cargo reports the actual executable even with a custom target directory or triple.
  const cwd = resolve(import.meta.dirname, "../../..");
  const output = execFileSync(
    "cargo",
    ["build", "--locked", "-p", "codexhost-launcher", "--bin=codexhost", "--message-format=json"],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  for (const line of output.trim().split("\n")) {
    const artifact = JSON.parse(line) as { target?: { name: string }; executable?: string };
    if (artifact.target?.name === "codexhost" && artifact.executable) {
      return artifact.executable;
    }
  }
  throw new Error("Cargo did not produce the Windows codexhost launcher");
}

const launcher = process.platform === "win32" ? windowsLauncher() : undefined;

async function withService(
  settings: Record<string, unknown> | undefined,
  run: (post: (body: unknown, method?: string) => Promise<[number, unknown]>) => Promise<void>,
  resolvePeerNodeId: (hostId: string) => string | undefined = () => undefined,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-peer-computer-"));
  const identity = await computerIdentity(dir, launcher);
  const id = (settings?.allowedPeerIds as string[] | undefined)?.[0];
  const nodeId = id ? (resolvePeerNodeId("remote-peer:" + id) ?? id) : "unknown";
  const config = id
    ? {
        version: 2,
        peers: {
          [id]: {
            nodeId,
            label: id,
            grantId: randomUUID(),
            manual: false,
            publicKey: identity.publicKey,
            capabilities: { ...(settings?.capabilities as object), clipboard: false },
            updatedAt: 1,
            allowedRoots: settings?.allowedRoots,
            driverPath: settings?.driverPath,
          },
        },
      }
    : settings;
  if (config) await writeFile(join(dir, PEER_COMPUTER_SETTINGS_FILE), JSON.stringify(config));
  const service = new PeerComputerService(
    dir,
    undefined,
    () => "target",
    () => ({ nodeId, computerPublicKey: identity.publicKey }),
    launcher,
  );
  const server = createServer((req, res) => void servePeerComputer(req, res, service));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/peer/v1/computer`;
  try {
    await run(async (body, method = "POST") => {
      const response = await fetch(url, {
        method,
        headers: signComputer(identity.key, "target", JSON.stringify(body) ?? ""),
        ...(method === "POST"
          ? { body: typeof body === "string" ? body : JSON.stringify(body) }
          : {}),
      });
      return [response.status, await response.json()];
    });
  } finally {
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

test("a computer without owner opt-in refuses even signed status requests", async () => {
  await withService(undefined, async (post) => {
    const [, status] = await post({ operation: "status", hopCount: 1, sourceId: "peer-a" });
    assert.equal((status as { error: { code: string } }).error.code, "disabled");
    for (const request of [
      { operation: "tools", hopCount: 1, sourceId: "peer-a" },
      { operation: "call", hopCount: 1, sourceId: "peer-a", tool: "list_windows", arguments: {} },
    ]) {
      const [status, body] = await post(request);
      assert.equal(status, 200);
      assert.deepEqual((body as { error: { code: string } }).error.code, "disabled");
    }
  });
});

test("malformed, oversized and relayed requests never reach the driver", async () => {
  await withService({ version: 1, enabled: true, updatedAt: 0 }, async (post) => {
    const cases: Array<[unknown, string | undefined, number]> = [
      [undefined, "GET", 405],
      ["{", undefined, 400],
      [{ operation: "call", hopCount: 1 }, undefined, 400],
      [{ operation: "tools", hopCount: 1, sourceId: "peer-a", tool: "click" }, undefined, 400],
      [{ operation: "tools", hopCount: 2 }, undefined, 403],
      ["x".repeat(256 * 1024 + 1), undefined, 413],
    ];
    for (const [body, method, expected] of cases) {
      const [status, reply] = await post(body, method);
      assert.equal(status, expected, JSON.stringify(body)?.slice(0, 60));
      assert.equal((reply as { error: { code: string } }).error.code, "invalidRequest");
    }
  });
});

test("an enabled computer with a missing driver reports driverMissing", async () => {
  await withService(
    {
      version: 1,
      capabilities: { gui: true, terminal: false, files: false },
      allowedPeerIds: ["peer-a"],
      allowedRoots: [],
      updatedAt: 0,
      driverPath: join(tmpdir(), "codexhost-missing-cua-driver"),
    },
    async (post) => {
      const [status, body] = await post({ operation: "tools", hopCount: 1, sourceId: "peer-a" });
      assert.equal(status, 200);
      assert.equal((body as { error: { code: string } }).error.code, "driverMissing");
    },
  );
});

test("exec and files require their separate capability and stay inside allowed roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-computer-root-"));
  try {
    await withService(
      {
        version: 1,
        capabilities: { gui: false, terminal: true, files: true },
        allowedPeerIds: ["peer-a"],
        allowedRoots: [root],
        updatedAt: 1,
      },
      async (post) => {
        const exec = await post({
          operation: "exec",
          hopCount: 1,
          sourceId: "peer-a",
          command: "echo hello",
          cwd: root,
        });
        const stdout = (exec[1] as { value: { stdout: string } }).value.stdout;
        assert.equal(stdout.replace("\r\n", "\n"), "hello\n");
        const write = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "write",
          path: join(root, "note.txt"),
          data: Buffer.from("hello").toString("base64"),
        });
        assert.equal((write[1] as { value: { written: boolean } }).value.written, true);
        const read = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "read",
          path: join(root, "note.txt"),
        });
        assert.equal(
          Buffer.from((read[1] as { value: { data: string } }).value.data, "base64").toString(),
          "hello",
        );
        const escaped = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "list",
          path: join(root, ".."),
        });
        assert.equal((escaped[1] as { error: { code: string } }).error.code, "policyDenied");
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorizes the controlling node through the remote-peer host id and supports terminal-only mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-computer-root-"));
  try {
    await withService(
      {
        version: 1,
        capabilities: { gui: false, terminal: true, files: false },
        allowedPeerIds: ["remote-peer-id"],
        allowedRoots: [root],
        updatedAt: 1,
      },
      async (post) => {
        const [, status] = await post({
          operation: "status",
          hopCount: 1,
          sourceId: "controller-node-id",
        });
        const { value } = status as {
          value: {
            protocolSupported: boolean;
            enabled: boolean;
            driverReady: boolean;
            shells: unknown[];
          };
        };
        assert.equal(value.protocolSupported, true);
        assert.equal(value.enabled, true);
        assert.equal(value.driverReady, false);
        assert(value.shells.length > 0);
        const authorized = await post({
          operation: "exec",
          hopCount: 1,
          sourceId: "controller-node-id",
          command: "echo node-ok",
          cwd: root,
        });
        const stdout = (authorized[1] as { value: { stdout: string } }).value.stdout;
        assert.equal(stdout.replace("\r\n", "\n"), "node-ok\n");
        const unauthorized = await post({
          operation: "exec",
          hopCount: 1,
          sourceId: "other-node-id",
          command: "echo nope",
          cwd: root,
        });
        assert.equal(
          (unauthorized[1] as { error: { code: string } }).error.code,
          "unauthorizedPeer",
        );
      },
      (hostId) => (hostId === "remote-peer:remote-peer-id" ? "controller-node-id" : undefined),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("files reject a symlink that resolves outside an authorized root", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-computer-root-"));
  const outside = await mkdtemp(join(tmpdir(), "peer-computer-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "secret");
    const link = join(root, "link.txt");
    if (process.platform === "win32") {
      // Junctions exercise the same root boundary without requiring Developer Mode.
      await symlink(outside, link, "junction");
    } else {
      await symlink(join(outside, "secret.txt"), link);
    }
    await withService(
      {
        version: 1,
        capabilities: { gui: false, terminal: false, files: true },
        allowedPeerIds: ["peer-a"],
        allowedRoots: [root],
        updatedAt: 1,
      },
      async (post) => {
        const response = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "read",
          path: process.platform === "win32" ? join(link, "secret.txt") : link,
        });
        assert.equal((response[1] as { error: { code: string } }).error.code, "policyDenied");
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("files support UTF-8 text and protect non-empty directory deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-computer-text-"));
  try {
    await withService(
      {
        version: 1,
        capabilities: { gui: false, terminal: true, files: true },
        allowedPeerIds: ["peer-a"],
        allowedRoots: [root],
        updatedAt: 1,
      },
      async (post) => {
        const note = join(root, "中文.txt");
        const write = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "write",
          path: note,
          text: "第一行\n第二行",
          encoding: "utf8",
        });
        assert.equal((write[1] as { value: { encoding: string } }).value.encoding, "utf8");
        const read = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "read",
          path: note,
          encoding: "utf8",
          lineStart: 2,
          lineEnd: 2,
        });
        assert.equal(
          JSON.stringify(read[1]),
          JSON.stringify({
            ok: true,
            value: {
              path: note,
              text: "第二行",
              encoding: "utf8",
              bytes: Buffer.byteLength("第二行"),
              truncated: false,
            },
          }),
        );
        const folder = join(root, "folder");
        await mkdir(folder);
        await writeFile(join(folder, "keep.txt"), "keep");
        const denied = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "delete",
          path: folder,
        });
        assert.equal((denied[1] as { error: { code: string } }).error.code, "policyDenied");
        const deleted = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "peer-a",
          fileAction: "delete",
          path: folder,
          recursive: true,
        });
        assert.equal((deleted[1] as { value: { deleted: boolean } }).value.deleted, true);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("macOS relays to CuaDriver.app while other platforms own the runtime", () => {
  const help = "Options:\n  --direct  Own the runtime\n  --legacy-mcp";
  assert.deepEqual(driverLaunch("darwin", help), {
    args: ["mcp", "--legacy-mcp"],
    embedded: false,
  });
  for (const platform of ["win32", "linux"] as const) {
    assert.deepEqual(driverLaunch(platform, help), {
      args: ["mcp", "--legacy-mcp", "--direct"],
      embedded: true,
    });
  }
  assert.deepEqual(driverLaunch("win32", "--legacy-mcp"), {
    args: ["mcp", "--legacy-mcp"],
    embedded: false,
  });
  const text = (value: string) => [{ type: "text", text: value }];
  assert.equal(isPermissionsPending({ isError: true, content: text("permissions_pending") }), true);
  assert.equal(
    isPermissionsPending({ isError: true, content: text("permissions_pending=false") }),
    false,
  );
  assert.equal(
    isPermissionsPending({
      isError: true,
      structuredContent: { error: { code: "permissions_pending" } },
    }),
    true,
  );
  assert.equal(isPermissionsPending({ content: text("permissions_pending") }), false);
  assert.equal(
    isPermissionsPending({ isError: true, content: text("direct_capture_consent_required") }),
    false,
  );
});

test("uses the bundled Windows driver before legacy installs", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexhost-cua-driver-"));
  const bundled = join(root, "resources", "cua-driver", "cua-driver.exe");
  const driverDirectory = join(root, "resources", "cua-driver");
  await mkdir(driverDirectory, { recursive: true });
  await writeFile(bundled, "driver");
  await writeFile(join(driverDirectory, "cua-driver-uia.exe"), "uia");
  await writeFile(join(driverDirectory, "cua_driver_sdk.dll"), "sdk");
  await writeFile(join(driverDirectory, "cua_driver_node_runtime.node"), "node");
  try {
    assert.equal(defaultDriverCandidates("win32", root)[0], bundled);
    assert.equal(resolveDriverPath(undefined, "win32", root), bundled);
    assert.equal(resolveDriverPath(join(root, "missing.exe"), "win32", root), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finds the official CuaDriver.app before legacy macOS CLI paths", () => {
  const candidates = defaultDriverCandidates("darwin", "/package-root");
  assert.equal(candidates[0], join("/Applications/CuaDriver.app", "Contents/MacOS/cua-driver"));
});

test("preserves an invalid existing app and rejects corrupt downloads", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cu-app-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const check = async () => {};
  await assert.rejects(
    ensureMacosCuaDriver(check, dir, async () => new Response("bad"), undefined, "arm64"),
    /SHA-256/,
  );
  const fakeBinary = join(dir, "CuaDriver.app", "Contents", "MacOS", "cua-driver");
  await mkdir(join(dir, "CuaDriver.app", "Contents", "MacOS"), { recursive: true });
  await writeFile(fakeBinary, "unsigned fixture");
  await assert.rejects(
    ensureMacosCuaDriver(check, dir, async () => {
      throw Error("unexpected download");
    }),
    /preserved/,
  );
  assert.equal(await readFile(fakeBinary, "utf8"), "unsigned fixture");
});

test("queued calls recheck cancellation and owner settings before starting the driver", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "peer-queue-"));
  const { key, publicKey } = await computerIdentity(dir, launcher);
  const service = new PeerComputerService(
    dir,
    undefined,
    () => "target",
    () => ({ nodeId: "peer-a", computerPublicKey: publicKey }),
    launcher,
  );
  t.after(async () => {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settings = {
    version: 1 as const,
    capabilities: { gui: true, terminal: false, files: false },
    allowedPeerIds: ["peer-a"],
    allowedRoots: [],
    updatedAt: 1,
    driverPath: join(dir, "missing"),
  };
  const grantId = randomUUID();
  let reads = 0;
  service.settings = async () => {
    const snapshot = {
      version: 2 as const,
      peers: {
        "peer-a": {
          nodeId: "peer-a",
          label: "A",
          grantId,
          manual: false,
          publicKey,
          updatedAt: settings.updatedAt,
          allowedRoots: [],
          driverPath: settings.driverPath,
          capabilities: { ...settings.capabilities, clipboard: false },
        },
      },
    };
    if (++reads === 2) {
      blocked.resolve();
      await release.promise;
    }
    return snapshot;
  };
  const request = { operation: "call" as const, tool: "click", hopCount: 1, sourceId: "peer-a" };
  const invoke = (signal = new AbortController().signal) =>
    service.handle(
      request,
      JSON.stringify(request),
      signComputer(key, "target", JSON.stringify(request)),
      signal,
    );
  const first = invoke();
  await blocked.promise;
  const controller = new AbortController();
  const cancelled = invoke(controller.signal);
  const revoked = invoke();
  controller.abort();
  settings.capabilities.gui = false;
  settings.updatedAt = 2;
  release.resolve();
  const codes = await Promise.all(
    [first, cancelled, revoked].map(async (reply) => {
      const result = await reply;
      return result.ok ? "unexpected success" : result.error.code;
    }),
  );
  assert.deepEqual(codes, ["disabled", "timeout", "disabled"]);
  settings.capabilities.gui = true;
  await Promise.all([service.close(), service.close()]);
  const late = await invoke();
  assert.equal(!late.ok && late.error.code, "disabled");
});

test("Windows checks launchability and shares probes across concurrent requests", async () => {
  const calls: string[] = [];
  const resolveShell = createWindowsShellResolver(async (shell) => {
    calls.push(shell.file);
    return shell.name === "powershell";
  });
  const results = await Promise.all([resolveShell(), resolveShell()]);
  assert.deepEqual(
    results.map((shell) => shell.name),
    ["powershell", "powershell"],
  );
  assert.match(results[0].prefix!, /UTF8Encoding/);
  await assert.rejects(resolveShell("pwsh"), /cannot start/);
  assert.deepEqual(calls, ["pwsh.exe", "powershell.exe", "pwsh.exe"]);
});
test("Windows prefers working pwsh, honors explicit choice, falls back to cmd and fails closed", async () => {
  const all = createWindowsShellResolver(async () => true);
  assert.equal((await all()).name, "pwsh");
  assert.equal((await all("powershell")).name, "powershell");
  const cmd = createWindowsShellResolver(async (shell) => shell.name === "cmd");
  assert.equal((await cmd()).name, "cmd");
  await assert.rejects(cmd("bash"), /not supported/);
  await assert.rejects(createWindowsShellResolver(async () => false)(), /No usable/);
});

test("signed device identity persists, binds the target and body and consumes each nonce once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { key, publicKey } = await computerIdentity(dir, launcher);
  assert.equal((await computerIdentity(dir, launcher)).publicKey, publicKey);
  const body = JSON.stringify({ operation: "status", sourceId: "a" });
  const headers = signComputer(key, "target", body);
  assert.equal(verifyComputer(dir, publicKey, "target", body, {}), false);
  assert.equal(verifyComputer(dir, publicKey, "other", body, headers), false);
  assert.equal(verifyComputer(dir, publicKey, "target", body + " ", headers), false);
  assert.equal(
    verifyComputer(
      dir,
      publicKey,
      "target",
      body,
      signComputer(key, "target", body, Date.now() - 61000),
    ),
    false,
  );
  assert.equal(verifyComputer(dir, publicKey, "target", body, headers), true);
  assert.equal(verifyComputer(dir, publicKey, "target", body, headers), false);
});

test("invalid writes, protected roots, existing destinations and clipboard default deny preserve data", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "controlled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nested = join(root, "folder", "nested");
  await mkdir(nested, { recursive: true });
  const path = join(root, "original");
  const destination = join(root, "other");
  await writeFile(path, "original");
  await writeFile(destination, "other");
  await withService(
    {
      allowedPeerIds: ["a"],
      allowedRoots: [root, nested],
      capabilities: { files: true, gui: true, terminal: false },
    },
    async (post) => {
      const invoke = async (fields: object) => {
        const [, result] = await post({
          operation: "files",
          hopCount: 1,
          sourceId: "a",
          ...fields,
        });
        return result as { ok: boolean; error?: { code: string } };
      };
      for (const bad of [
        {},
        { text: "", data: "" },
        { text: "abc", encoding: "base64" },
        { data: "AA==", encoding: "utf8" },
        { data: "bad!" },
      ]) {
        assert.equal(
          (await invoke({ fileAction: "write", path, ...bad })).error?.code,
          "invalidRequest",
        );
        assert.equal(await readFile(path, "utf8"), "original");
      }
      for (const dir of [root, join(root, "folder"), nested]) {
        assert.equal(
          (await invoke({ fileAction: "delete", path: dir, recursive: true })).error?.code,
          "policyDenied",
        );
        assert.equal(
          (await invoke({ fileAction: "move", path: dir, destination: join(root, "new") })).error
            ?.code,
          "policyDenied",
        );
      }
      assert.equal(
        (await invoke({ fileAction: "move", path, destination })).error?.code,
        "policyDenied",
      );
      assert.equal(await readFile(destination, "utf8"), "other");
      assert.equal((await invoke({ fileAction: "write", path, text: "" })).ok, true);
      assert.equal(await readFile(path, "utf8"), "");
      assert.equal(
        (await invoke({ operation: "call", tool: "clipboard_read" })).error?.code,
        "capabilityDisabled",
      );
      assert.equal(
        (await invoke({ operation: "call", tool: "run_steps" })).error?.code,
        "toolNotFound",
      );
      const from = join(root, "dir");
      await mkdir(from);
      assert.equal(
        (await invoke({ fileAction: "move", path: from, destination: join(root, "renamed") })).ok,
        true,
      );
    },
  );
});

test(
  "revocation cancels both concurrent commands and their children but leaves a second device active",
  { skip: process.platform === "win32", timeout: 10000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "revoke-"));
    const devices = new Map<string, Awaited<ReturnType<typeof computerIdentity>>>();
    const service = new PeerComputerService(
      dir,
      undefined,
      () => "target",
      (host) => {
        const id = host.slice("remote-peer:".length);
        return { nodeId: id, computerPublicKey: devices.get(id)?.publicKey };
      },
      launcher,
    );
    t.after(async () => {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    });
    const peers: Record<string, unknown> = {};
    for (const id of ["one", "two"]) {
      const folder = join(dir, id);
      await mkdir(folder);
      const identity = await computerIdentity(folder, launcher);
      devices.set(id, identity);
      peers[id] = {
        label: id,
        nodeId: id,
        publicKey: identity.publicKey,
        grantId: randomUUID(),
        manual: false,
        capabilities: { terminal: true, gui: false, clipboard: false, files: false },
        allowedRoots: [dir],
        updatedAt: 1,
      };
    }
    const save = () =>
      writeFile(join(dir, PEER_COMPUTER_SETTINGS_FILE), JSON.stringify({ version: 2, peers }));
    await save();
    const invoke = (sourceId: string, command: string) => {
      const body = {
        operation: "exec" as const,
        sourceId,
        command,
        hopCount: 1,
        shell: "sh" as const,
      };
      const raw = JSON.stringify(body);
      return service.handle(
        body,
        raw,
        signComputer(devices.get(sourceId)!.key, "target", raw),
        new AbortController().signal,
      );
    };
    const jobs = ["alpha", "beta"].map((name) =>
      invoke("one", "sleep 6 & echo $! > " + name + "; wait"),
    );
    const other = invoke("two", "sleep 1; printf done");
    const ids: number[] = [];
    for (const name of ["alpha", "beta"]) {
      for (let n = 0; n < 100; n++) {
        const pid = Number(await readFile(join(dir, name), "utf8").catch(() => ""));
        if (pid > 1) {
          ids.push(pid);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    assert.equal(ids.length, 2);
    delete peers.one;
    const temp = join(dir, "new.json");
    await writeFile(temp, JSON.stringify({ version: 2, peers }));
    await rename(temp, join(dir, PEER_COMPUTER_SETTINGS_FILE));
    for (const result of await Promise.all(jobs))
      assert.equal(!result.ok && result.error.code, "disabled");
    for (const pid of ids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal((await other).ok, true);
    const final = invoke("two", "echo ready > marker; sleep 5");
    for (let i = 0; i < 100 && !(await readFile(join(dir, "marker"), "utf8").catch(() => "")); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await readFile(join(dir, "marker"), "utf8")).trim(), "ready");
    let completed = false;
    void final.then(() => {
      completed = true;
    });
    await service.close();
    assert(completed);
    const stopped = await final;
    assert.equal(!stopped.ok && stopped.error.code, "disabled");
  },
);

test("bridge signs against the receiving node and expires the pin after key change or unpair", async (t) => {
  const { authorizedComputerHosts, handlePeerComputerBridgeRequest } =
    await import("../src/peer-computer-client.ts");
  const { servePeerV1Request } = await import("../src/peer-v1-http.ts");
  const root = await mkdtemp(join(tmpdir(), "computer-bridge-"));
  const data = join(root, "web");
  await mkdir(data);
  const source = join(root, "source");
  await mkdir(source);
  const a = await computerIdentity(source, launcher),
    b = await computerIdentity(data, launcher);
  let live = a.publicKey;
  const service = new PeerComputerService(
    data,
    undefined,
    () => "node-b",
    (id) =>
      id === "remote-peer:record-a" ? { nodeId: "node-a", computerPublicKey: live } : undefined,
    launcher,
  );
  const config = {
    version: 2,
    peers: {
      "record-a": {
        label: "A",
        nodeId: "node-a",
        publicKey: a.publicKey,
        grantId: randomUUID(),
        manual: false,
        allowedRoots: [root],
        capabilities: { files: true, gui: false, terminal: false, clipboard: false },
        updatedAt: 1,
      },
    },
  };
  const grant = () => writeFile(join(data, PEER_COMPUTER_SETTINGS_FILE), JSON.stringify(config));
  await grant();
  const server = createServer(
    (request, response) =>
      void servePeerV1Request({
        request,
        response,
        hasAuth: true,
        sameOrigin: true,
        credential:
          request.headers.authorization === "Bearer fake-project" ? "project:fixture" : "fixture",
        pathname: "/api/peer/v1/computer",
        peerComputer: service,
      } as Parameters<typeof servePeerV1Request>[0]),
  );
  t.after(async () => {
    await service.close();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = "http://127.0.0.1:" + addr.port;
  const direct = await fetch(origin + "/api/peer/v1/computer", {
    method: "POST",
    headers: { authorization: "Bearer fake-project" },
  });
  assert.equal(direct.status, 403);
  const client = {
    record: { peerId: "record-b", token: "fixture", origin, enabled: true },
    manifest: { nodeId: "node-b", computerPublicKey: b.publicKey },
    isHttpReady: true,
    closeSignal: new AbortController().signal,
    outboundFetchOptions: () => ({ allowLoopback: true }),
  };
  const manager = { client: () => client, selfNodeId: () => "node-a" } as unknown as Parameters<
    typeof handlePeerComputerBridgeRequest
  >[1];
  const menu = () =>
    authorizedComputerHosts(
      [{ hostId: "remote-peer:record-b", name: "B", computerUse: true, delegation: false }],
      manager as Parameters<typeof authorizedComputerHosts>[1],
      a.key,
    );
  assert.equal((await menu()).length, 1);
  const invoke = (path = join(source, "fixture.txt")) =>
    handlePeerComputerBridgeRequest(
      {
        hostId: "remote-peer:record-b",
        operation: "files",
        fileAction: "read",
        path,
        encoding: "utf8",
      },
      manager,
      new AbortController().signal,
      a.key,
    );
  await writeFile(join(source, "fixture.txt"), "中文");
  const result = await invoke();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.ok && (result.value as { text: string }).text, "中文");
  const denied = await invoke(join(data, PEER_COMPUTER_SETTINGS_FILE));
  assert.equal(!denied.ok && denied.error.code, "policyDenied");
  const oversized = await handlePeerComputerBridgeRequest(
    {
      hostId: "remote-peer:record-b",
      operation: "files",
      fileAction: "write",
      path: join(source, "fixture.txt"),
      text: "中".repeat(90000),
    },
    manager,
    new AbortController().signal,
    a.key,
  );
  assert.equal(!oversized.ok && oversized.error.code, "requestTooLarge");
  assert.equal(await readFile(join(source, "fixture.txt"), "utf8"), "中文");
  client.isHttpReady = false;
  assert.equal((await menu()).length, 0);
  client.isHttpReady = true;
  assert.equal((await menu()).length, 1);
  live = b.publicKey;
  service.pairingChanged("remote-peer:record-a");
  live = a.publicKey;
  assert.equal((await invoke()).ok, false);
  assert.equal((await menu()).length, 0);
  await grant();
  service.pairingChanged("remote-peer:record-a", true);
  assert.equal((await invoke()).ok, false);
});

test("cancellation between move steps preserves source and rolls back the name reservation", async (t) => {
  const { runFileAction } = await import("../src/peer-computer-files.ts");
  const root = await mkdtemp(join(tmpdir(), "file-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "original"),
    destination = join(root, "new");
  await writeFile(path, "original");
  let checks = 0;
  await assert.rejects(
    runFileAction(
      { operation: "files", hopCount: 1, path, destination, fileAction: "move" },
      [root],
      async () => {
        if (++checks === 3) throw Error("cancelled");
      },
    ),
    /cancelled/,
  );
  assert.equal(await readFile(path, "utf8"), "original");
  await assert.rejects(readFile(destination), { code: "ENOENT" });
});

test(
  "signed timeout budget stops a sleeping command before its client deadline",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "command-timeout-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await withService(
      {
        allowedPeerIds: ["a"],
        allowedRoots: [root],
        capabilities: { terminal: true, gui: false, files: false },
      },
      async (post) => {
        const [, result] = await post({
          operation: "exec",
          sourceId: "a",
          hopCount: 1,
          command: "sleep 10",
          shell: "sh",
          timeoutMs: 2000,
        });
        assert.equal((result as { value: { timedOut: boolean } }).value.timedOut, true);
      },
    );
  },
);

test("client distinguishes unavailable, old, malformed and structured computer replies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "peer-errors-"));
  const device = await computerIdentity(root, launcher);
  let status = 404,
    body = "missing";
  const server = createServer((req, res) => {
    req.resume();
    if (body === "wait-headers") return;
    if (body === "wait-body") return res.writeHead(200).flushHeaders();
    res.writeHead(status).end(body);
  });
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const client = {
    record: {
      peerId: "fixture",
      token: "fixture",
      origin: "http://127.0.0.1:" + addr.port,
      enabled: true,
    },
    isHttpReady: false,
    manifest: { nodeId: "target", computerPublicKey: "" },
    closeSignal: new AbortController().signal,
    outboundFetchOptions: () => ({ allowLoopback: true }),
  };
  const { callPeerComputer } = await import("../src/peer-computer-client.ts");
  const result = async (timeoutMs = 2000) => {
    const reply = await callPeerComputer(
      client as unknown as Parameters<typeof callPeerComputer>[0],
      { operation: "status" },
      "source",
      { key: device.key, timeoutMs },
    );
    return !reply.ok && reply.error.code;
  };
  assert.equal(await result(), "offline");
  client.isHttpReady = true;
  assert.equal(await result(), "unsupported");
  client.manifest.computerPublicKey = device.publicKey;
  assert.equal(await result(), "unsupported");
  status = 200;
  assert.equal(await result(), "protocolError");
  for (body of ["wait-headers", "wait-body"]) assert.equal(await result(100), "timeout");
  for (const code of ["disabled", "driverFailed", "unauthorizedPeer"]) {
    body = JSON.stringify({ ok: false, error: { code, message: code } });
    assert.equal(await result(), code);
  }
});

test(
  "regrant invalidates pending A, preserves B and file deadlines stop the next mutation",
  { timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "peer-grant-"));
    const data = join(dir, "web");
    await mkdir(data);
    const service = new PeerComputerService(
      data,
      undefined,
      () => "target",
      () => undefined,
      launcher,
    );
    t.after(async () => {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    });
    const devices = new Map<string, Awaited<ReturnType<typeof computerIdentity>>>();
    const peers: Record<string, unknown> = {};
    for (const id of ["one", "two"]) {
      const folder = join(dir, id);
      await mkdir(folder);
      const identity = await computerIdentity(folder, launcher);
      devices.set(id, identity);
      peers[id] = {
        nodeId: id,
        label: id,
        grantId: randomUUID(),
        manual: true,
        publicKey: identity.publicKey,
        updatedAt: 1,
        allowedRoots: [dir],
        capabilities: { files: true, gui: false, terminal: false, clipboard: false },
      };
    }
    const settings = peerComputerSettingsSchema.parse({ version: 2, peers });
    const original = settings.peers.one!;
    const legacy = peerComputerSettingsSchema.parse({
      version: 2,
      peers: { ...peers, one: { ...original, grantId: undefined } },
    });
    assert.equal(legacy.pendingReauthorization, true);
    assert.deepEqual(Object.keys(legacy.peers), ["two"]);
    const invoke = (sourceId: string, file: string, timeoutMs = 2000) => {
      const body = {
        operation: "files" as const,
        sourceId,
        hopCount: 1,
        fileAction: "write" as const,
        path: join(dir, file),
        text: file,
        timeoutMs,
      };
      const raw = JSON.stringify(body);
      return service.handle(
        body,
        raw,
        signComputer(devices.get(sourceId)!.key, "target", raw),
        new AbortController().signal,
      );
    };
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    service.settings = async () => {
      if (++reads === 2) {
        blocked.resolve();
        await release.promise;
      }
      return structuredClone(settings);
    };
    const old = invoke("one", "old");
    await blocked.promise;
    delete settings.peers.one;
    settings.peers.one = { ...original, grantId: randomUUID() };
    const other = invoke("two", "other");
    release.resolve();
    const stale = await old;
    assert.equal(!stale.ok && stale.error.code, "disabled");
    assert.equal((await other).ok, true);
    assert.equal((await invoke("one", "new")).ok, true);
    await assert.rejects(readFile(join(dir, "old")), { code: "ENOENT" });
    reads = 0;
    service.settings = async () => {
      if (++reads === 4) await new Promise((resolve) => setTimeout(resolve, 120));
      return structuredClone(settings);
    };
    const late = await invoke("one", "late", 100);
    assert.equal(!late.ok && late.error.code, "timeout");
    await assert.rejects(readFile(join(dir, "late")), { code: "ENOENT" });
  },
);

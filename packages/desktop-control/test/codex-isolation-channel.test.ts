import type * as ChildProcess from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClientChannelDescriptor } from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  execFile: execFileMock,
}));

import {
  CodexHomeMismatchError,
  assertHostMatchesRequestedCodexHome,
  normalizeCodexHomeKey,
} from "../src/codex-home-match.js";
import { HostClientChannel, type HostClientUpdate } from "../src/host-client-channel.js";
import { ensureHostService } from "../src/host-service-launch.js";
import { requestRemoteSession } from "../src/remote-session-client.js";
import { createServer, type AddressInfo } from "node:net";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  execFileMock.mockReset();
});

function encode(frame: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(frame)}\n`);
}

it("rejects reconnecting to a Host whose nativeCodexHomeScope changed before going online", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-scope-change-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const firstEpoch = randomUUID();
  const secondEpoch = randomUUID();
  const firstDescriptor: ClientChannelDescriptor = {
    version: 1,
    pid: process.pid,
    port: 9101,
    token: randomBytes(32).toString("hex"),
    startedAt: Date.now(),
    epoch: firstEpoch,
    owner: "service",
    nativeCodexHome: "/Users/demo/.codex",
    nativeCodexHomeSource: "shared",
    nativeCodexHomeScope: "shared",
  };
  const secondDescriptor: ClientChannelDescriptor = {
    ...firstDescriptor,
    port: 9102,
    startedAt: Date.now() + 1000,
    epoch: secondEpoch,
    nativeCodexHome: "/Users/demo/.codexhost/codex-isolated",
    nativeCodexHomeSource: "isolated",
    nativeCodexHomeScope: "0123456789abcdef0123456789abcdef",
  };
  const descriptorFile = path.join(directory, `host-${process.pid}.json`);
  await writeFile(descriptorFile, JSON.stringify(firstDescriptor), { mode: 0o600 });

  let boundScope: string | undefined;
  const changedScopes: string[] = [];
  const channel = new HostClientChannel(directory, firstDescriptor, undefined, {
    validateDescriptor: (descriptor) => {
      const scope = descriptor.nativeCodexHomeScope ?? "shared";
      if (boundScope === undefined) {
        boundScope = scope;
        return true;
      }
      if (scope !== boundScope) {
        changedScopes.push(scope);
        return false;
      }
      return true;
    },
  });
  cleanup.push(() => channel.close());

  const dropFirstStream = Promise.withResolvers<void>();
  const secondStreamConnected = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    if (url.port === String(firstDescriptor.port)) {
      let reads = 0;
      return {
        ok: true,
        body: {
          getReader: () => ({
            async read() {
              if (reads++ === 0) {
                return {
                  done: false,
                  value: encode({
                    type: "hello",
                    version: 1,
                    cursor: { epoch: firstEpoch, sequence: 1 },
                    reset: true,
                  }),
                };
              }
              await dropFirstStream.promise;
              return { done: true, value: undefined };
            },
            cancel: () => Promise.resolve(),
          }),
        },
      };
    }
    secondStreamConnected.resolve();
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => ({
            done: false,
            value: encode({
              type: "hello",
              version: 1,
              cursor: { epoch: secondEpoch, sequence: 1 },
              reset: true,
            }),
          }),
          cancel: () => Promise.resolve(),
        }),
      },
    };
  });

  const updates: HostClientUpdate[] = [];
  const unsubscribe = channel.subscribe((event) => updates.push(event));
  cleanup.push(unsubscribe);

  await channel.start();
  expect(channel.nativeCodexHomeScope).toBe("shared");
  expect(updates.filter((u) => u.type === "connection" && u.online)).toHaveLength(1);

  // Swap descriptor to isolated profile and drop first stream to force reconnect.
  await writeFile(descriptorFile, JSON.stringify(secondDescriptor), { mode: 0o600 });
  dropFirstStream.resolve();
  await secondStreamConnected.promise;
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(changedScopes).toEqual([secondDescriptor.nativeCodexHomeScope]);
  // Must NEVER publish online=true or mutate verified Codex home metadata for the rejected profile.
  expect(updates.filter((u) => u.type === "connection" && u.online)).toHaveLength(1);
  expect(updates.some((u) => u.type === "connection" && !u.online)).toBe(true);
  expect(channel.nativeCodexHome).toBe(firstDescriptor.nativeCodexHome);
  expect(channel.nativeCodexHomeScope).toBe("shared");
});

it("forwards --codex-home-source and allowlists only valid CODEXHOST_MANAGED_CODEX_HOME_SOURCE", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codexhost-launch-iso-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const hostsDir = path.join(root, "client-hosts");
  await mkdir(hostsDir, { recursive: true });
  const epoch = randomUUID();
  const descriptor: ClientChannelDescriptor = {
    version: 1,
    pid: process.pid,
    port: 9199,
    token: randomBytes(32).toString("hex"),
    startedAt: Date.now(),
    epoch,
    owner: "service",
    nativeCodexHome: path.join(root, "codex-isolated"),
    nativeCodexHomeSource: "isolated",
    nativeCodexHomeScope: "0123456789abcdef0123456789abcdef",
  };
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    body: {
      getReader: () => ({
        read: async () => ({
          done: false,
          value: encode({ type: "hello", version: 1, cursor: { epoch, sequence: 0 }, reset: true }),
        }),
        cancel: () => Promise.resolve(),
      }),
    },
  }));

  let capturedArgs: string[] | undefined;
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  execFileMock.mockImplementation((_file, args, options, callback) => {
    capturedArgs = args as string[];
    capturedEnv = (options as { env?: NodeJS.ProcessEnv }).env;
    void writeFile(path.join(hostsDir, `host-${process.pid}.json`), JSON.stringify(descriptor), {
      mode: 0o600,
    }).then(() => {
      (callback as (err: null, out: { stdout: string; stderr: string }) => void)(null, {
        stdout: "",
        stderr: "",
      });
    });
  });

  await ensureHostService({
    launcher: path.join(root, "codexhost"),
    node: process.execPath,
    runtime: path.join(root, "host-runtime.mjs"),
    dataDirectory: root,
    codexHome: path.join(root, "codex-isolated"),
    codexHomeSource: "isolated",
    environment: {
      CODEXHOST_MANAGED_CODEX_HOME_SOURCE: "isolated",
      CODEXHOST_UNRELATED_SECRET: "strip-me",
    },
  });

  expect(capturedArgs).toContain("--codex-home");
  expect(capturedArgs).toContain("--codex-home-source");
  expect(capturedArgs?.[capturedArgs.indexOf("--codex-home-source") + 1]).toBe("isolated");
  expect(capturedEnv?.CODEXHOST_MANAGED_CODEX_HOME_SOURCE).toBe("isolated");
  expect(capturedEnv?.CODEXHOST_UNRELATED_SECRET).toBeUndefined();

  // A long-lived Web process must let a replacement service re-read the saved toggle.
  await rm(path.join(hostsDir, `host-${process.pid}.json`));
  await ensureHostService({
    launcher: path.join(root, "codexhost"),
    runtime: path.join(root, "host-runtime.mjs"),
    dataDirectory: root,
    environment: {
      CODEX_HOME: path.join(root, "codex-isolated"),
      CODEX_ELECTRON_USER_DATA_PATH: path.join(root, "codex-isolated-desktop"),
      CODEXHOST_MANAGED_CODEX_HOME_SOURCE: "isolated",
    },
  });
  expect(capturedArgs).not.toContain("--codex-home");
  expect(capturedEnv?.CODEX_HOME).toBeUndefined();
  expect(capturedEnv?.CODEX_ELECTRON_USER_DATA_PATH).toBeUndefined();
  expect(capturedEnv?.CODEXHOST_MANAGED_CODEX_HOME_SOURCE).toBeUndefined();

  // A shell can change the path without clearing the marker left by its parent.
  const externalHome = path.join(root, "external");
  const inheritedOverride = {
    launcher: path.join(root, "codexhost"),
    runtime: path.join(root, "host-runtime.mjs"),
    dataDirectory: root,
    environment: { CODEX_HOME: externalHome, CODEXHOST_MANAGED_CODEX_HOME_SOURCE: "isolated" },
  };
  await expect(ensureHostService(inheritedOverride)).rejects.toBeInstanceOf(CodexHomeMismatchError);
  await rm(path.join(hostsDir, `host-${process.pid}.json`));
  await ensureHostService(inheritedOverride);
  expect(capturedEnv?.CODEX_HOME).toBe(externalHome);
  expect(capturedEnv?.CODEXHOST_MANAGED_CODEX_HOME_SOURCE).toBeUndefined();

  // A caller supplying its own home must not inherit the parent's managed marker.
  vi.stubEnv("CODEX_HOME", path.join(root, "codex-isolated"));
  vi.stubEnv("CODEXHOST_MANAGED_CODEX_HOME_SOURCE", "isolated");
  vi.stubEnv("CODEX_ELECTRON_USER_DATA_PATH", path.join(root, "codex-isolated-desktop"));
  const externalLaunch = {
    launcher: path.join(root, "codexhost"),
    runtime: path.join(root, "host-runtime.mjs"),
    dataDirectory: root,
    environment: { CODEX_HOME: externalHome },
  };
  await expect(ensureHostService(externalLaunch)).rejects.toBeInstanceOf(CodexHomeMismatchError);
  await rm(path.join(hostsDir, `host-${process.pid}.json`));
  Object.assign(descriptor, {
    nativeCodexHome: externalHome,
    nativeCodexHomeSource: "environment",
  });
  await ensureHostService(externalLaunch);
  expect(capturedEnv?.CODEX_HOME).toBe(externalHome);
  expect(capturedEnv?.CODEXHOST_MANAGED_CODEX_HOME_SOURCE).toBeUndefined();
  expect(capturedEnv?.CODEX_ELECTRON_USER_DATA_PATH).toBeUndefined();
});

it("rejects ensureHostService when an online service Host runs a different explicit CODEX_HOME", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codexhost-launch-mismatch-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const hostsDir = path.join(root, "client-hosts");
  const runningHome = path.join(root, "codex-running");
  const requestedHome = path.join(root, "codex-other");
  await mkdir(hostsDir, { recursive: true });
  await mkdir(runningHome, { recursive: true });
  await mkdir(requestedHome, { recursive: true });
  const epoch = randomUUID();
  const descriptor: ClientChannelDescriptor = {
    version: 1,
    pid: process.pid,
    port: 9198,
    token: randomBytes(32).toString("hex"),
    startedAt: Date.now(),
    epoch,
    owner: "service",
    nativeCodexHome: runningHome,
    nativeCodexHomeSource: "isolated",
    nativeCodexHomeScope: "0123456789abcdef0123456789abcdef",
  };
  await writeFile(path.join(hostsDir, `host-${process.pid}.json`), JSON.stringify(descriptor), {
    mode: 0o600,
  });
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    body: {
      getReader: () => ({
        read: async () => ({
          done: false,
          value: encode({ type: "hello", version: 1, cursor: { epoch, sequence: 0 }, reset: true }),
        }),
        cancel: () => Promise.resolve(),
      }),
    },
  }));

  // Matching explicit codexHome succeeds without spawning launcher.
  await expect(
    ensureHostService({
      launcher: path.join(root, "codexhost"),
      node: process.execPath,
      runtime: path.join(root, "host-runtime.mjs"),
      dataDirectory: root,
      codexHome: runningHome,
      codexHomeSource: "isolated",
    }),
  ).resolves.toBeUndefined();
  expect(execFileMock).not.toHaveBeenCalled();

  if (process.platform === "win32") {
    await expect(
      ensureHostService({
        launcher: path.join(root, "codexhost"),
        runtime: path.join(root, "host-runtime.mjs"),
        dataDirectory: root,
        environment: { Codex_Home: requestedHome },
      }),
    ).rejects.toThrow(/does not match requested/u);
  }

  // Conflicting explicit codexHome rejects instead of silently attaching to the running Host.
  await expect(
    ensureHostService({
      launcher: path.join(root, "codexhost"),
      node: process.execPath,
      runtime: path.join(root, "host-runtime.mjs"),
      dataDirectory: root,
      codexHome: requestedHome,
      codexHomeSource: "cli",
    }),
  ).rejects.toThrow(/does not match requested/u);
  expect(execFileMock).not.toHaveBeenCalled();
});

it("preserves a literal trailing backslash in POSIX home names", () => {
  expect(normalizeCodexHomeKey("/home/demo\\", "linux")).toBe("/home/demo\\");
});

it("rejects isolated requestedSource even without an explicit requestedCodexHome path", async () => {
  await expect(
    assertHostMatchesRequestedCodexHome({}, undefined, "isolated"),
  ).rejects.toMatchObject({
    name: CodexHomeMismatchError.name,
    reason: "missing",
  });
  await expect(
    assertHostMatchesRequestedCodexHome({ nativeCodexHomeScope: "shared" }, undefined, "isolated"),
  ).rejects.toMatchObject({
    name: CodexHomeMismatchError.name,
    reason: "different",
  });
});

it("skips default .codex-global-state.json remote project metadata when requestRemoteSession receives codexHome: null", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codexhost-remote-meta-null-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const sharedCodex = path.join(root, "shared-codex");
  await mkdir(sharedCodex, { recursive: true });
  await writeFile(
    path.join(sharedCodex, ".codex-global-state.json"),
    JSON.stringify({
      "project-order": ["p1"],
      "remote-projects": [
        { id: "p1", hostId: "remote-ssh-discovered:box", label: "SharedOnly", remotePath: "/work" },
      ],
      "thread-project-assignments": {},
    }),
  );

  const nonce = randomBytes(16).toString("hex");
  const server = createServer((socket) => {
    socket.once("data", () => {
      socket.end(
        `${JSON.stringify({
          result: [{ hostId: "remote-ssh-discovered:box", displayName: "box", state: "connected" }],
        })}\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const descriptorPath = path.join(root, "desktop-runtime.json");
  await writeFile(
    descriptorPath,
    JSON.stringify({
      schema_version: 1,
      launcher_pid: process.pid,
      control_port: (server.address() as AddressInfo).port,
      nonce,
    }),
    { mode: 0o600 },
  );

  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = sharedCodex;
  cleanup.push(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  // Explicit codexHome: null must NOT fall back to process.env.CODEX_HOME.
  const unknownResult = (await requestRemoteSession({ kind: "hosts" }, descriptorPath, {
    codexHome: null,
  })) as Array<{ hostId: string; projects: unknown[] }>;
  expect(unknownResult).toEqual([
    { hostId: "remote-ssh-discovered:box", displayName: "box", state: "connected", projects: [] },
  ]);

  // Explicit codexHome path still enriches matching projects.
  const knownResult = (await requestRemoteSession({ kind: "hosts" }, descriptorPath, {
    codexHome: sharedCodex,
  })) as Array<{ hostId: string; projects: Array<{ name: string }> }>;
  expect(knownResult[0]?.projects.map((p) => p.name)).toEqual(["SharedOnly"]);
});

import { createServer, type ServerResponse } from "node:http";
import type * as ChildProcess from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { ClientChannelDescriptor } from "@codexhost/shared-contracts";

const native = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  execFile: native,
}));
import {
  ensureHostService,
  isHostClientChannelOnline,
  mergeHostServiceEnvironment,
  restartExistingHostService,
} from "../src/host-service-launch.js";
import { HostClientChannel } from "../src/host-client-channel.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  native.mockReset();
});

async function fixture(onRpc?: (response: ServerResponse) => void, busyEventRequests = 0) {
  const root = await mkdtemp(path.join(tmpdir(), "codexhost-service-discovery-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex"),
    epoch = randomUUID();
  const eventStreams = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/v1/rpc" && onRpc) {
      request.resume();
      onRpc(response);
      return;
    }
    // A saturated Host accepts the connection but cannot answer it in time.
    if (busyEventRequests > 0) {
      busyEventRequests -= 1;
      return;
    }
    eventStreams.add(response);
    response.once("close", () => eventStreams.delete(response));
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.write(
      JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 0 }, reset: true }) +
        "\n",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const descriptor: ClientChannelDescriptor = {
    version: 1,
    pid: process.pid,
    port: (server.address() as { port: number }).port,
    token,
    startedAt: Date.now(),
    epoch,
    owner: "service",
  };
  const directory = path.join(root, "client-hosts");
  await mkdir(directory);
  const save = (value: ClientChannelDescriptor) =>
    writeFile(path.join(directory, `host-${process.pid}.json`), JSON.stringify(value), {
      mode: 0o600,
    });
  const launch = {
    launcher: path.join(root, "launcher"),
    runtime: path.join(root, "host-runtime.mjs"),
    dataDirectory: root,
  };
  return {
    root,
    directory,
    descriptor,
    save,
    launch,
    disconnectEvents() {
      for (const response of eventStreams) response.end();
    },
  };
}

it("joins a healthy authenticated service without spawning another owner", async () => {
  const f = await fixture();
  await f.save(f.descriptor);
  expect(await isHostClientChannelOnline(f.descriptor)).toBe(true);
  await ensureHostService(f.launch);
  expect(native).not.toHaveBeenCalled();
});

it("requires a new authenticated Shared Host generation after an explicit restart", async () => {
  const f = await fixture();
  await f.save({ ...f.descriptor, epoch: randomUUID() });
  native.mockImplementationOnce((_file, _args, _options, callback) => callback(null, "", ""));
  await expect(restartExistingHostService(f.launch)).rejects.toThrow(
    "fresh authenticated endpoint",
  );

  native.mockImplementationOnce((_file, args, _options, callback) => {
    expect(args.slice(0, 2)).toEqual(["host", "restart-existing"]);
    void f.save(f.descriptor).then(() => callback(null, "", ""), callback);
  });
  await expect(restartExistingHostService(f.launch)).resolves.toBeUndefined();
});

it("ends a pending RPC when the event connection drops and does not replay it on reconnect", async () => {
  const received = Promise.withResolvers<void>();
  let requests = 0;
  const f = await fixture((response) => {
    if (++requests === 1) {
      received.resolve();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ result: "fresh response" }));
  });
  await f.save(f.descriptor);
  const client = new HostClientChannel(f.directory, f.descriptor);
  cleanup.push(() => client.close());
  let online = false;
  client.subscribe((event) => {
    if (event.type === "connection") online = event.online;
  });
  await expect(client.request("thread/list", {})).rejects.toMatchObject({
    code: "host/disconnected",
  });
  expect(requests).toBe(0);
  await client.start();
  let outcome: unknown;
  void client.request("turn/start", {}).then(
    (result) => (outcome = result),
    (error: unknown) => (outcome = error),
  );
  await received.promise;
  f.disconnectEvents();
  await vi.waitFor(() => expect(outcome).toMatchObject({ code: -32093 }));
  await vi.waitFor(() => expect(online).toBe(true), { timeout: 3000 });
  expect(requests).toBe(1);
  await expect(client.request("thread/list", {})).resolves.toBe("fresh response");
});

it("never takes over a healthy legacy Desktop owner", async () => {
  const f = await fixture();
  const legacy = { ...f.descriptor };
  delete legacy.owner;
  await f.save(legacy);
  await expect(ensureHostService(f.launch)).rejects.toThrow("Desktop-owned");
  expect(native).not.toHaveBeenCalled();
});

it.each([
  ["missing", "no usable Host descriptor found"],
  ["legacy", "non-service Host descriptor"],
])("reports a %s descriptor after host ensure", async (kind, reason) => {
  const f = await fixture();
  native.mockImplementationOnce((_file, _args, _options, callback) => {
    if (kind === "missing") return callback(null, "", "");
    const legacy = { ...f.descriptor };
    delete legacy.owner;
    void f.save(legacy).then(() => callback(null, "", ""), callback);
  });
  await expect(ensureHostService(f.launch)).rejects.toMatchObject({
    message: `Independent CH Host did not publish a ready authenticated endpoint (${reason})`,
  });
});

it("does not mistake a live PID or wrong epoch for a ready service", async () => {
  const f = await fixture();
  await f.save({ ...f.descriptor, epoch: randomUUID() });
  expect(await isHostClientChannelOnline({ ...f.descriptor, token: "0".repeat(64) })).toBe(false);
  native.mockImplementation((_file, _args, _options, callback) => callback(null, "", ""));
  await expect(ensureHostService(f.launch)).rejects.toThrow(
    "ready authenticated endpoint (event channel probe failed)",
  );
  expect(native).toHaveBeenCalledOnce();
});

it.each([
  { busyEventRequests: 3, outcome: "resolves" },
  { busyEventRequests: Number.POSITIVE_INFINITY, outcome: "rejects" },
] as const)(
  "waits for a saturated service Host instead of failing at once ($outcome)",
  async ({ busyEventRequests, outcome }) => {
    const f = await fixture(undefined, busyEventRequests);
    await f.save(f.descriptor);
    native.mockImplementation((_file, _args, _options, callback) => callback(null, "", ""));
    const ready = ensureHostService(f.launch, { probeMs: 100, busyWaitMs: 500 });
    if (outcome === "resolves") await expect(ready).resolves.toBeUndefined();
    else
      await expect(ready).rejects.toThrow(
        "ready authenticated endpoint (timed out waiting for the event channel)",
      );
    expect(native).toHaveBeenCalledOnce();
  },
);

it.each(["0", "1"])(
  "boots through the native Launcher with sanitized environment, external client port and Web service preference %s",
  async (webService) => {
    const f = await fixture();
    vi.stubEnv("CODEXHOST_RUNTIME_TOKEN", "fixture-poison");
    vi.stubEnv("CODEX_DESKTOP_MANAGED", "desktop-parent");
    vi.stubEnv("CODEX_SERVICE_OWNER", "service-parent");
    vi.stubEnv("NODE_OPTIONS", "--fixture-poison");
    vi.stubEnv("NODE_PATH", "/fixture-poison");
    vi.stubEnv("CODEXHOST_WEB_SERVICE", webService);
    vi.stubEnv("CODEXHOST_BACKGROUND_UPDATE", "0");
    vi.stubEnv("CODEXHOST_EXTERNAL_CLIENT_PORT", "4402");
    vi.stubEnv("CODEXHOST_CLAUDE_CODE_ENTRYPOINT", "cli");
    const npmPaths = {
      CODEXHOST_NPM_NODE_PATH: path.join(f.root, "node"),
      CODEXHOST_NPM_CLI_PATH: path.join(f.root, "npm-cli.js"),
      CODEXHOST_NPM_LAUNCHER_PATH: path.join(f.root, "codexhost.js"),
      CODEXHOST_NPM_PACKAGE_ROOT: path.join(f.root, "package"),
    };
    for (const [key, value] of Object.entries(npmPaths)) vi.stubEnv(key, value);
    native.mockImplementation((_file, _args, _options, callback) => {
      void f.save(f.descriptor).then(() => callback(null, "", ""), callback);
    });
    await ensureHostService(f.launch);
    expect(native).toHaveBeenCalledOnce();
    const [file, args, options] = native.mock.calls[0] as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ];
    expect(file).toBe(f.launch.launcher);
    expect(args).toEqual([
      "host",
      "ensure",
      "--node",
      process.execPath,
      "--host-runtime",
      f.launch.runtime,
      "--data",
      f.root,
    ]);
    expect(options.env.NODE_OPTIONS).toBeUndefined();
    expect(options.env.NODE_PATH).toBeUndefined();
    expect(options.env.CODEX_DESKTOP_MANAGED).toBeUndefined();
    expect(options.env.CODEX_SERVICE_OWNER).toBeUndefined();
    expect(
      Object.fromEntries(
        Object.entries(options.env).filter(([key]) => key.startsWith("CODEXHOST_")),
      ),
    ).toEqual({
      ...npmPaths,
      CODEXHOST_WEB_SERVICE: webService,
      CODEXHOST_BACKGROUND_UPDATE: "0",
      CODEXHOST_EXTERNAL_CLIENT_PORT: "4402",
      CODEXHOST_CLAUDE_CODE_ENTRYPOINT: "cli",
    });
    expect(options.env.PATH).toBe(process.env.PATH);
  },
);

it("lets a cold Host discover its own system proxy without losing explicit settings", async () => {
  const f = await fixture();
  const url = "http://127.0.0.1:3128";
  vi.stubEnv("HTTP_PROXY", url);
  vi.stubEnv("CODEXHOST_SYSTEM_HTTP_PROXY", createHash("sha256").update(url).digest("hex"));
  vi.stubEnv("HTTPS_PROXY", url);
  native.mockImplementation((_file, _args, _options, callback) => {
    void f.save(f.descriptor).then(() => callback(null, "", ""), callback);
  });
  await ensureHostService(f.launch);
  const { env } = native.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
  expect(env).not.toHaveProperty("HTTP_PROXY");
  expect(env).not.toHaveProperty("CODEXHOST_SYSTEM_HTTP_PROXY");
  expect(env.HTTPS_PROXY).toBe(url);
});

it("does not preserve relative npm installation paths", async () => {
  const f = await fixture();
  const npmKeys = [
    "CODEXHOST_NPM_NODE_PATH",
    "CODEXHOST_NPM_CLI_PATH",
    "CODEXHOST_NPM_LAUNCHER_PATH",
    "CODEXHOST_NPM_PACKAGE_ROOT",
  ];
  vi.stubEnv("CODEXHOST_WEB_SERVICE", "invalid");
  for (const key of npmKeys) vi.stubEnv(key, "relative-path");
  native.mockImplementation((_file, _args, _options, callback) => {
    void f.save(f.descriptor).then(() => callback(null, "", ""), callback);
  });
  await ensureHostService(f.launch);
  const options = native.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
  for (const key of ["CODEXHOST_WEB_SERVICE", ...npmKeys]) {
    expect(options.env[key]).toBeUndefined();
  }
});

it("adds the caller's npm entrypoint when it has left this process's environment", async () => {
  const f = await fixture();
  const node = path.join(f.root, "node");
  native.mockImplementation((_file, _args, _options, callback) => {
    void f.save(f.descriptor).then(() => callback(null, "", ""), callback);
  });
  await ensureHostService({ ...f.launch, environment: { CODEXHOST_NPM_NODE_PATH: node } });
  const options = native.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
  expect(options.env.CODEXHOST_NPM_NODE_PATH).toBe(node);
});

it("lets explicit mixed-case Windows overrides replace inherited uppercase environment keys", () => {
  expect(
    mergeHostServiceEnvironment(
      { CODEXHOST_BACKGROUND_UPDATE: "1", CODEXHOST_CLAUDE_CODE_ENTRYPOINT: "cli" },
      { codexhost_background_update: "0", codexhost_claude_code_entrypoint: "cli" },
      true,
    ),
  ).toEqual({ CODEXHOST_BACKGROUND_UPDATE: "0", CODEXHOST_CLAUDE_CODE_ENTRYPOINT: "cli" });
  expect(
    mergeHostServiceEnvironment(
      { CODEXHOST_BACKGROUND_UPDATE: "1" },
      { codexhost_background_update: "0" },
      false,
    ),
  ).toEqual({ CODEXHOST_BACKGROUND_UPDATE: "1", codexhost_background_update: "0" });
});

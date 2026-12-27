import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createExtensionWindows } from "../src/windows.js";

const TEST_NONCE = "0123456789abcdef".repeat(4);

interface RecordedRequest {
  nonce: string;
  action: unknown;
}

async function startInstanceStub(
  hostDataDir: string,
  handler: (request: RecordedRequest, socket: net.Socket) => void,
  nonce = TEST_NONCE,
) {
  const requests: RecordedRequest[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      const parsed = JSON.parse(line) as RecordedRequest;
      requests.push(parsed);
      handler(parsed, socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  await writeFile(
    path.join(hostDataDir, "desktop-shell-instance.json"),
    JSON.stringify({
      pid: process.pid,
      started_at_micros: Date.now() * 1000,
      port: address.port,
      nonce,
    }),
  );
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

it("allows a retry after the installed window executable fails to spawn", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-"));
  const executable = path.join(directory, "unlaunchable.exe");
  await writeFile(executable, "invalid executable", { mode: 0o600 });
  const windows = createExtensionWindows(executable, directory, undefined, {});
  try {
    expect(windows.available).toBe(true);
    const options = { url: "http://127.0.0.1:1234/", width: 240, height: 280 };
    await expect(windows.open(options)).rejects.toThrow();
    await expect(windows.open(options)).rejects.toThrow();
  } finally {
    await windows.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("rejects external Host routes before contacting the desktop shell", async () => {
  const windows = createExtensionWindows(process.execPath, tmpdir(), tmpdir(), {});
  for (const route of [
    "https://example.com/",
    "//example.com/",
    "/settings",
    "/?token=secret",
    "/?TOKEN=secret",
    "/\\evil",
  ])
    await expect(windows.showHost(route)).rejects.toThrow("root-relative route");
});

it("rejects invalid extension window URLs and out-of-range sizes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-validate-"));
  const windows = createExtensionWindows(process.execPath, directory, directory, {});
  try {
    for (const url of [
      "https://127.0.0.1:1234/",
      "http://localhost:1234/",
      "http://127.0.0.1/",
      "http://user@127.0.0.1:1234/",
      "http://user:pass@127.0.0.1:1234/",
      "file:///tmp/index.html",
      "not-a-url",
    ]) {
      await expect(windows.open({ url, width: 240, height: 280 })).rejects.toThrow(
        "loopback HTTP URL",
      );
    }
    for (const [width, height] of [
      [95, 200],
      [641, 200],
      [200, 95],
      [200, 641],
      [240.5, 280],
      [Number.NaN, 280],
    ] as const) {
      await expect(windows.open({ url: "http://127.0.0.1:1234/", width, height })).rejects.toThrow(
        "Invalid window size",
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("marks click-through unsupported on Linux Wayland while keeping managed windows available", () => {
  const x11 = createExtensionWindows(
    process.execPath,
    tmpdir(),
    tmpdir(),
    { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
    "linux",
  );
  expect(x11.available).toBe(true);
  expect(x11.clickThroughSupported).toBe(true);

  const waylandDisplay = createExtensionWindows(
    process.execPath,
    tmpdir(),
    tmpdir(),
    { WAYLAND_DISPLAY: "wayland-0" },
    "linux",
  );
  expect(waylandDisplay.available).toBe(true);
  expect(waylandDisplay.clickThroughSupported).toBe(false);

  const waylandSession = createExtensionWindows(
    process.execPath,
    tmpdir(),
    tmpdir(),
    { XDG_SESSION_TYPE: "wayland" },
    "linux",
  );
  expect(waylandSession.available).toBe(true);
  expect(waylandSession.clickThroughSupported).toBe(false);

  const unavailable = createExtensionWindows(
    undefined,
    tmpdir(),
    tmpdir(),
    { DISPLAY: ":0" },
    "linux",
  );
  expect(unavailable.available).toBe(false);
  expect(unavailable.clickThroughSupported).toBe(false);
});

it("evaluates createExtensionWindows completely standalone with zero outer closures", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-serialized-"));
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });

  const stub = await startInstanceStub(hostDataDir, (request, socket) => {
    if (request.nonce !== TEST_NONCE) {
      socket.end("denied\n");
      return;
    }
    if (
      typeof request.action === "object" &&
      request.action !== null &&
      "route" in request.action
    ) {
      socket.end("ok\n");
      return;
    }
    socket.end(`${JSON.stringify({ ok: true })}\n`);
  });

  try {
    // Evaluate in a clean Function scope with no module imports or outer closures.
    const revived = new Function(
      `return (${createExtensionWindows.toString()});`,
    )() as typeof createExtensionWindows;
    const windows = revived(undefined, extDataDir, hostDataDir, {}, "darwin");
    expect(windows.available).toBe(true);
    expect(windows.clickThroughSupported).toBe(true);

    await windows.open({
      url: "http://127.0.0.1:43210/widget?mode=pet",
      width: 240,
      height: 280,
    });
    await windows.showHost("/?session=abc");
    await windows.close();

    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[0]).toMatchObject({
      nonce: TEST_NONCE,
      action: {
        extensionWindowOpen: {
          url: "http://127.0.0.1:43210/widget?mode=pet",
          width: 240,
          height: 280,
          positionPath: path.join(extDataDir, "window-position.json"),
        },
      },
    });
    const openAction = stub.requests[0]!.action as {
      extensionWindowOpen: { windowId: string };
    };
    expect(openAction.extensionWindowOpen.windowId).toMatch(/^ext-[0-9a-f]{16}$/);
    expect(stub.requests[1]).toEqual({
      nonce: TEST_NONCE,
      action: { route: "/?session=abc" },
    });
    expect(stub.requests[2]).toEqual({
      nonce: TEST_NONCE,
      action: {
        extensionWindowClose: { windowId: openAction.extensionWindowOpen.windowId },
      },
    });
  } finally {
    await stub.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("propagates explicit rejection and times out cleanly when the instance hangs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-errors-"));
  const stub = await startInstanceStub(directory, (request, socket) => {
    const action = request.action as Record<string, unknown>;
    if ("route" in action) {
      socket.end("denied\n");
      return;
    }
    if ("extensionWindowOpen" in action) {
      const open = action.extensionWindowOpen as { width: number };
      if (open.width === 200) {
        socket.end(`${JSON.stringify({ ok: false, error: "Window rejected by shell" })}\n`);
        return;
      }
      // Hang without replying to test short TCP timeout.
      return;
    }
    socket.end("ok\n");
  });

  try {
    const windows = createExtensionWindows(undefined, directory, directory, {});
    expect(windows.available).toBe(true);
    await expect(
      windows.open({ url: "http://127.0.0.1:43210/", width: 200, height: 200 }),
    ).rejects.toThrow("Window rejected by shell");
    await expect(windows.showHost("/")).rejects.toThrow("rejected");
    await expect(
      windows.open({ url: "http://127.0.0.1:43210/", width: 240, height: 240 }),
    ).rejects.toThrow("timed out");
  } finally {
    await stub.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("resolves close() silently when the desktop shell is not running", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-close-noop-"));
  try {
    const windows = createExtensionWindows(process.execPath, directory, directory, {});
    await expect(windows.close()).resolves.toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function writeCachedRuntimeFixture(
  runtimeCacheDir: string,
  {
    runtimeVersion = "45.8.2-1",
    target = "darwin-arm64",
    sha256 = "ab".repeat(32),
    executableRelativePath = "CodexHost.app/Contents/MacOS/CodexHost",
  }: {
    runtimeVersion?: string;
    target?: string;
    sha256?: string;
    executableRelativePath?: string;
  } = {},
) {
  const versionDir = path.join(runtimeCacheDir, `electron-${runtimeVersion}-${target}`);
  const executablePath = path.join(versionDir, ...executableRelativePath.split("/"));
  await mkdir(path.dirname(executablePath), { recursive: true });
  await writeFile(executablePath, "fixture-electron", { mode: 0o755 });
  await writeFile(
    path.join(versionDir, ".runtime-ready.json"),
    JSON.stringify({
      schemaVersion: 1,
      runtimeVersion,
      electronVersion: "45.8.2",
      target,
      sha256,
      executableRelativePath,
      installedAt: "2026-12-24T00:00:00Z",
    }),
  );
  return { versionDir, executablePath };
}

it("auto-launches via CODEXHOST_LAUNCHER_EXECUTABLE app --tray and clears ELECTRON_RUN_AS_NODE", async () => {
  if (process.platform === "win32") return;
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-launcher-"));
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  const reportPath = path.join(directory, "launcher-report.json");
  const fakeLauncher = path.join(directory, "fake-launcher");
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });
  await writeCachedRuntimeFixture(path.join(hostDataDir, "runtime"));

  const launcherScript = `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const dataDir = process.env.CODEXHOST_DATA_DIR;
const report = {
  argv: process.argv.slice(2),
  dataDir,
  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
  received: [],
};
const nonce = ${JSON.stringify(TEST_NONCE)};
const server = net.createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\\n");
    if (nl < 0) return;
    const req = JSON.parse(buf.slice(0, nl));
    report.received.push(req);
    fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify(report));
    socket.end(JSON.stringify({ ok: true }) + "\\n");
    if (req.action && typeof req.action === "object" && "extensionWindowClose" in req.action) {
      server.close(() => process.exit(0));
    }
  });
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.writeFileSync(
    path.join(dataDir, "desktop-shell-instance.json"),
    JSON.stringify({
      pid: process.pid,
      started_at_micros: Date.now() * 1000,
      port: addr.port,
      nonce,
    }),
  );
});
setTimeout(() => process.exit(0), 10000).unref();
`;
  await writeFile(fakeLauncher, launcherScript, { mode: 0o755 });
  await chmod(fakeLauncher, 0o755);

  const windows = createExtensionWindows(
    undefined,
    extDataDir,
    hostDataDir,
    {
      PATH: process.env.PATH,
      CODEXHOST_LAUNCHER_EXECUTABLE: fakeLauncher,
      ELECTRON_RUN_AS_NODE: "1",
    },
    process.platform,
  );
  try {
    expect(windows.available).toBe(true);
    await windows.open({ url: "http://127.0.0.1:45678/", width: 220, height: 260 });
    await windows.close();

    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      argv: string[];
      dataDir: string;
      electronRunAsNode: string | null;
      received: RecordedRequest[];
    };
    expect(report.argv).toEqual(["app", "--tray"]);
    expect(report.dataDir).toBe(hostDataDir);
    expect(report.electronRunAsNode).toBeNull();
    expect(report.received).toHaveLength(2);
    expect(report.received[0]!.action).toHaveProperty("extensionWindowOpen");
    expect(report.received[1]!.action).toHaveProperty("extensionWindowClose");
  } finally {
    await windows.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("falls back to spawning shell executable with --tray --data-dir when launcher is absent", async () => {
  if (process.platform === "win32") return;
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-shell-"));
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  const reportPath = path.join(directory, "shell-report.json");
  const fakeShell = path.join(directory, "fake-shell");
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });

  const shellScript = `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const args = process.argv.slice(2);
const dataDirIndex = args.indexOf("--data-dir");
const dataDir = dataDirIndex >= 0 ? args[dataDirIndex + 1] : "";
const report = {
  argv: args,
  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
  received: [],
};
const nonce = ${JSON.stringify(TEST_NONCE)};
const server = net.createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\\n");
    if (nl < 0) return;
    const req = JSON.parse(buf.slice(0, nl));
    report.received.push(req);
    fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify(report));
    socket.end("ok\\n");
    if (req.action && typeof req.action === "object" && "extensionWindowClose" in req.action) {
      server.close(() => process.exit(0));
    }
  });
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.writeFileSync(
    path.join(dataDir, "desktop-shell-instance.json"),
    JSON.stringify({
      pid: process.pid,
      started_at_micros: Date.now() * 1000,
      port: addr.port,
      nonce,
    }),
  );
});
setTimeout(() => process.exit(0), 10000).unref();
`;
  await writeFile(fakeShell, shellScript, { mode: 0o755 });
  await chmod(fakeShell, 0o755);

  const windows = createExtensionWindows(
    fakeShell,
    extDataDir,
    hostDataDir,
    {
      PATH: process.env.PATH,
      ELECTRON_RUN_AS_NODE: "1",
    },
    process.platform,
  );
  try {
    expect(windows.available).toBe(true);
    await windows.open({ url: "http://127.0.0.1:45679/", width: 300, height: 320 });
    await windows.close();

    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      argv: string[];
      electronRunAsNode: string | null;
      received: RecordedRequest[];
    };
    expect(report.argv).toEqual(["--tray", "--data-dir", hostDataDir]);
    expect(report.electronRunAsNode).toBeNull();
    expect(report.received).toHaveLength(2);
  } finally {
    await windows.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("accepts Windows FILETIME started_at_micros above Number.MAX_SAFE_INTEGER in instance records", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-filetime-"));
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });

  const requests: RecordedRequest[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      requests.push(JSON.parse(buffer.slice(0, nl)) as RecordedRequest);
      socket.end(`${JSON.stringify({ ok: true })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");

  await writeFile(
    path.join(hostDataDir, "desktop-shell-instance.json"),
    `{"pid":${process.pid},"started_at_micros":13411000000000001,"port":${address.port},"nonce":${JSON.stringify(TEST_NONCE)}}\n`,
  );

  try {
    const windows = createExtensionWindows(undefined, extDataDir, hostDataDir, {});
    expect(windows.available).toBe(true);
    await windows.open({ url: "http://127.0.0.1:45680/", width: 240, height: 260 });
    await windows.close();
    expect(requests).toHaveLength(2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it("reports available dynamically based on cached runtime, bundled shell, and live instance", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-availability-"));
  const pkgRoot = path.join(directory, "npm-pkg");
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  const fakeLauncher = path.join(pkgRoot, "bin", "codexhost");
  const manifestPath = path.join(pkgRoot, "app", "desktop-shell-runtime.json");
  const bundledShell = path.join(directory, "bundled-shell");
  await mkdir(path.dirname(fakeLauncher), { recursive: true });
  await mkdir(path.dirname(manifestPath), { recursive: true });
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });
  await writeFile(fakeLauncher, "launcher", { mode: 0o755 });
  await writeFile(bundledShell, "shell", { mode: 0o755 });

  const sha256 = "cd".repeat(32);
  await writeFile(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1,
      runtimeVersion: "45.8.2-1",
      electronVersion: "45.8.2",
      target: "darwin-arm64",
      assetName: "codexhost-electron-runtime-45.8.2-1-darwin-arm64.tar.gz",
      archiveFormat: "tar.gz",
      executableRelativePath: "CodexHost.app/Contents/MacOS/CodexHost",
      size: 123,
      sha256,
      mirrors: { github: "https://example.invalid/runtime.tar.gz" },
    }),
  );

  try {
    // 1. npm launcher without runtime cache: available === false, open() gives clear guidance.
    const npmWindows = createExtensionWindows(
      undefined,
      extDataDir,
      hostDataDir,
      { CODEXHOST_LAUNCHER_EXECUTABLE: fakeLauncher },
      "darwin",
    );
    expect(npmWindows.available).toBe(false);
    expect(npmWindows.clickThroughSupported).toBe(false);
    await expect(
      npmWindows.open({ url: "http://127.0.0.1:45681/", width: 220, height: 240 }),
    ).rejects.toThrow(/unavailable.*codexhost app/i);

    // Mismatched cached runtime sha256 still keeps available === false.
    await writeCachedRuntimeFixture(path.join(hostDataDir, "runtime"), {
      runtimeVersion: "45.8.2-1",
      target: "darwin-arm64",
      sha256: "ef".repeat(32),
    });
    expect(npmWindows.available).toBe(false);

    // 2. Once matching runtime cache lands on disk, available dynamically flips to true.
    await writeCachedRuntimeFixture(path.join(hostDataDir, "runtime"), {
      runtimeVersion: "45.8.2-1",
      target: "darwin-arm64",
      sha256,
    });
    expect(npmWindows.available).toBe(true);
    expect(npmWindows.clickThroughSupported).toBe(true);

    // Custom CODEXHOST_RUNTIME_CACHE_DIR is honored too.
    const customCache = path.join(directory, "custom-cache");
    const customCacheWindows = createExtensionWindows(
      undefined,
      extDataDir,
      hostDataDir,
      {
        CODEXHOST_LAUNCHER_EXECUTABLE: fakeLauncher,
        CODEXHOST_RUNTIME_CACHE_DIR: customCache,
      },
      "darwin",
    );
    expect(customCacheWindows.available).toBe(false);
    await writeCachedRuntimeFixture(customCache, {
      runtimeVersion: "45.8.2-1",
      target: "darwin-arm64",
      sha256,
    });
    expect(customCacheWindows.available).toBe(true);

    // 3. Bundled shell executable is always available even without cache or live instance.
    const bundledWindows = createExtensionWindows(
      bundledShell,
      extDataDir,
      path.join(directory, "empty-host"),
      {},
      "darwin",
    );
    expect(bundledWindows.available).toBe(true);
    expect(bundledWindows.clickThroughSupported).toBe(true);

    // 4. Live instance record makes available === true even without shell or cache.
    const liveHostDir = path.join(directory, "live-host");
    await mkdir(liveHostDir, { recursive: true });
    const liveWindows = createExtensionWindows(undefined, extDataDir, liveHostDir, {}, "darwin");
    expect(liveWindows.available).toBe(false);
    const stub = await startInstanceStub(liveHostDir, (_req, socket) => socket.end("ok\n"));
    try {
      expect(liveWindows.available).toBe(true);
      expect(liveWindows.clickThroughSupported).toBe(true);
    } finally {
      await stub.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("surfaces a clear unavailable error promptly when launcher app --tray exits without runtime", async () => {
  if (process.platform === "win32") return;
  const directory = await mkdtemp(path.join(tmpdir(), "extension-window-no-runtime-"));
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  const fakeLauncher = path.join(directory, "fake-launcher");
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });
  await writeCachedRuntimeFixture(path.join(hostDataDir, "runtime"));

  await writeFile(
    fakeLauncher,
    `#!/usr/bin/env node
process.stderr.write("No installed or cached desktop shell runtime is available for tray mode\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );
  await chmod(fakeLauncher, 0o755);

  const windows = createExtensionWindows(
    undefined,
    extDataDir,
    hostDataDir,
    {
      PATH: process.env.PATH,
      CODEXHOST_LAUNCHER_EXECUTABLE: fakeLauncher,
    },
    process.platform,
  );
  try {
    expect(windows.available).toBe(true);
    await expect(
      windows.open({ url: "http://127.0.0.1:45681/", width: 220, height: 240 }),
    ).rejects.toThrow(/unavailable.*No installed or cached desktop shell runtime/i);
  } finally {
    await windows.close();
    await rm(directory, { recursive: true, force: true });
  }
});

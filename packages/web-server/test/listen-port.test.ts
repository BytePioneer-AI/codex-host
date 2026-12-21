import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hasExplicitServicePort,
  readServiceOptions,
  saveLocalComputerName,
  saveServiceOptions,
} from "../src/background-service.ts";
import { HotSwapListener } from "../src/hot-swap-listener.ts";
import {
  formatPortFallbackNotice,
  formatWebListenError,
  listenWithPortFallback,
  type PortListenerLike,
} from "../src/listen-port.ts";
import { DataDir } from "../src/store.ts";

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

test("listenWithPortFallback falls back from default port 4400 on EACCES and skips blocked candidates", async () => {
  const attempted: number[] = [];
  const listener: PortListenerLike = {
    async listen(port, host) {
      attempted.push(port);
      if (port === 4400) {
        throw errnoError("EACCES", "listen EACCES: permission denied 127.0.0.1:4400");
      }
      if (port === 14400) {
        throw errnoError("EACCES", "listen EACCES: permission denied 127.0.0.1:14400");
      }
      if (port === 14401) {
        throw errnoError("EADDRINUSE", "listen EADDRINUSE: address already in use 127.0.0.1:14401");
      }
      return { host, port: port === 0 ? 52123 : port };
    },
  };

  const result = await listenWithPortFallback(listener, {
    port: 4400,
    host: "127.0.0.1",
    explicitPort: false,
    fallbackPorts: [14400, 14401, 14402, 0],
  });

  assert.deepEqual(attempted, [4400, 14400, 14401, 14402]);
  assert.deepEqual(result, {
    host: "127.0.0.1",
    port: 14402,
    fallbackFrom: { port: 4400, code: "EACCES" },
  });
});

test("listenWithPortFallback falls back to ephemeral port 0 when all preferred ports conflict", async () => {
  const listener: PortListenerLike = {
    async listen(port, host) {
      if (port !== 0) {
        throw errnoError("EACCES", `listen EACCES: permission denied 127.0.0.1:${String(port)}`);
      }
      return { host, port: 49876 };
    },
  };

  const result = await listenWithPortFallback(listener, {
    port: 4400,
    host: "127.0.0.1",
    explicitPort: false,
    fallbackPorts: [14400, 0],
  });

  assert.deepEqual(result, {
    host: "127.0.0.1",
    port: 49876,
    fallbackFrom: { port: 4400, code: "EACCES" },
  });
});

test("listenWithPortFallback never changes an explicit port on EACCES or EADDRINUSE", async () => {
  const attempted: number[] = [];
  const listener: PortListenerLike = {
    async listen(port) {
      attempted.push(port);
      throw errnoError("EACCES", `listen EACCES: permission denied 127.0.0.1:${String(port)}`);
    },
  };

  await assert.rejects(
    listenWithPortFallback(listener, {
      port: 4400,
      host: "127.0.0.1",
      explicitPort: true,
      fallbackPorts: [14400, 0],
    }),
    /EACCES/,
  );
  assert.deepEqual(attempted, [4400]);
});

test("listenWithPortFallback rethrows non-conflict errors immediately and primary error when exhausted", async () => {
  const nonConflictListener: PortListenerLike = {
    async listen(port) {
      if (port === 4400) throw errnoError("EACCES", "listen EACCES 4400");
      throw errnoError("EADDRNOTAVAIL", "address not available");
    },
  };

  await assert.rejects(
    listenWithPortFallback(nonConflictListener, {
      port: 4400,
      host: "192.0.2.1",
      explicitPort: false,
      fallbackPorts: [14400, 0],
    }),
    { code: "EADDRNOTAVAIL" },
  );

  const exhaustedListener: PortListenerLike = {
    async listen(port) {
      throw errnoError("EACCES", `listen EACCES ${String(port)}`);
    },
  };

  await assert.rejects(
    listenWithPortFallback(exhaustedListener, {
      port: 4400,
      host: "127.0.0.1",
      explicitPort: false,
      fallbackPorts: [14400],
    }),
    /listen EACCES 4400/,
  );
});

test("formatWebListenError and formatPortFallbackNotice match background vs foreground config guidance", () => {
  const winBgEacces = formatWebListenError(
    errnoError("EACCES", "listen EACCES: permission denied 127.0.0.1:4400"),
    {
      port: 4400,
      host: "127.0.0.1",
      mode: "background",
      serviceConfigPath: "C:\\Users\\demo\\.codexhost\\web\\service.json",
      platform: "win32",
    },
  );
  assert.match(winBgEacces, /Hyper-V \/ WSL2 \/ Docker Desktop \(WinNAT\)/);
  assert.match(winBgEacces, /netsh interface ipv4 show excludedportrange protocol=tcp/);
  assert.match(winBgEacces, /service\.json/);
  assert.doesNotMatch(winBgEacces, /--port/);
  assert.equal(winBgEacces.includes("\n"), false);

  const winFgEacces = formatWebListenError(
    errnoError("EACCES", "listen EACCES: permission denied 127.0.0.1:4400"),
    {
      port: 4400,
      host: "127.0.0.1",
      mode: "foreground",
      serviceConfigPath: "C:\\Users\\demo\\.codexhost\\web\\service.json",
      platform: "win32",
    },
  );
  assert.match(winFgEacces, /--port or CODEXHOST_WEB_PORT/);
  assert.doesNotMatch(winFgEacces, /service\.json/);

  const linuxEacces = formatWebListenError(
    errnoError("EACCES", "listen EACCES: permission denied 127.0.0.1:80"),
    {
      port: 80,
      host: "127.0.0.1",
      mode: "foreground",
      serviceConfigPath: "/home/demo/.codexhost/web/service.json",
      platform: "linux",
    },
  );
  assert.doesNotMatch(linuxEacces, /WinNAT/);
  assert.match(linuxEacces, /--port or CODEXHOST_WEB_PORT/);

  const inUse = formatWebListenError(errnoError("EADDRINUSE", "in use"), {
    port: 4400,
    host: "127.0.0.1",
    mode: "foreground",
    serviceConfigPath: "/tmp/service.json",
    platform: "win32",
  });
  assert.match(inUse, /Web port 4400 is in use; use --port/);

  const bgNotice = formatPortFallbackNotice({
    requestedPort: 4400,
    boundPort: 14400,
    host: "127.0.0.1",
    code: "EACCES",
    mode: "background",
    serviceConfigPath: "C:\\Users\\demo\\.codexhost\\web\\service.json",
    platform: "win32",
  });
  assert.match(bgNotice, /4400.*14400/);
  assert.match(bgNotice, /WinNAT/);
  assert.match(bgNotice, /service\.json/);
  assert.doesNotMatch(bgNotice, /--port/);

  const fgNotice = formatPortFallbackNotice({
    requestedPort: 4400,
    boundPort: 14400,
    host: "127.0.0.1",
    code: "EACCES",
    mode: "foreground",
    serviceConfigPath: "C:\\Users\\demo\\.codexhost\\web\\service.json",
    platform: "win32",
  });
  assert.match(fgNotice, /--port 14400 or set CODEXHOST_WEB_PORT=14400/);
  assert.doesNotMatch(fgNotice, /service\.json/);
});

test("hasExplicitServicePort distinguishes missing/default service.json from explicit port and ignores unrelated saves", (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-port-explicit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);

  assert.equal(hasExplicitServicePort(data), false);

  // Saving unrelated settings must not persist implicit default port 4400 as explicit.
  saveLocalComputerName(data, "Workstation");
  assert.equal(hasExplicitServicePort(data), false);
  assert.equal(readServiceOptions(data).port, 4400);

  saveServiceOptions(data, { host: "0.0.0.0" });
  assert.equal(hasExplicitServicePort(data), false);

  // Explicitly setting a non-default port marks it explicit; clearing with "" restores fallback.
  assert.equal(saveServiceOptions(data, { port: "14400" }), true);
  assert.equal(hasExplicitServicePort(data), true);
  // Saving unrelated settings preserves an explicit port.
  saveLocalComputerName(data, "Workstation 2");
  assert.equal(hasExplicitServicePort(data), true);
  assert.equal(saveServiceOptions(data, { port: "" }), true);
  assert.equal(hasExplicitServicePort(data), false);
});

test("HotSwapListener integrates with listenWithPortFallback onto an available TCP port", async (t) => {
  const httpServer = createHttpServer();
  const listener = new HotSwapListener(httpServer);
  t.after(() => listener.close());

  const originalListen = listener.listen.bind(listener);
  let blockedFirst = false;
  const wrapped: PortListenerLike = {
    listen(port, host) {
      if (!blockedFirst && port === 4400) {
        blockedFirst = true;
        return Promise.reject(errnoError("EACCES", "listen EACCES 127.0.0.1:4400"));
      }
      return originalListen(port, host);
    },
  };

  const bound = await listenWithPortFallback(wrapped, {
    port: 4400,
    host: "127.0.0.1",
    explicitPort: false,
    fallbackPorts: [0],
  });

  assert.equal(bound.host, "127.0.0.1");
  assert.ok(bound.port > 0);
  assert.deepEqual(bound.fallbackFrom, { port: 4400, code: "EACCES" });
  assert.equal(listener.port, bound.port);
});

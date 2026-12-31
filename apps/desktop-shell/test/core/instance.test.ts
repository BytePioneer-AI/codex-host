import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InstanceServer,
  forwardActivationToExistingInstance,
  getUserDataPath,
  sendActivationRequest,
} from "../../src/main/core/instance.js";
import type { ProcessIdentityProvider } from "../../src/main/core/process-identity.js";
import {
  SHELL_INSTANCE_FILE,
  SHELL_USER_DATA_DIR_NAME,
  type ExtensionWindowManager,
  type ExtensionWindowOpenPayload,
} from "../../src/shared/contracts.js";

const tempDirs: string[] = [];
const activeServers: InstanceServer[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-inst-"));
  tempDirs.push(dir);
  return dir;
}

function createFakeProcessIdentity(startedAtMicros = "123456789"): ProcessIdentityProvider {
  return {
    async getIdentity(pid: number) {
      if (pid === process.pid) {
        return {
          pid: process.pid,
          parentPid: process.ppid,
          startedAtMicros,
          executable: process.execPath,
        };
      }
      return null;
    },
    async isSameInstance(pid: number, started: string) {
      return pid === process.pid && started === startedAtMicros;
    },
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("instance TCP control server & single-instance forwarding", () => {
  it("computes isolated userData path per canonical data directory", () => {
    expect(getUserDataPath("/tmp/codexhost-a")).toBe(
      path.join("/tmp/codexhost-a", SHELL_USER_DATA_DIR_NAME),
    );
  });

  it("writes 0o600 desktop-shell-instance.json, forwards traditional activations, and rejects bad nonces/routes", async () => {
    const dataDir = makeTempDir();
    const received: unknown[] = [];
    const identity = createFakeProcessIdentity("987654321");

    const server = new InstanceServer({
      dataDir,
      processIdentity: identity,
      onActivation: (action) => received.push(action),
    });
    activeServers.push(server);
    const record = await server.start();

    const recordPath = path.join(dataDir, SHELL_INSTANCE_FILE);
    expect(fs.existsSync(recordPath)).toBe(true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(recordPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    expect(await forwardActivationToExistingInstance(dataDir, "show", identity)).toBe(true);
    expect(await forwardActivationToExistingInstance(dataDir, "onboarding", identity)).toBe(true);
    expect(await forwardActivationToExistingInstance(dataDir, "tray", identity)).toBe(true);
    expect(
      await forwardActivationToExistingInstance(dataDir, { route: "/?session=t-1" }, identity),
    ).toBe(true);

    expect(received).toEqual(["show", "onboarding", "tray", { route: "/?session=t-1" }]);

    // Bad nonce must be rejected
    const badNonceResult = await sendActivationRequest(
      { ...record, nonce: "0".repeat(64) },
      "show",
    );
    expect(badNonceResult.ok).toBe(false);

    // Invalid host route must be rejected
    const badRouteResult = await sendActivationRequest(record, { route: "/?token=leak" });
    expect(badRouteResult.ok).toBe(false);
    expect(received).toHaveLength(4);

    // Shutdown removes owned record cleanly and is idempotent
    await server.shutdown();
    expect(fs.existsSync(recordPath)).toBe(false);
    await server.shutdown();
  });

  it("forwards extensionWindowOpen and extensionWindowClose to injected ExtensionWindowManager with validation", async () => {
    const dataDir = makeTempDir();
    const identity = createFakeProcessIdentity("555111");
    const opened: ExtensionWindowOpenPayload[] = [];
    const closed: string[] = [];

    const extensionWindows: ExtensionWindowManager = {
      open: vi.fn(async (payload) => {
        opened.push(payload);
      }),
      close: vi.fn(async (windowId) => {
        closed.push(windowId);
      }),
      closeAll: vi.fn(),
    };

    const server = new InstanceServer({
      dataDir,
      processIdentity: identity,
      onActivation: () => {},
      extensionWindows,
    });
    activeServers.push(server);
    const record = await server.start();

    const validOpen: ExtensionWindowOpenPayload = {
      windowId: "ext-pet-1",
      url: "http://127.0.0.1:45123/widget",
      width: 240,
      height: 240,
      positionPath: path.join(dataDir, "pet-pos.json"),
    };
    const openRes = await sendActivationRequest(record, { extensionWindowOpen: validOpen });
    expect(openRes).toEqual({ ok: true });
    expect(opened).toEqual([validOpen]);

    const closeRes = await sendActivationRequest(record, {
      extensionWindowClose: { windowId: "ext-pet-1" },
    });
    expect(closeRes).toEqual({ ok: true });
    expect(closed).toEqual(["ext-pet-1"]);

    // Reject non-loopback URL, credentials in URL, and out-of-range dimensions
    const badHostRes = await sendActivationRequest(record, {
      extensionWindowOpen: { ...validOpen, url: "http://example.com:45123/widget" },
    });
    expect(badHostRes.ok).toBe(false);

    const credsRes = await sendActivationRequest(record, {
      extensionWindowOpen: { ...validOpen, url: "http://user:pass@127.0.0.1:45123/widget" },
    });
    expect(credsRes.ok).toBe(false);

    const badSizeRes = await sendActivationRequest(record, {
      extensionWindowOpen: { ...validOpen, width: 40, height: 900 },
    });
    expect(badSizeRes.ok).toBe(false);
    expect(opened).toHaveLength(1);
  });

  it("does not remove desktop-shell-instance.json if overwritten by another process owner", async () => {
    const dataDir = makeTempDir();
    const identity = createFakeProcessIdentity("777001");
    const server = new InstanceServer({
      dataDir,
      processIdentity: identity,
      onActivation: () => {},
    });
    activeServers.push(server);
    const record = await server.start();

    const recordPath = path.join(dataDir, SHELL_INSTANCE_FILE);
    fs.writeFileSync(
      recordPath,
      JSON.stringify({ ...record, started_at_micros: Number(record.started_at_micros) + 99 }),
    );
    await server.shutdown();
    expect(fs.existsSync(recordPath)).toBe(true);
  });

  it("denies traditional activation requests when canAcceptActivation returns false (e.g. while stopping)", async () => {
    const dataDir = makeTempDir();
    const identity = createFakeProcessIdentity("888001");
    let stopping = false;
    const received: unknown[] = [];

    const server = new InstanceServer({
      dataDir,
      processIdentity: identity,
      onActivation: (action) => received.push(action),
      canAcceptActivation: () => !stopping,
    });
    activeServers.push(server);
    const record = await server.start();

    expect(await forwardActivationToExistingInstance(dataDir, "show", identity)).toBe(true);
    expect(received).toEqual(["show"]);

    stopping = true;
    const denied = await sendActivationRequest(record, "show");
    expect(denied.ok).toBe(false);
    expect(await forwardActivationToExistingInstance(dataDir, "show", identity)).toBe(false);
    expect(received).toEqual(["show"]);
  });
});

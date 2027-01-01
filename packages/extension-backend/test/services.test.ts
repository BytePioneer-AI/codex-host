import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { ExtensionBackendProcess } from "../src/index.js";
import { extensionWindowIdForDataDir } from "../src/windows.js";
import { extensionHarnessPresentationSchema } from "@codexhost/shared-contracts";

it("exposes current activity over isolated backend IPC without inheriting Host secrets", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "extension-services-")));
  const source = `export function activate(ctx) {
    ctx.handle('state', async () => ({
      activity: await ctx.activity.read(),
      windows: ctx.windows.available,
      clickThrough: ctx.windows.clickThroughSupported,
      secret: process.env.PET_HOST_SECRET ?? null,
    }));
    ctx.handle('window', () => ctx.windows.open({ url: 'http://127.0.0.1:1234/', width: 240, height: 280 }));
    ctx.handle('show-host', () => ctx.windows.showHost('/'));
    ctx.handle('icon', ({ id }) => ctx.harnesses.describe(id));
    return () => ctx.writeSettings({ disposed: true });
  }`;
  const entry = path.join(directory, "backend.mjs");
  await writeFile(entry, source);
  const { dev, ino } = await stat(directory, { bigint: true });
  let running = 1;
  let disposed = false;
  process.env.PET_HOST_SECRET = "host-only";
  const backend = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => {
      disposed = values.disposed === true;
      return values;
    },
    readActivity: async () => ({
      epoch: "test",
      revision: 1,
      running,
      waiting: 0,
      sessions: [],
      notifications: [],
    }),
    describeHarness: async (id) =>
      id === "example"
        ? extensionHarnessPresentationSchema.parse({
            id,
            name: "Example Agent",
            iconStyle: {
              vector: {
                viewBox: "0 0 24 24",
                color: "currentColor",
                paths: [{ d: "M0 0h24v24H0z" }],
              },
            },
          })
        : null,
  });
  try {
    await backend.activate({
      extensionId: "sample",
      extensionDir: directory,
      dataDir: directory,
      url: pathToFileURL(entry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${dev}:${ino}`,
    });
    expect(await backend.invoke("state", null)).toMatchObject({
      activity: { running: 1 },
      windows: false,
      clickThrough: false,
      secret: null,
    });
    running = 0;
    expect(await backend.invoke("state", null)).toMatchObject({ activity: { running: 0 } });
    expect(await backend.invoke("icon", { id: "example" })).toMatchObject({
      id: "example",
      name: "Example Agent",
      iconStyle: { vector: { color: "currentColor" } },
    });
    expect(await backend.invoke("icon", { id: "missing" })).toBe(null);
    await expect(backend.invoke("icon", { id: "../escape" })).rejects.toThrow(
      "Could not read Harness metadata",
    );
    await expect(backend.invoke("window", null)).rejects.toThrow("unavailable");
    await expect(backend.invoke("show-host", null)).rejects.toThrow(
      "Could not open the CodexHost Desktop Shell window",
    );
    await backend.stop();
    expect(disposed).toBe(true);
  } finally {
    delete process.env.PET_HOST_SECRET;
    await backend.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("isolates harness metadata IPC quota from settings and activity requests", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "extension-ipc-lanes-")));
  const source = `export function activate(ctx) {
    ctx.handle('burst', async () => {
      const harnesses = Promise.all(
        Array.from({ length: 8 }, (_, index) => ctx.harnesses.describe('agent-' + index)),
      );
      const settings = Promise.all([
        ctx.readSettings(),
        ctx.readSettings(),
        ctx.readSettings(),
        ctx.readSettings(),
      ]);
      const activity = ctx.activity.read();
      const [described, saved, current] = await Promise.all([harnesses, settings, activity]);
      return {
        described: described.map((item) => item?.id ?? null),
        settingsCount: saved.length,
        running: current.running,
      };
    });
  }`;
  const entry = path.join(directory, "backend.mjs");
  await writeFile(entry, source);
  const { dev, ino } = await stat(directory, { bigint: true });
  const release = Promise.withResolvers<undefined>();
  let inFlightSettings = 0;
  let inFlightHarnesses = 0;
  const maybeRelease = () => {
    if (inFlightSettings === 4 && inFlightHarnesses === 8) release.resolve(undefined);
  };
  const backend = new ExtensionBackendProcess({
    readSettings: async () => {
      inFlightSettings++;
      maybeRelease();
      await release.promise;
      return { ok: true };
    },
    writeSettings: async (values) => values,
    readActivity: async () => ({
      epoch: "lanes",
      revision: 1,
      running: 2,
      waiting: 0,
      sessions: [],
      notifications: [],
    }),
    describeHarness: async (id) => {
      inFlightHarnesses++;
      maybeRelease();
      await release.promise;
      return extensionHarnessPresentationSchema.parse({ id, name: id });
    },
  });
  try {
    await backend.activate({
      extensionId: "lanes",
      extensionDir: directory,
      dataDir: directory,
      url: pathToFileURL(entry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${dev}:${ino}`,
    });
    expect(await backend.invoke("burst", null)).toEqual({
      described: Array.from({ length: 8 }, (_, index) => `agent-${index}`),
      settingsCount: 4,
      running: 2,
    });
  } finally {
    release.resolve(undefined);
    await backend.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("delivers every normal unread unsubscribe when a batch fills the activity lane", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "extension-unread-batch-")));
  const source = `export function activate(ctx) {
    const stops = [];
    ctx.handle('subscribe', ({ id }) => {
      stops.push(ctx.activity.watchUnread([id], () => {}));
    });
    ctx.handle('release', () => {
      for (const stop of stops.splice(0)) stop();
    });
  }`;
  const entry = path.join(directory, "backend.mjs");
  await writeFile(entry, source);
  const { dev, ino } = await stat(directory, { bigint: true });
  const active = new Set<string>();
  const released: string[] = [];
  const backend = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => values,
    watchUnread: (threadIds) => {
      const id = threadIds[0]!;
      active.add(id);
      return () => {
        active.delete(id);
        released.push(id);
      };
    },
  });
  try {
    await backend.activate({
      extensionId: "unread-batch",
      extensionDir: directory,
      dataDir: directory,
      url: pathToFileURL(entry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${dev}:${ino}`,
      watchUnread: true,
    });
    for (let index = 0; index < 5; index += 1) {
      const id = `thread-${index}`;
      await backend.invoke("subscribe", { id });
      await expect.poll(() => active.has(id)).toBe(true);
    }
    await backend.invoke("release", null);
    await expect.poll(() => released.length).toBe(5);
    await expect.poll(() => active.size).toBe(0);
  } finally {
    await backend.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("reports recoverable unread request failures without using the process failure channel", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "extension-unread-report-")));
  const source = `export function activate(ctx) {
    ctx.handle('recoverable', async () => {
      const reads = Array.from({ length: 4 }, () => ctx.activity.read());
      const stop = ctx.activity.watchUnread(['limited'], () => {});
      stop();
      await Promise.allSettled(reads);
    });
  }`;
  const entry = path.join(directory, "backend.mjs");
  await writeFile(entry, source);
  const { dev, ino } = await stat(directory, { bigint: true });
  const release = Promise.withResolvers<undefined>();
  const diagnose = vi.fn();
  const diagnoseRecoverable = vi.fn();
  const backend = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => values,
    readActivity: async () => {
      await release.promise;
      return {
        epoch: "recoverable",
        revision: 0,
        running: 0,
        waiting: 0,
        sessions: [],
        notifications: [],
      };
    },
    diagnose,
    diagnoseRecoverable,
  });
  try {
    await backend.activate({
      extensionId: "unread-recoverable",
      extensionDir: directory,
      dataDir: directory,
      url: pathToFileURL(entry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${dev}:${ino}`,
      watchUnread: true,
    });
    const invocation = backend.invoke("recoverable", null);
    await expect.poll(() => diagnoseRecoverable).toHaveBeenCalledTimes(1);
    expect(diagnoseRecoverable.mock.calls[0]?.[0]).toContain("Too many pending");
    expect(diagnose).not.toHaveBeenCalled();
    release.resolve(undefined);
    await invocation;
  } finally {
    release.resolve(undefined);
    await backend.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("gates notification subscriptions on manifest permission and isolates failing listeners", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "extension-notifications-")));
  const source = `export function activate(ctx) {
    const events = [];
    let stopSecond;
    ctx.handle('state', () => ({ supported: ctx.notifications !== undefined }));
    ctx.handle('denied', (options) => {
      try {
        ctx.notifications.subscribe(() => {}, options);
        return 'accepted';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    ctx.handle('subscribe', () => {
      ctx.notifications.subscribe((event) => {
        events.push({ listener: 'first', event });
        throw new Error('listener failed');
      });
      stopSecond = ctx.notifications.subscribe((event) => {
        events.push({ listener: 'second', event });
      });
    });
    ctx.handle('stop', () => stopSecond?.());
    ctx.handle('subscribe-async', () => {
      ctx.notifications.subscribe(async () => {
        throw new Error('async listener failed');
      }, { includeRemote: true });
    });
    ctx.handle('raw', ({ watchId, includeRemote }) => {
      process.send(JSON.stringify({ settings: { op: 'watchNotifications', watchId, includeRemote } }));
      return true;
    });
    ctx.handle('events', () => events);
  }`;
  const entry = path.join(directory, "backend.mjs");
  await writeFile(entry, source);
  const { dev, ino } = await stat(directory, { bigint: true });
  const listeners: Array<{
    receive: (event: unknown) => void;
    released: boolean;
  }> = [];
  const diagnoseRecoverable = vi.fn();
  const backend = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => values,
    diagnoseRecoverable,
    watchNotifications: (receive) => {
      const watcher = { receive, released: false };
      listeners.push(watcher);
      return () => {
        watcher.released = true;
      };
    },
  });
  const activate = (notifications: "allowed" | "denied") =>
    backend.activate({
      extensionId: `notifications-${notifications}`,
      extensionDir: directory,
      dataDir: directory,
      url: pathToFileURL(entry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${dev}:${ino}`,
      notifications,
    });
  const event = {
    epoch: "epoch-1",
    threadId: "thread-1",
    kind: "completed",
    key: JSON.stringify(["thread-1", "turn-1"]),
    revision: 1,
    timestamp: 123,
    turnId: "turn-1",
  };
  try {
    await activate("allowed");
    expect(await backend.invoke("state", null)).toEqual({ supported: true });
    await backend.invoke("subscribe", null);
    await expect.poll(() => listeners.length).toBe(2);
    listeners[0]!.receive(event);
    listeners[1]!.receive(event);
    await expect.poll(() => listeners[0]!.released).toBe(true);
    expect(await backend.invoke("events", null)).toEqual([
      { listener: "first", event },
      { listener: "second", event },
    ]);
    listeners[1]!.receive({ ...event, revision: 2 });
    listeners[1]!.receive({ threadId: "bad" });
    await expect.poll(() => diagnoseRecoverable).toHaveBeenCalledTimes(1);
    expect(await backend.invoke("events", null)).toEqual([
      { listener: "first", event },
      { listener: "second", event },
      { listener: "second", event: { ...event, revision: 2 } },
    ]);
    // An async listener's rejection recycles only its own subscription; the backend survives.
    await backend.invoke("subscribe-async", null);
    await expect.poll(() => listeners.length).toBe(3);
    const sourceHostId = "remote-peer:sample";
    const peerEvent = {
      sourceHostId,
      threadId:
        "web-remote:" + Buffer.from(JSON.stringify([sourceHostId, "thread"])).toString("base64url"),
      key: "0".repeat(32),
      kind: "completed",
      epoch: "fccdc50f-4cdb-4d43-8867-cc0c45cdb8f7",
      revision: 1,
      timestamp: 123,
    };
    // Even if a source broadcasts all events, IPC must preserve the per-listener opt-in
    // and reject fields reserved for local notifications.
    diagnoseRecoverable.mockClear();
    listeners[1]!.receive(peerEvent);
    listeners[2]!.receive({ ...peerEvent, turnId: "private" });
    expect(diagnoseRecoverable).toHaveBeenCalledWith("Notification event rejected");
    expect(listeners[2]!.released).toBe(false);
    listeners[2]!.receive(event);
    listeners[1]!.receive({ ...event, revision: 3 });
    await expect.poll(() => listeners[2]!.released).toBe(true);
    expect(await backend.invoke("events", null)).toEqual([
      { listener: "first", event },
      { listener: "second", event },
      { listener: "second", event: { ...event, revision: 2 } },
      { listener: "second", event: { ...event, revision: 3 } },
    ]);
    await backend.invoke("stop", null);
    await expect.poll(() => listeners[1]!.released).toBe(true);
  } finally {
    await backend.stop();
    await rm(directory, { recursive: true, force: true });
  }

  // A manifest without the permission is rejected and an older Host omits the service.
  const deniedDirectory = await realpath(
    await mkdtemp(path.join(tmpdir(), "extension-notifications-denied-")),
  );
  const deniedEntry = path.join(deniedDirectory, "backend.mjs");
  await writeFile(deniedEntry, source);
  const deniedInfo = await stat(deniedDirectory, { bigint: true });
  const subscribe = vi.fn(() => () => undefined);
  const denied = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => values,
    watchNotifications: subscribe,
  });
  const legacy = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => values,
  });
  try {
    await denied.activate({
      extensionId: "notifications-denied",
      extensionDir: deniedDirectory,
      dataDir: deniedDirectory,
      url: pathToFileURL(deniedEntry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${deniedInfo.dev}:${deniedInfo.ino}`,
      notifications: "denied",
    });
    expect(await denied.invoke("state", null)).toEqual({ supported: true });
    expect(await denied.invoke("denied", null)).toBe(
      "Extension permission notifications:subscribe is required",
    );
    expect(await denied.invoke("denied", { includeRemote: true })).toBe(
      "Extension permission notifications:subscribe is required",
    );
    // A raw subscription request that bypasses the SDK is rejected at the Host IPC boundary.
    expect(await denied.invoke("raw", { watchId: 901 })).toBe(true);
    expect(await denied.invoke("raw", { watchId: 903, includeRemote: true })).toBe(true);
    expect(await denied.invoke("state", null)).toEqual({ supported: true });
    expect(subscribe).not.toHaveBeenCalled();
    await legacy.activate({
      extensionId: "notifications-legacy",
      extensionDir: deniedDirectory,
      dataDir: deniedDirectory,
      url: pathToFileURL(deniedEntry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${deniedInfo.dev}:${deniedInfo.ino}`,
    });
    expect(await legacy.invoke("state", null)).toEqual({ supported: false });
    expect(await legacy.invoke("raw", { watchId: 902 })).toBe(true);
    expect(await legacy.invoke("state", null)).toEqual({ supported: false });
    expect(subscribe).not.toHaveBeenCalled();
  } finally {
    await denied.stop();
    await legacy.stop();
    await rm(deniedDirectory, { recursive: true, force: true });
  }
});

it("cleans up lingering managed floating windows when the backend crashes or disconnects", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "extension-orphan-window-")));
  const hostDataDir = path.join(directory, "host");
  const extDataDir = path.join(directory, "ext");
  await mkdir(hostDataDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });

  const nonce = "0123456789abcdef".repeat(4);
  const requests: Array<{ nonce: string; action: unknown }> = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const parsed = JSON.parse(buffer.slice(0, newline)) as { nonce: string; action: unknown };
      requests.push(parsed);
      socket.end(`${JSON.stringify({ ok: true })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  await writeFile(
    path.join(hostDataDir, "desktop-shell-instance.json"),
    `{"pid":${process.pid},"started_at_micros":13411000000000001,"port":${address.port},"nonce":${JSON.stringify(nonce)}}\n`,
  );

  const source = `export function activate(ctx) {
    ctx.handle('open-window', () =>
      ctx.windows.open({ url: 'http://127.0.0.1:45100/pet', width: 240, height: 280 }),
    );
    ctx.handle('crash', () => {
      setTimeout(() => process.exit(1), 10);
      return 'crashing';
    });
  }`;
  const entry = path.join(directory, "backend.mjs");
  await writeFile(entry, source);
  const { dev, ino } = await stat(directory, { bigint: true });
  const expectedWindowId = extensionWindowIdForDataDir(extDataDir);
  const diagnose = vi.fn();

  const backend = new ExtensionBackendProcess({
    readSettings: async () => ({}),
    writeSettings: async (values) => values,
    diagnose,
  });
  try {
    await backend.activate({
      extensionId: "orphan-pet",
      extensionDir: directory,
      dataDir: extDataDir,
      hostDataDir,
      url: pathToFileURL(entry).href,
      hash: createHash("sha256").update(source).digest("hex"),
      installation: `${dev}:${ino}`,
    });

    await backend.invoke("open-window", null);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.action).toMatchObject({
      extensionWindowOpen: {
        windowId: expectedWindowId,
        url: "http://127.0.0.1:45100/pet",
      },
    });

    // Simulate abnormal backend crash without running dispose or ctx.windows.close()
    await backend.invoke("crash", null);
    await expect.poll(() => requests.length, { timeout: 5_000 }).toBe(2);
    expect(requests[1]).toEqual({
      nonce,
      action: {
        extensionWindowClose: {
          windowId: expectedWindowId,
        },
      },
    });
    expect(diagnose).toHaveBeenCalled();
  } finally {
    await backend.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

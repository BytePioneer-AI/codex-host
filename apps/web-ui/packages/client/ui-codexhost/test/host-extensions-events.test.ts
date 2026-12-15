import { expect, it, vi } from "vitest";
import { subscribeHostExtensionEvents } from "../src/client/host-extensions-events.ts";

it("delivers Harness inspection invalidations alongside extension events on one Web stream", async () => {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const fetchEvents = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        options?.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    });
    return new Response(body);
  });
  const onHarnessInspectionChanged = vi.fn();
  const onExtensionsChanged = vi.fn();
  const stopInspection = subscribeHostExtensionEvents({ onHarnessInspectionChanged });
  const stopExtensions = subscribeHostExtensionEvents({ onExtensionsChanged });
  try {
    await vi.waitFor(() => expect(fetchEvents).toHaveBeenCalledOnce());
    const epoch = "63cbd3b0-4157-4c33-b92f-de0014d3415b";
    const frames = [
      { type: "harness-inspection-changed", harnessId: "pi", cursor: { epoch, sequence: 1 } },
      {
        type: "harness-inspection-changed",
        harnessId: "pi",
        directoryChanged: true,
        cursor: { epoch, sequence: 2 },
      },
      { type: "extensions-changed", revision: 2, cursor: { epoch, sequence: 3 } },
    ];
    stream!.enqueue(
      new TextEncoder().encode(frames.map((frame) => JSON.stringify(frame) + "\n").join("")),
    );
    await vi.waitFor(() => {
      expect(onHarnessInspectionChanged).toHaveBeenCalledWith("pi");
      expect(onHarnessInspectionChanged).toHaveBeenCalledWith("pi", true);
      expect(onExtensionsChanged).toHaveBeenCalledWith(2);
    });
  } finally {
    stopInspection();
    stopExtensions();
    fetchEvents.mockRestore();
  }
});

it("forwards groups-changed events from /api/ch/v1/events", async () => {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const fetchEvents = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        options?.signal?.addEventListener("abort", () => controller.close(), { once: true });
      },
    });
    return new Response(body);
  });
  const onGroupsChanged = vi.fn();
  const stop = subscribeHostExtensionEvents({ onGroupsChanged });
  try {
    await vi.waitFor(() => expect(fetchEvents).toHaveBeenCalledOnce());
    const epoch = "63cbd3b0-4157-4c33-b92f-de0014d3415b";
    const frames = [
      { type: "groups-changed", roomId: "room-1", cursor: { epoch, sequence: 1 } },
      { type: "groups-changed", cursor: { epoch, sequence: 2 } },
    ];
    stream!.enqueue(
      new TextEncoder().encode(frames.map((frame) => JSON.stringify(frame) + "\n").join("")),
    );
    await vi.waitFor(() => {
      expect(onGroupsChanged).toHaveBeenNthCalledWith(1, "room-1");
      expect(onGroupsChanged).toHaveBeenNthCalledWith(2, undefined);
    });
  } finally {
    stop();
    fetchEvents.mockRestore();
  }
});

it("waits for primary WebSocket probe confirmation before resuming foreground stream and skips redundant reconnect bursts", async () => {
  const SYNC_BRIDGE_KEY = Symbol.for("codexhost.connection.sync-bridge.v1");
  const listeners = new Set<() => void>();
  const bridge = {
    latestGeneration: {
      id: 1,
      stateVector: {
        catalogRev: 1,
        workspaceRev: 1,
        settingsRev: 1,
        modelsRev: 1,
        extensionsRev: 1,
        groupsRev: 1,
        permissionsRev: 1,
      },
      changedSubsystems: new Set<string>(),
    },
    livenessState: "confirmed" as "idle" | "probing" | "reconnecting" | "confirmed",
    livenessListeners: listeners,
  };
  (globalThis as Record<PropertyKey, unknown>)[SYNC_BRIDGE_KEY] = bridge;

  const doc = new EventTarget() as unknown as Document & { visibilityState: string };
  Object.defineProperty(doc, "visibilityState", {
    configurable: true,
    writable: true,
    value: "visible",
  });

  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fetchEvents = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllers.push(controller);
        options?.signal?.addEventListener(
          "abort",
          () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
          { once: true },
        );
      },
    });
    return new Response(body);
  });

  const onReconnect = vi.fn();
  const stop = subscribeHostExtensionEvents({ document: doc, onReconnect });
  try {
    await vi.waitFor(() => expect(fetchEvents).toHaveBeenCalledTimes(1));
    const epoch = "63cbd3b0-4157-4c33-b92f-de0014d3415b";
    controllers[0]!.enqueue(
      new TextEncoder().encode(
        `${JSON.stringify({ type: "hello", reset: false, cursor: { epoch, sequence: 1 } })}\n`,
      ),
    );
    await Promise.resolve();

    // Hide the page and begin primary WS probe on foreground return.
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    bridge.livenessState = "probing";

    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Must NOT fire reconnect burst or reopen /api/ch/v1/events while primary WS probe is unconfirmed.
    expect(onReconnect).not.toHaveBeenCalled();
    expect(fetchEvents).toHaveBeenCalledTimes(1);

    // Primary WS probe confirms liveness (same generation -> zero redundant onReconnect storm).
    bridge.livenessState = "confirmed";
    for (const listener of [...listeners]) listener();

    await vi.waitFor(() => expect(fetchEvents).toHaveBeenCalledTimes(2));
    expect(onReconnect).not.toHaveBeenCalled();

    // If hello reports reset: true, subscribers are notified.
    controllers[1]!.enqueue(
      new TextEncoder().encode(
        `${JSON.stringify({ type: "hello", reset: true, cursor: { epoch: "new-epoch", sequence: 0 } })}\n`,
      ),
    );
    await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledTimes(1));
  } finally {
    stop();
    fetchEvents.mockRestore();
    delete (globalThis as Record<PropertyKey, unknown>)[SYNC_BRIDGE_KEY];
  }
});

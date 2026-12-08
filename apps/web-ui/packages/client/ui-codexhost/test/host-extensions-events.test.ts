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

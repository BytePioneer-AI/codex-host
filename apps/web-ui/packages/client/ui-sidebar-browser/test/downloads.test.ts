// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SIDEBAR_BROWSER_DOWNLOADS_PATH,
  type SidebarBrowserDownloadEvent,
  type SidebarBrowserRemoteDownloadLifecycleEvent,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { DirectSession } from "../src/client/remote/DirectSession.ts";
import {
  dispatchRemoteDownload,
  registerSidebarBrowserDownloadEventHandler,
  registerSidebarBrowserDownloadHandler,
  type MobileDownloadsBridgeV1,
  type RemoteDownloadDescriptor,
} from "../src/client/remote/downloads.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import type { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";

class FakeSocket {
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  binaryType = "arraybuffer";
  readonly url: string;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: URL | string) {
    this.url = String(url);
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const group = this.listeners.get(type) ?? new Set();
    group.add(listener);
    this.listeners.set(type, group);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    for (const listener of this.listeners.get("open") ?? []) listener({});
  }

  emitJson(payload: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data: JSON.stringify(payload) });
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("RemoteFrame download events and unified tray bridge", () => {
  const originalWs = globalThis.WebSocket;
  let unregisterEventHandler: (() => void) | undefined;
  let unregisterHandler: (() => void) | undefined;

  afterEach(() => {
    FakeSocket.instances = [];
    globalThis.WebSocket = originalWs;
    unregisterEventHandler?.();
    unregisterEventHandler = undefined;
    unregisterHandler?.();
    unregisterHandler = undefined;
    delete (window as Window & { __codexhostMobileDownloads?: unknown }).__codexhostMobileDownloads;
  });

  function createFrame(options?: {
    onRemoteDownload?: (download: RemoteDownloadDescriptor) => void | Promise<void>;
    fetchImpl?: typeof fetch;
    triggerAnchor?: (url: string, fileName: string) => void;
  }) {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    const presentation = {
      current: [{ type: "visible", visible: true }],
      mount: vi.fn(() => () => {}),
      setNativeIframe: vi.fn(),
      setEditables: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RemotePresentation;
    const direct = {
      subscribe: vi.fn(() => () => {}),
    } as unknown as DirectSession;

    const frame = new RemoteFrame(
      {
        tabId: "tab-1",
        initial: undefined,
        persist: vi.fn(),
        openRequested: vi.fn(),
      },
      "session-1:tab-1",
      presentation,
      direct,
      undefined,
      {
        forceStream: true,
        ...(options?.onRemoteDownload === undefined
          ? {}
          : { onRemoteDownload: options.onRemoteDownload }),
        downloadDispatch: {
          ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          ...(options?.triggerAnchor === undefined ? {} : { triggerAnchor: options.triggerAnchor }),
        },
      },
    );
    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();
    return { frame, socket };
  }

  it("forwards started, completed (deduped), and failed events to the registered unified download tray bridge", async () => {
    const lifecycleEvents: SidebarBrowserRemoteDownloadLifecycleEvent[] = [];
    unregisterEventHandler = registerSidebarBrowserDownloadEventHandler((event) => {
      lifecycleEvents.push(event);
    });

    const { frame, socket } = createFrame();
    const dlId = "11111111-1111-4111-8111-111111111111";

    socket.emitJson({
      type: "download",
      downloadId: dlId,
      tabId: "session-1:tab-1",
      fileName: "report.pdf",
      state: "started",
    } satisfies SidebarBrowserDownloadEvent);

    const completed: SidebarBrowserDownloadEvent = {
      type: "download",
      downloadId: dlId,
      tabId: "session-1:tab-1",
      fileName: "report.pdf",
      state: "completed",
      sizeBytes: 4096,
    };
    socket.emitJson(completed);
    // Duplicate completed event is ignored.
    socket.emitJson(completed);

    const failedId = "22222222-2222-4222-8222-222222222222";
    socket.emitJson({
      type: "download",
      downloadId: failedId,
      tabId: "session-1:tab-1",
      fileName: "huge.iso",
      state: "failed",
      error: "File exceeds the 100 MB download limit.",
    } satisfies SidebarBrowserDownloadEvent);

    await flushMicrotasks();

    expect(lifecycleEvents).toHaveLength(3);
    expect(lifecycleEvents[0]).toMatchObject({
      downloadId: dlId,
      fileName: "report.pdf",
      state: "started",
    });
    expect(lifecycleEvents[1]).toMatchObject({
      downloadId: dlId,
      fileName: "report.pdf",
      state: "completed",
      sizeBytes: 4096,
    });
    expect(lifecycleEvents[1]?.url).toContain(`${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${dlId}`);
    expect(lifecycleEvents[2]).toMatchObject({
      downloadId: failedId,
      fileName: "huge.iso",
      state: "failed",
      error: "File exceeds the 100 MB download limit.",
    });

    await frame.dispose();
  });

  it("streams chunks with v1 object arguments to window.__codexhostMobileDownloads when no tray bridge is registered", async () => {
    const calls: Array<{ op: string; payload: unknown }> = [];
    const bridge: MobileDownloadsBridgeV1 = {
      version: 1,
      platform: "ios",
      begin: vi.fn(async (params) => {
        calls.push({ op: "begin", payload: params });
      }),
      writeChunk: vi.fn(async (params) => {
        calls.push({ op: "writeChunk", payload: params });
      }),
      finish: vi.fn(async (params) => {
        calls.push({ op: "finish", payload: params });
      }),
      abort: vi.fn(async (params) => {
        calls.push({ op: "abort", payload: params });
      }),
    };
    (
      window as Window & { __codexhostMobileDownloads?: MobileDownloadsBridgeV1 }
    ).__codexhostMobileDownloads = bridge;

    const chunks = [new TextEncoder().encode("hello "), new TextEncoder().encode("mobile")];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const fetchImpl = vi.fn(
      async () =>
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": "12",
          },
        }),
    ) as unknown as typeof fetch;

    const { frame, socket } = createFrame({ fetchImpl });
    const dlId = "33333333-3333-4333-8333-333333333333";
    socket.emitJson({
      type: "download",
      downloadId: dlId,
      tabId: "session-1:tab-1",
      fileName: "mobile.txt",
      state: "completed",
      sizeBytes: 12,
    } satisfies SidebarBrowserDownloadEvent);
    await flushMicrotasks();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining(`${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${dlId}`),
      { credentials: "same-origin" },
    );
    expect(calls[0]).toEqual({
      op: "begin",
      payload: {
        id: dlId,
        fileName: "mobile.txt",
        mimeType: "application/octet-stream",
        totalBytes: 12,
      },
    });
    const writtenChunks = calls
      .filter((entry) => entry.op === "writeChunk")
      .map((entry) => {
        const chunk = entry.payload as { id: string; dataBase64: string };
        expect(chunk.id).toBe(dlId);
        return Buffer.from(chunk.dataBase64, "base64").toString("utf8");
      });
    expect(writtenChunks.join("")).toBe("hello mobile");
    expect(calls.at(-1)).toEqual({ op: "finish", payload: { id: dlId } });

    await frame.dispose();
  });

  it("falls back to anchor download when neither callback nor mobile bridge exists, and supports registered handler", async () => {
    const anchorCalls: Array<{ url: string; fileName: string }> = [];
    const kind = await dispatchRemoteDownload(
      {
        id: "44444444-4444-4444-8444-444444444444",
        url: "/api/sidebar-browser/downloads/44444444-4444-4444-8444-444444444444",
        fileName: "sample.txt",
        sizeBytes: 5,
      },
      {
        triggerAnchor: (url, fileName) => {
          anchorCalls.push({ url, fileName });
        },
      },
    );
    expect(kind).toBe("browser-anchor");
    expect(anchorCalls).toEqual([
      {
        url: "/api/sidebar-browser/downloads/44444444-4444-4444-8444-444444444444",
        fileName: "sample.txt",
      },
    ]);

    const registered = vi.fn();
    unregisterHandler = registerSidebarBrowserDownloadHandler(registered);
    const kindWithHandler = await dispatchRemoteDownload({
      id: "55555555-5555-4555-8555-555555555555",
      url: "/api/sidebar-browser/downloads/55555555-5555-4555-8555-555555555555",
      fileName: "from-plugin.txt",
    });
    expect(kindWithHandler).toBe("callback");
    expect(registered).toHaveBeenCalledTimes(1);
  });
});

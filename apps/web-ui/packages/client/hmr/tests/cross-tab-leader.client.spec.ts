/** Cross-tab Web Locks + BroadcastChannel coordination for client HMR EventSources. */
import { Context } from "@deepseek-ai/cordis";
import type { ClientModuleLoader } from "@deepseek-ai/dsh-client-modules/client";
import { afterEach, expect, it, vi } from "vitest";
import { apply, inject } from "../src/client/index.ts";

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  readonly name: string;
  private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

  constructor(name: string) {
    this.name = name;
    let group = FakeBroadcastChannel.channels.get(name);
    if (!group) {
      group = new Set();
      FakeBroadcastChannel.channels.set(name, group);
    }
    group.add(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<unknown>) => void): void {
    if (type === "message") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent<unknown>) => void): void {
    if (type === "message") this.listeners.delete(listener);
  }

  postMessage(data: unknown): void {
    const group = FakeBroadcastChannel.channels.get(this.name);
    if (!group) return;
    for (const peer of [...group]) {
      if (peer === this) continue;
      for (const listener of [...peer.listeners]) {
        listener({ data } as MessageEvent<unknown>);
      }
    }
  }

  close(): void {
    this.listeners.clear();
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

class FakeLockManager {
  private held = new Set<string>();
  private queues = new Map<
    string,
    Array<{
      signal: AbortSignal | undefined;
      run: () => void;
      reject: (reason: unknown) => void;
    }>
  >();

  request(
    name: string,
    optionsOrCallback: { signal?: AbortSignal } | (() => Promise<unknown> | unknown),
    maybeCallback?: () => Promise<unknown> | unknown,
  ): Promise<unknown> {
    const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
    if (options.signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      const start = (): void => {
        if (options.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          this.drain(name);
          return;
        }
        this.held.add(name);
        Promise.resolve()
          .then(() => callback())
          .then(
            (value) => {
              this.held.delete(name);
              this.drain(name);
              resolve(value);
            },
            (error) => {
              this.held.delete(name);
              this.drain(name);
              reject(error);
            },
          );
      };
      if (!this.held.has(name)) {
        start();
        return;
      }
      let queue = this.queues.get(name);
      if (!queue) {
        queue = [];
        this.queues.set(name, queue);
      }
      const entry = { signal: options.signal, run: start, reject };
      queue.push(entry);
      options.signal?.addEventListener(
        "abort",
        () => {
          const idx = queue!.indexOf(entry);
          if (idx >= 0) queue!.splice(idx, 1);
          reject(new DOMException("Aborted", "AbortError"));
        },
        { once: true },
      );
    });
  }

  private drain(name: string): void {
    if (this.held.has(name)) return;
    const queue = this.queues.get(name);
    while (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal?.aborted) continue;
      next.run();
      return;
    }
  }
}

class FakeDocument {
  visibilityState: "visible" | "hidden" = "visible";
  private readonly listeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === "visibilitychange") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === "visibilitychange") this.listeners.delete(listener);
  }

  setVisibility(next: "visible" | "hidden"): void {
    this.visibilityState = next;
    for (const listener of [...this.listeners]) listener();
  }
}

afterEach(() => {
  FakeBroadcastChannel.channels.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shares one EventSource per origin across tabs, broadcasts frames, and releases connections when hidden", async () => {
  const locks = new FakeLockManager();
  const fakeDoc = new FakeDocument();
  const opened: Array<{
    url: string;
    closed: boolean;
    emit: (data: string) => void;
  }> = [];

  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  vi.stubGlobal("navigator", { locks });
  vi.stubGlobal("document", fakeDoc);
  vi.stubGlobal(
    "EventSource",
    class {
      private listeners = new Set<(event: { data: string }) => void>();
      private record: { url: string; closed: boolean; emit: (data: string) => void };

      constructor(url: string) {
        this.record = {
          url,
          closed: false,
          emit: (data: string) => {
            for (const listener of [...this.listeners]) listener({ data });
          },
        };
        opened.push(this.record);
      }

      addEventListener(type: string, listener: (event: { data: string }) => void): void {
        if (type === "message") this.listeners.add(listener);
      }

      close(): void {
        this.record.closed = true;
      }
    },
  );

  const tab1Sync = vi.fn(async () => {});
  const tab1Reload = vi.fn(async () => {});
  const tab2Sync = vi.fn(async () => {});
  const tab2Reload = vi.fn(async () => {});

  const ctx1 = new Context();
  ctx1.provide("modules", {
    entries: { sync: tab1Sync, reload: tab1Reload },
  } as unknown as ClientModuleLoader);
  const ctx2 = new Context();
  ctx2.provide("modules", {
    entries: { sync: tab2Sync, reload: tab2Reload },
  } as unknown as ClientModuleLoader);

  const fiber1 = ctx1.plugin({ apply, inject });
  const fiber2 = ctx2.plugin({ apply, inject });
  try {
    await fiber1.await();
    await fiber2.await();
    await vi.waitFor(() => expect(opened.length).toBe(1));

    // Only one EventSource should be opened across both tabs.
    expect(opened).toHaveLength(1);

    // A frame delivered to the leader tab must reach both tabs.
    opened[0]!.emit(JSON.stringify({ type: "rebuilt", id: "pkg-a", rev: "rev-2" }));
    await vi.waitFor(() => {
      expect(tab1Reload).toHaveBeenCalledWith("pkg-a", "rev-2");
      expect(tab2Reload).toHaveBeenCalledWith("pkg-a", "rev-2");
    });

    // Hiding the document must close the leader's EventSource so background tabs hold zero HTTP/1.1 slots.
    fakeDoc.setVisibility("hidden");
    expect(opened[0]!.closed).toBe(true);

    // Becoming visible again re-acquires leadership with a single fresh EventSource.
    fakeDoc.setVisibility("visible");
    await vi.waitFor(() => expect(opened.filter((s) => !s.closed)).toHaveLength(1));
  } finally {
    await fiber1.dispose();
    await fiber2.dispose();
    await ctx1.fiber.dispose();
    await ctx2.fiber.dispose();
  }
  expect(opened.every((s) => s.closed)).toBe(true);
});

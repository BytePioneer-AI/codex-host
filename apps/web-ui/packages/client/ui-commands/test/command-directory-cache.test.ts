import { Context } from "@deepseek-ai/cordis";
import type { CommandDescriptor } from "@deepseek-ai/dsh-commands/types";
import type { InputTriggerSource } from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandUiRuntime } from "../src/client/service.ts";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function createHarness(options: {
  readonly sessionsById: Record<
    string,
    {
      readonly openState: "opening" | "open";
      readonly ready: Promise<void>;
      readonly row: Record<string, unknown>;
    }
  >;
  readonly listCommands: (
    sessionId: SessionId,
  ) => Promise<
    | { ok: true; value: readonly CommandDescriptor[] }
    | { ok: false; error: { code: string; message: string } }
  >;
}) {
  let registeredSource: InputTriggerSource | undefined;
  const remoteHandlers = new Map<string, Set<(...args: unknown[]) => void>>();

  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: Object.fromEntries(
          Object.entries(options.sessionsById).map(([id, s]) => [id, s.row]),
        ),
      }),
      subscribe: () => () => {},
    },
    subagentAddress: () => undefined,
    binding: (id: SessionId) => {
      const target = options.sessionsById[id];
      if (!target) return undefined;
      return {
        session: {
          getSnapshot: () => ({ openState: target.openState, openError: undefined }),
        },
      };
    },
    using: async <T>(
      id: SessionId,
      _opts: unknown,
      fn: (ref: {
        binding: { session: { getSnapshot: () => { openState: string; openError: undefined } } };
        ready: Promise<unknown>;
      }) => Promise<T>,
    ): Promise<T> => {
      const target = options.sessionsById[id]!;
      const binding = {
        session: {
          getSnapshot: () => ({ openState: target.openState, openError: undefined }),
        },
      };
      return await fn({ binding, ready: target.ready });
    },
    scope: () => undefined,
  };

  const ctx = new Context() as unknown as Record<string, unknown>;
  const originalGet = (ctx as unknown as Context).get.bind(ctx);
  (ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
    if (name === "locale") return { bind: () => (key: string) => key };
    if (name === "inputTriggers") {
      return {
        registerSource: (src: InputTriggerSource) => {
          registeredSource = src;
          return () => {};
        },
      };
    }
    if (name === "sessions") return sessions;
    return originalGet(name as never);
  };
  ctx.remote = {
    commands: {
      list: options.listCommands,
      execute: vi.fn(),
    },
    $on: (name: string, fn: (...args: unknown[]) => void) => {
      let set = remoteHandlers.get(name);
      if (!set) {
        set = new Set();
        remoteHandlers.set(name, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
  };
  const realCtx = ctx as unknown as Context;
  const runtime = new CommandUiRuntime(realCtx);
  return {
    runtime,
    source: () => registeredSource!,
    emitEvent: (name: string, ...args: unknown[]) => {
      realCtx.emit(name as never, ...(args as [never]));
    },
    emitRemote: (name: string, ...args: unknown[]) => {
      for (const fn of remoteHandlers.get(name) ?? []) fn(...args);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CommandUiRuntime instant local actions & persistent SWR cache (#3694)", () => {
  it("exposes local fixed actions immediately while session history and remote command catalog are still loading", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());

    const sessionId = "remote:s1" as SessionId;
    let resolveOpen!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveOpen = resolve;
    });
    const sessionRecord = {
      openState: "opening" as "opening" | "open",
      ready,
      row: {
        blank: false,
        projectionValues: {
          threadReference: { hostId: "remote-peer:peer-1" },
          harnessIdentity: { id: "claude-code" },
        },
      },
    };

    const listCommands = vi.fn(async () => ({
      ok: true as const,
      value: [{ name: "compact", description: "Compact history" }],
    }));

    const { runtime, source } = createHarness({
      sessionsById: { [sessionId]: sessionRecord },
      listCommands,
    });
    const onUpload = vi.fn();
    runtime.register({
      name: "file",
      label: () => "Upload file",
      available: () => true,
      ui: { kind: "action", run: onUpload },
    });

    const onUpdate = vi.fn();
    const unsub = source().subscribeCandidates?.({ sessionId }, onUpdate);

    // Menu opens while session is still opening (not open yet): local "file" action appears immediately!
    const coldRows = await source().candidates(
      { sessionId },
      {
        launcher: "command",
        query: "",
        position: "leading",
        drilled: false,
        signal: new AbortController().signal,
      },
    );
    expect(coldRows.map((r) => r.name)).toEqual(["file", "__commands_loading__"]);
    expect(coldRows[0]?.disabledReason).toBeUndefined();
    expect(coldRows[1]?.busy).toBe(true);
    expect(coldRows[1]?.disabledReason).toBe("status.loadingCommands");

    // Local fixed action is immediately clickable even before remote commands arrive.
    const pickResult = source().onPick({
      candidate: coldRows[0]!,
      session: { sessionId },
      position: "leading",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 0, draftRev: 1 },
    });
    expect(pickResult).toBe("handled");
    expect(onUpload).toHaveBeenCalledTimes(1);

    // Once session finishes opening, background fetch completes and updates menu in place.
    sessionRecord.openState = "open";
    resolveOpen();
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));

    const readyRows = await source().candidates(
      { sessionId },
      {
        launcher: "command",
        query: "",
        position: "leading",
        drilled: false,
        signal: new AbortController().signal,
      },
    );
    expect(readyRows.map((r) => r.name)).toEqual(["file", "compact"]);
    unsub?.();
  });

  it("reuses persisted catalog across page refresh and sibling sessions, and keeps snapshot across reconnects (SWR)", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const s1 = "remote:s1" as SessionId;
    const s2 = "remote:s2" as SessionId;
    const row = {
      blank: false,
      projectionValues: {
        threadReference: { hostId: "remote-peer:peer-1" },
        harnessIdentity: { id: "claude-code" },
      },
    };

    // 1. First load populates persisted cache.
    const first = createHarness({
      sessionsById: { [s1]: { openState: "open", ready: Promise.resolve(), row } },
      listCommands: async () => ({
        ok: true,
        value: [{ name: "compact", description: "Compact" }],
      }),
    });
    await first
      .source()
      .candidates(
        { sessionId: s1 },
        { query: "", position: "leading", drilled: false, signal: new AbortController().signal },
      );

    // 2. Simulate page refresh + switching to sibling session s2 on same host+agent with slow network.
    let resolveBg!: (value: { ok: true; value: readonly CommandDescriptor[] }) => void;
    let calls = 0;
    const second = createHarness({
      sessionsById: { [s2]: { openState: "open", ready: Promise.resolve(), row } },
      listCommands: () => {
        calls += 1;
        return new Promise((resolve) => {
          resolveBg = resolve;
        });
      },
    });
    second.runtime.register({
      name: "file",
      label: () => "Upload file",
      available: () => true,
      ui: { kind: "action", run: () => {} },
    });
    const onChange = vi.fn();
    const unsub = second.source().subscribeCandidates?.({ sessionId: s2 }, onChange);

    // Immediate 0ms hit from persisted cache without waiting on slow network!
    const instant = await second
      .source()
      .candidates(
        { sessionId: s2 },
        { query: "", position: "leading", drilled: false, signal: new AbortController().signal },
      );
    expect(instant.map((r) => r.name)).toEqual(["file", "compact"]);
    expect(calls).toBe(1);
    expect(onChange).not.toHaveBeenCalled();

    // Background refresh returns updated catalog with new command -> notifies UI once.
    resolveBg({
      ok: true,
      value: [
        { name: "compact", description: "Compact" },
        { name: "plan", description: "Plan" },
      ],
    });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));

    const updated = await second
      .source()
      .candidates(
        { sessionId: s2 },
        { query: "", position: "leading", drilled: false, signal: new AbortController().signal },
      );
    expect(updated.map((r) => r.name)).toEqual(["file", "plan", "compact"]);

    // 3. Reconnect (connection/reset) keeps existing commands visible instead of collapsing to skeleton.
    let resolveReconnect!: (value: { ok: true; value: readonly CommandDescriptor[] }) => void;
    second.emitEvent("connection/reset");
    const duringReconnect = await second
      .source()
      .candidates(
        { sessionId: s2 },
        { query: "", position: "leading", drilled: false, signal: new AbortController().signal },
      );
    expect(duringReconnect.map((r) => r.name)).toEqual(["file", "plan", "compact"]);
    // Same catalog returned after reconnect -> no spurious re-notification.
    resolveReconnect = resolveBg;
    resolveReconnect({
      ok: true,
      value: [
        { name: "compact", description: "Compact" },
        { name: "plan", description: "Plan" },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onChange).toHaveBeenCalledTimes(1);
    unsub?.();
  });
});

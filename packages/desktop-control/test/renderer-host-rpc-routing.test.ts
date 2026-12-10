import { runInNewContext } from "node:vm";
import {
  decodeHarnessPluginRoute,
  encodeHarnessPluginRoute,
  harnessPluginRouteSchema,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { installRendererDraftPrewarmPolicyDirect } from "../src/renderer-draft-prewarm-policy.js";
import type { RendererHostRouting as Routing } from "../src/renderer-host-routing.js";

const carrier = encodeHarnessPluginRoute(
  harnessPluginRouteSchema.parse({
    harnessId: "claude-code",
    model: { id: "claude-model-v1.c29ubmV0" },
    thinkingOptionId: "auto",
  }),
);

/** Desktop 26.1027: managers live in the main process; the Renderer keeps one
 * capnweb stub per Host in a signal family of the app scope store. */
function setup(
  options: {
    connectionFamilies?: number;
    nativeManager?: boolean;
    unavailableNativeRegistry?: boolean;
    hosts?: string[];
  } = {},
) {
  const rpc = {
    getConversation: vi.fn(async () => ({ requests: [] })),
    replyWithCommandExecutionApprovalDecision: vi.fn(async () => undefined),
    replyWithFileChangeApprovalDecision: vi.fn(async () => undefined),
    sendRequest: vi.fn(async () => ({ entries: [] })),
    clearPrewarmedThreads: vi.fn(async () => undefined),
  };
  const connections = new Map(
    (options.hosts ?? ["local"]).map((hostId) => [
      hostId,
      { status: "ready", client: { hostId, rpc: { ...rpc } } },
    ]),
  );
  const signal = (value: unknown) => ({ value: { get: () => value, set: vi.fn() } });
  const familyBindings = new Map<unknown, Map<unknown, unknown>>([
    // Account clients share the Host key but not the connection value shape.
    [{ kind: "signal-family" }, new Map([["local", signal({ hostId: "local", rpc: {} })]])],
  ]);
  for (let index = 0; index < (options.connectionFamilies ?? 1); index += 1) {
    familyBindings.set(
      { kind: "signal-family" },
      new Map([...connections].map(([hostId, connection]) => [hostId, signal(connection)])),
    );
  }
  const store = { familyBindings, parent: undefined };
  const handle = {
    chain: {},
    node: { parent: store },
    scope: {},
    get: vi.fn(),
    set: vi.fn(),
    watch: vi.fn(),
  };
  const rootFiber = {
    memoizedState: { memoizedState: { current: handle }, next: null },
    child: null,
    sibling: null,
  };
  const container = { __reactContainer$app: rootFiber };
  const composerFiber = {
    memoizedProps: { executionTargetHostId: "local" },
    memoizedState: options.nativeManager
      ? {
          memoizedState: {
            getHostId: () => "local",
            sendRequest: vi.fn(),
            requestClient: {
              sendRequest: vi.fn(),
              prewarmThreadStart: vi.fn(),
              enqueueRequest: vi.fn(),
            },
            prewarmedThreadManager: { discardAllPrewarmedThreads: vi.fn() },
          },
          next: null,
        }
      : options.unavailableNativeRegistry
        ? {
            memoizedState: {
              addManager: vi.fn(),
              getForHostId: () => null,
              waitForManagerForHostId: vi.fn(),
            },
            next: null,
          }
        : null,
    return: null,
  };
  const editors = [
    {
      __reactFiber$app: composerFiber,
      parentElement: null,
      matches: () => true,
      querySelectorAll: () => [],
    },
  ];
  const queryEditors = vi.fn(() => editors);
  const sent: unknown[] = [];
  class MessagePort {
    postMessage(message: unknown): void {
      sent.push(message);
    }
  }
  const target: Record<string, unknown> = {};
  const renderer = {
    async evaluate<T>(expression: string): Promise<T> {
      return await runInNewContext(expression, {
        document: {
          querySelectorAll: queryEditors,
          getElementById: (id: string) => (id === "root" ? container : null),
        },
        window: target,
        MessagePort,
        crypto: globalThis.crypto,
        TextEncoder,
        TextDecoder,
        Uint8Array,
        setTimeout,
        clearTimeout,
      });
    },
  };
  const post = (message: unknown) =>
    (MessagePort.prototype as { postMessage(message: unknown): void }).postMessage.call(
      new MessagePort(),
      message,
    );
  return {
    renderer,
    target,
    rpc,
    connections,
    sent,
    post,
    MessagePort,
    editors,
    composerFiber,
    familyBindings,
    queryEditors,
  };
}

function policyOf(route: ReturnType<Routing["forHost"]>) {
  if (!route) throw new Error("Host route is unavailable");
  return route.policy;
}

async function install(fixture: ReturnType<typeof setup>): Promise<Routing> {
  await installRendererDraftPrewarmPolicyDirect(fixture.renderer);
  return fixture.target.__codexhostHostRoutingV1 as Routing;
}

it("forwards remote approvals through native owner coordination and rejects retired RPC managers", async () => {
  const f = setup({ hosts: ["local", "ssh:a", "ssh:b"] });
  const routing = await install(f);
  try {
    const route = routing.forHost("ssh:a");
    if (!route || !("kind" in route.manager)) throw new Error("RPC route missing");
    await expect(route.manager.getConversation?.("same")).resolves.toEqual({ requests: [] });
    await route.manager.replyWithCommandExecutionApprovalDecision?.("same", 7, "accept");
    expect(f.rpc.replyWithCommandExecutionApprovalDecision).toHaveBeenCalledWith(
      "same",
      7,
      "accept",
    );
    const connection = f.connections.get("ssh:a");
    if (!connection) throw new Error("Fixture connection missing");
    connection.status = "disconnected";
    await expect(
      route.manager.replyWithFileChangeApprovalDecision?.("same", 7, "decline"),
    ).rejects.toThrow("retired");
    expect(f.rpc.replyWithFileChangeApprovalDecision).not.toHaveBeenCalled();
  } finally {
    routing.dispose();
  }
});

it("does not search Composer trees when reading or sending through a known RPC Host", async () => {
  vi.useFakeTimers();
  const f = setup();
  const routing = await install(f);
  try {
    const scans = f.queryEditors.mock.calls.length;
    const route = routing.forHost("local");
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(2000);
      expect(routing.forHost("local")).toBe(route);
      route?.policy.requestTarget();
      await route?.manager.sendRequest("model/list", {});
    }
    expect(f.queryEditors).toHaveBeenCalledTimes(scans);
  } finally {
    routing.dispose();
    vi.useRealTimers();
  }
});

it("discovers a scoped Composer without searching unrelated Composer trees", async () => {
  const f = setup();
  const routing = await install(f);
  try {
    const scans = f.queryEditors.mock.calls.length;
    for (let i = 0; i < 20; i++) {
      expect(routing.hostIdForComposer(f.editors[0])).toBe("local");
      expect(routing.forComposer(f.editors[0])?.manager).toMatchObject({
        kind: "main-process-rpc",
      });
    }
    expect(f.queryEditors).toHaveBeenCalledTimes(scans);
  } finally {
    routing.dispose();
  }
});

it.each(["composer", "hosts"])(
  "discovers a late native owner on the same editor through %s reconciliation",
  async (entry) => {
    const f = setup({ nativeManager: true, hosts: ["local", "remote-ssh:other"] });
    const hook = f.composerFiber.memoizedState;
    f.composerFiber.memoizedState = null;
    const routing = await install(f);
    try {
      const before = routing.forHost("local");
      const remote = routing.forHost("remote-ssh:other");
      expect(before?.manager).toHaveProperty("kind", "main-process-rpc");
      f.composerFiber.memoizedState = hook;
      if (entry === "composer") routing.hostIdForComposer(f.editors[0]);
      else routing.knownHostIds?.();
      const after = routing.forHost("local");
      expect(after?.manager).toBe(hook?.memoizedState);
      expect(() => before?.policy.requestTarget()).toThrow("retired");
      expect(routing.forHost("remote-ssh:other")).toBe(remote);
      // The native router still reads current owners after adoption.
      f.composerFiber.memoizedState = null;
      expect(routing.forHost("local")?.manager).toHaveProperty("kind", "main-process-rpc");
      f.composerFiber.memoizedState = hook;
      expect(routing.forHost("local")?.manager).toBe(hook?.memoizedState);
    } finally {
      routing.dispose();
    }
  },
);

it("reconciles a mounted Composer through the Controller's existing installation check", async () => {
  const f = setup({ nativeManager: true });
  const editor = f.editors.pop();
  if (!editor) throw new Error("Missing editor");
  const routing = await install(f);
  try {
    expect(routing.forHost("local")?.manager).toHaveProperty("kind", "main-process-rpc");
    f.editors.push(editor);
    expect(await install(f)).toBe(routing);
    expect(routing.forHost("local")?.manager).toBe(f.composerFiber.memoizedState?.memoizedState);
  } finally {
    routing.dispose();
  }
});

function creation(
  method: string,
  model: string,
  options: Record<string, unknown>,
  config?: Record<string, unknown>,
) {
  return [
    "push",
    [
      "pipeline",
      -188,
      [method],
      [
        {
          input: [[{ type: "text", text: "hello" }]],
          collaborationMode: { mode: "default", settings: { model, reasoning_effort: "high" } },
          cwd: "/work",
          ...(config === undefined ? {} : { config }),
        },
        options,
      ],
    ],
  ];
}

it.each([false, true])(
  "keeps SSH RPC routes when the local native manager is ready (late=%s)",
  async (late) => {
    const hostId = "remote-ssh:other";
    const f = setup({ nativeManager: true, hosts: ["local", hostId] });
    const editor = late ? f.editors.pop() : undefined;
    const routing = await install(f);
    const before = routing.forHost(hostId);
    expect(before?.manager).toMatchObject({ kind: "main-process-rpc" });
    const localBefore = late ? routing.forHost("local") : null;
    localBefore?.policy.select(carrier, "client-new-thread:local");
    before?.policy.select(carrier, "client-new-thread:ssh");
    if (editor) f.editors.push(editor);
    try {
      // Composer reconciliation enumerates Hosts before reading per-Host clients.
      expect(routing.knownHostIds?.()).toEqual(expect.arrayContaining(["local", hostId]));
      expect(routing.forHost("local")?.manager).toBe(f.composerFiber.memoizedState?.memoizedState);
      expect(routing.forHost(hostId)).toBe(before);
      expect(routing.knownHostIds?.()).toEqual(expect.arrayContaining(["local", hostId]));
      f.composerFiber.memoizedProps.executionTargetHostId = hostId;
      expect(routing.hostIdForComposer()).toBe(hostId);
      expect(routing.forComposer()).toBe(before);
      await before?.manager.sendRequest("model/list", {});
      expect(f.rpc.sendRequest).toHaveBeenCalledExactlyOnceWith("model/list", {});
      if (localBefore) expect(() => localBefore.policy.requestTarget()).toThrow("retired");
      const local = creation("startConversation", "gpt-6.1-sol", {
        clientThreadId: "client-new-thread:local",
      });
      f.post(local);
      expect(f.sent.at(-1)).toBe(local);
      f.post(
        creation("startConversation", "gpt-6.1-sol", { clientThreadId: "client-new-thread:ssh" }),
      );
      expect(JSON.stringify(f.sent.at(-1))).toContain(carrier);
    } finally {
      routing.dispose();
    }
  },
);

it("re-resolves only ready SSH RPC clients after native adoption", async () => {
  const hostId = "remote-ssh:other";
  const f = setup({ nativeManager: true, hosts: ["local", hostId] });
  const routing = await install(f);
  try {
    const before = routing.forHost(hostId);
    expect(before).not.toBeNull();
    const connection = f.connections.get(hostId);
    if (!connection) throw new Error("Missing connection fixture");
    connection.status = "connecting";
    expect(routing.forHost(hostId)).toBeNull();
    expect(() => before?.policy.requestTarget()).toThrow("retired");
    connection.client.rpc = {
      ...connection.client.rpc,
      sendRequest: vi.fn(async () => ({ entries: [] })),
    };
    connection.status = "ready";
    const after = routing.forHost(hostId);
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
    await after?.manager.sendRequest("model/list", {});
    expect(connection.client.rpc.sendRequest).toHaveBeenCalledExactlyOnceWith("model/list", {});
  } finally {
    routing.dispose();
  }
});

it("keeps legacy Remote Control RPC fallback without connection-generation signals", async () => {
  const hostId = "remote-control:legacy";
  const f = setup({ nativeManager: true, hosts: ["local", hostId] });
  const routing = await install(f);
  try {
    const route = routing.forHost(hostId);
    expect(route?.manager).toMatchObject({ kind: "main-process-rpc" });
    await route?.manager.sendRequest("model/list", {});
    expect(f.rpc.sendRequest).toHaveBeenCalledExactlyOnceWith("model/list", {});
  } finally {
    routing.dispose();
  }
});

it("re-discovers the current RPC family instead of keeping an old ready family", async () => {
  const hostId = "remote-ssh:other";
  const f = setup({ nativeManager: true, hosts: ["local", hostId] });
  const routing = await install(f);
  try {
    const before = routing.forHost(hostId);
    expect(before).not.toBeNull();
    const peer = {
      sendRequest: vi.fn(async () => ({ current: true })),
      clearPrewarmedThreads: vi.fn(),
    };
    f.familyBindings.clear();
    f.familyBindings.set(
      { kind: "signal-family" },
      new Map([
        [
          hostId,
          {
            value: { get: () => ({ status: "ready", client: { hostId, rpc: peer } }) },
          },
        ],
      ]),
    );
    expect(() => before?.policy.requestTarget()).toThrow("retired");
    const after = routing.forHost(hostId);
    expect(after).not.toBe(before);
    await expect(after?.manager.sendRequest("model/list", {})).resolves.toEqual({ current: true });
    expect(peer.sendRequest).toHaveBeenCalledOnce();
  } finally {
    routing.dispose();
  }
});

it("reads one discovered RPC family without remounting unrelated native signals", async () => {
  const threadSignal = vi.fn(() => null);
  const hashSignal = vi.fn(() => null);
  const hostSignal = vi.fn(() => null);
  const f = setup({ hosts: ["local"] });
  f.familyBindings.set(
    { kind: "signal-family" },
    new Map([
      ['{"conversationId":"thread","hostId":"local"}', { value: { get: threadSignal } }],
      ["1463309241", { value: { get: hashSignal } }],
      ["local", { value: { get: hostSignal } }],
    ]),
  );
  const routing = await install(f);
  try {
    const scans = hostSignal.mock.calls.length;
    expect(scans).toBeGreaterThan(0);
    const route = routing.forHost("local");
    for (let read = 0; read < 5; read += 1) {
      expect(routing.forHost("local")).toBe(route);
      expect(routing.knownHostIds?.()).toContain("local");
      route?.policy.requestTarget();
    }
    expect(hostSignal).toHaveBeenCalledTimes(scans);
    expect(threadSignal).not.toHaveBeenCalled();
    expect(hashSignal).not.toHaveBeenCalled();
  } finally {
    routing.dispose();
  }
});

it("returns to the ready RPC peer when a native Host disappears", async () => {
  const f = setup({ nativeManager: true });
  const routing = await install(f);
  try {
    const native = routing.forHost("local");
    expect(native?.manager).toHaveProperty("requestClient");
    f.composerFiber.memoizedState = null;
    const fallback = routing.forHost("local");
    expect(fallback?.manager).toMatchObject({ kind: "main-process-rpc" });
    expect(() => native?.policy.requestTarget()).toThrow("retired");
    await fallback?.manager.sendRequest("model/list", {});
    expect(f.rpc.sendRequest).toHaveBeenCalledOnce();
  } finally {
    routing.dispose();
  }
});

it.each(["disconnected", "connecting", "ambiguous", "unreadable"])(
  "retires Remote Control RPC fallback for %s generations even while its RPC stub stays ready",
  async (failure) => {
    const hostId = "remote-control:guarded";
    const f = setup({ nativeManager: true, hosts: ["local", hostId] });
    let state = "connected",
      revision = 1,
      unreadable = false;
    const holder = () => ({
      state$: {
        get: () => {
          if (unreadable) throw new Error("Connection unavailable");
          return state;
        },
      },
      revision$: { get: () => revision },
      appServerVersion$: { get: () => "test" },
    });
    f.familyBindings.set({}, new Map([[hostId, { value: holder() }]]));
    const routing = await install(f);
    try {
      const before = routing.forHost(hostId);
      expect(before).not.toBeNull();
      const ambiguous = {};
      if (failure === "ambiguous")
        f.familyBindings.set(ambiguous, new Map([[hostId, { value: holder() }]]));
      else if (failure === "unreadable") unreadable = true;
      else state = failure;
      expect(() => before?.policy.requestTarget()).toThrow("retired");
      expect(routing.forHost(hostId)).toBeNull();
      expect(routing.knownHostIds?.()).not.toContain(hostId);
      f.composerFiber.memoizedProps.executionTargetHostId = hostId;
      expect(routing.forComposer()).toBeNull();
      expect(f.rpc.sendRequest).not.toHaveBeenCalled();
      f.familyBindings.delete(ambiguous);
      unreadable = false;
      state = "connected";
      revision++;
      const after = routing.forHost(hostId);
      expect(after).not.toBeNull();
      expect(after).not.toBe(before);
      expect(routing.knownHostIds?.()).toContain(hostId);
      await after?.manager.sendRequest("model/list", {});
      expect(f.rpc.sendRequest).toHaveBeenCalledOnce();
    } finally {
      routing.dispose();
    }
  },
);

it("switches to a late native manager after starting without a Composer", async () => {
  const fixture = setup({ nativeManager: true });
  const editor = fixture.editors.pop();
  if (!editor) throw new Error("Synthetic Composer absent");
  const originalPost = fixture.MessagePort.prototype.postMessage;
  const routing = await install(fixture);
  const before = routing.forHost("local");
  expect(before?.manager).toMatchObject({ kind: "main-process-rpc" });
  fixture.editors.push(editor);
  try {
    const after = routing.forComposer();
    expect(after?.manager).toBe(fixture.composerFiber.memoizedState?.memoizedState);
    expect(() => before?.policy.requestTarget()).toThrow("retired");
    // RPC-only Hosts still need the shared carrier hook after this Host adopts native.
    expect(fixture.MessagePort.prototype.postMessage).not.toBe(originalPost);
    expect(routing.forHost("local")).toBe(after);
  } finally {
    routing.dispose();
    expect(fixture.MessagePort.prototype.postMessage).toBe(originalPost);
  }
});

it.each(["missing", "null", "undefined"])(
  "adopts a late manager using its request client Host when getHostId is %s",
  async (mode) => {
    const fixture = setup({ nativeManager: true });
    const editor = fixture.editors.pop();
    const manager = fixture.composerFiber.memoizedState?.memoizedState;
    if (!editor || !manager || !("requestClient" in manager))
      throw new Error("Missing fixture manager");
    Reflect.deleteProperty(fixture.composerFiber.memoizedProps, "executionTargetHostId");
    Object.assign(manager.requestClient, { hostId: "ssh:remote" });
    if (mode === "missing") Reflect.deleteProperty(manager, "getHostId");
    else
      Object.defineProperty(manager, "getHostId", {
        value: () => (mode === "null" ? null : undefined),
      });
    const originalPost = fixture.MessagePort.prototype.postMessage;
    const routing = await install(fixture);
    const before = routing.forHost("local");
    fixture.editors.push(editor);
    try {
      expect(routing.forComposer()?.hostId).toBe("ssh:remote");
      expect(routing.forHost("ssh:remote")?.manager).toBe(manager);
      // Adopting the remote Host must not retire the unrelated local RPC route.
      expect(routing.forHost("local")).toBe(before);
      expect(before?.policy.requestTarget()).toBe(before?.manager);
    } finally {
      routing.dispose();
      expect(fixture.MessagePort.prototype.postMessage).toBe(originalPost);
    }
  },
);

it.each(["throws", "empty", "non-string"])(
  "keeps every RPC routing entry point usable when a late native Host getter %s",
  async (mode) => {
    const fixture = setup({ nativeManager: true });
    const editor = fixture.editors.pop();
    const manager = fixture.composerFiber.memoizedState?.memoizedState;
    if (!editor || !manager || !("requestClient" in manager))
      throw new Error("Missing fixture manager");
    Object.defineProperty(manager, "getHostId", {
      get() {
        if (mode === "throws") throw new Error("Native Host owner unavailable");
        return () => (mode === "empty" ? "" : 42);
      },
    });
    const routing = await install(fixture);
    const before = routing.forHost("local");
    fixture.editors.push(editor);
    try {
      expect(routing.knownHostIds?.()).toEqual(["local"]);
      expect(routing.hostIdForComposer()).toBe("local");
      expect(routing.forComposer()).toBe(before);
      expect(routing.forHost("local")).toBe(before);
      await before?.manager.sendRequest("model/list", {});
      expect(fixture.rpc.sendRequest).toHaveBeenCalledExactlyOnceWith("model/list", {});
    } finally {
      routing.dispose();
    }
  },
);

it("routes Host requests through the main-process RPC client without native internals", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    const route = routing.forComposer();
    expect(route?.manager).toMatchObject({ kind: "main-process-rpc" });
    expect(route?.manager).not.toHaveProperty("requestClient");
    expect(routing.knownHostIds?.()).toEqual(["local"]);
    await route?.manager.sendRequest("codexhost/harness/display-settings/get", {});
    expect(fixture.rpc.sendRequest).toHaveBeenCalledWith(
      "codexhost/harness/display-settings/get",
      {},
    );
  } finally {
    routing.dispose();
  }
});

it("applies an external draft's carrier only to that draft's creation call", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    const policy = policyOf(routing.forComposer());
    expect(policy.select(carrier, "client-new-thread:external")).toBe(true);
    expect(fixture.rpc.clearPrewarmedThreads).toHaveBeenCalledTimes(1);
    const exported = ["export", -1320];
    fixture.post(
      creation("startConversation", "gpt-6.1-sol", {
        clientThreadId: "client-new-thread:external",
        onSettled: exported,
      }),
    );
    fixture.post(
      creation("startConversation", "gpt-6.1-sol", { clientThreadId: "client-new-thread:codex" }),
    );
    fixture.post(["push", ["pipeline", -188, ["sendRequest"], ["model/list", {}]]]);
    const [external, codex, request] = fixture.sent as [unknown[], unknown, unknown];
    const args = (external[1] as unknown[])[3] as Record<string, unknown>[];
    expect(args[0]?.collaborationMode).toEqual({
      mode: "default",
      settings: { model: carrier, reasoning_effort: "high" },
    });
    expect(args[1]).toEqual({ clientThreadId: "client-new-thread:external", onSettled: exported });
    expect(codex).toEqual(
      creation("startConversation", "gpt-6.1-sol", { clientThreadId: "client-new-thread:codex" }),
    );
    expect(request).toEqual(["push", ["pipeline", -188, ["sendRequest"], ["model/list", {}]]]);
  } finally {
    routing.dispose();
  }
});

// Native prepareConversation (Desktop 26.1106): with otherwise eligible inputs,
// a nonempty explicit config prevents consuming the cwd-keyed prewarm pool.
async function consumeCreationPrewarm(input: Record<string, unknown>, consume: () => string) {
  await Promise.resolve();
  const config = input.config;
  return config == null || Object.keys(config).length === 0 ? consume() : null;
}

it.each(["local", "remote-ssh:isolated", "remote-control:legacy"])(
  "does not consume a late official prewarm for an external draft on %s",
  async (hostId) => {
    const fixture = setup({ hosts: [hostId] });
    const routing = await install(fixture);
    try {
      const policy = policyOf(routing.forHost(hostId));
      policy.select(carrier, "client-new-thread:external");
      expect(fixture.rpc.clearPrewarmedThreads).toHaveBeenCalledOnce();
      for (const config of [
        undefined,
        {},
        { model_reasoning_effort: "low" },
        { model: "explicit", custom: { keep: true } },
      ]) {
        // A native prewarm can arrive after selection cleared the previous pool.
        fixture.post(creation("prewarmConversation", "official", {}));
        const consume = vi.fn(() => "official-thread");
        const message = creation("startConversation", "official", {
          clientThreadId: "client-new-thread:external",
        });
        const input = ((message[1] as unknown[])[3] as Record<string, unknown>[])[0];
        if (!input) throw new Error("Missing creation input");
        if (config !== undefined) input.config = config;
        Object.assign(input, {
          workspaceRoots: ["/work"],
          permissionsConfig: { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } },
          baseInstructions: null,
          defaultFeatureOverrides: {},
        });
        const original = structuredClone(message);
        fixture.post(message);
        const routed = (
          ((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as Record<string, unknown>[]
        )[0];
        if (!routed) throw new Error("Missing routed creation input");
        expect(await consumeCreationPrewarm(routed, consume)).not.toBe("official-thread");
        expect(consume).not.toHaveBeenCalled();
        expect(routed.config).toEqual({ model: carrier, ...config });
        expect(routed).toEqual({
          ...input,
          config: { model: carrier, ...config },
          collaborationMode: {
            mode: "default",
            settings: { model: carrier, reasoning_effort: "high" },
          },
        });
        expect(message).toEqual(original);
      }
      // An unrelated official draft retains the native warm path and input identity.
      for (const config of [undefined, {}, { model: "explicit" }]) {
        const official = creation(
          "startConversation",
          "official",
          { clientThreadId: "client-new-thread:codex" },
          config,
        );
        fixture.post(official);
        expect(fixture.sent.at(-1)).toBe(official);
        const input = ((official[1] as unknown[])[3] as Record<string, unknown>[])[0];
        if (!input) throw new Error("Missing official creation input");
        expect(await consumeCreationPrewarm(input, () => "official-thread")).toBe(
          config && Object.keys(config).length ? null : "official-thread",
        );
      }
    } finally {
      routing.dispose();
    }
  },
);

it.each(["disconnected", "replaced"])(
  "clears only the retired Host's drafts when its RPC is %s",
  async (change) => {
    const fixture = setup({ hosts: ["local", "remote"] });
    const routing = await install(fixture);
    try {
      const oldPolicy = policyOf(routing.forHost("local"));
      oldPolicy.select(carrier, "client-new-thread:local");
      policyOf(routing.forHost("remote")).select(carrier, "client-new-thread:remote");
      const connection = fixture.connections.get("local");
      if (!connection) throw new Error("Missing local fixture connection");
      if (change === "disconnected") connection.status = "disconnected";
      else connection.client.rpc = { ...fixture.rpc };
      const replacement = routing.forHost("local");
      expect(replacement === null).toBe(change === "disconnected");
      const local = creation("startConversation", "official", {
        clientThreadId: "client-new-thread:local",
      });
      fixture.post(local);
      expect(fixture.sent.at(-1)).toEqual(local);
      fixture.post(
        creation("startConversation", "official", { clientThreadId: "client-new-thread:remote" }),
      );
      expect(fixture.sent.at(-1)).toEqual(
        creation(
          "startConversation",
          carrier,
          { clientThreadId: "client-new-thread:remote" },
          { model: carrier },
        ),
      );
      connection.status = "ready";
      const next = policyOf(routing.forHost("local"));
      next.select(carrier, "client-new-thread:local");
      oldPolicy.dispose();
      fixture.post(local);
      expect(fixture.sent.at(-1)).toEqual(
        creation(
          "startConversation",
          carrier,
          { clientThreadId: "client-new-thread:local" },
          { model: carrier },
        ),
      );
      next.select(null);
      fixture.post(local);
      expect(fixture.sent.at(-1)).toEqual(local);
      fixture.post(
        creation("startConversation", "official", { clientThreadId: "client-new-thread:remote" }),
      );
      expect(fixture.sent.at(-1)).toEqual(
        creation(
          "startConversation",
          carrier,
          { clientThreadId: "client-new-thread:remote" },
          { model: carrier },
        ),
      );
    } finally {
      routing.dispose();
    }
  },
);

it("marks local prewarms with the selected carrier and stops after the draft returns to Codex", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    const policy = policyOf(routing.forHost("local"));
    policy.select(carrier, "client-new-thread:external");
    fixture.post(creation("prewarmConversation", "gpt-6.1-sol", {}));
    const prewarmed = (((fixture.sent[0] as unknown[])[1] as unknown[])[3] as unknown[])[0] as {
      collaborationMode: { settings: { model: string } };
    };
    expect(decodeHarnessPluginRoute(prewarmed.collaborationMode.settings.model)).toEqual({
      ...decodeHarnessPluginRoute(carrier),
      prewarm: true,
    });

    expect(policy.select(null, "client-new-thread:external")).toBe(true);
    expect(fixture.rpc.clearPrewarmedThreads).toHaveBeenCalledTimes(2);
    fixture.post(creation("prewarmConversation", "gpt-6.1-sol", {}));
    expect(fixture.sent[1]).toEqual(creation("prewarmConversation", "gpt-6.1-sol", {}));
  } finally {
    routing.dispose();
  }
});

it("publishes the local draft workspace named by its prewarm", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    fixture.post(creation("prewarmConversation", "gpt-6.1-sol", {}));
    expect(fixture.target.__codexhostDraftWorkspacesV1).toEqual({ local: "/work" });
  } finally {
    routing.dispose();
  }
});

it("restores the native port when routing is disposed", async () => {
  const fixture = setup();
  const original = (fixture.MessagePort.prototype as { postMessage: unknown }).postMessage;
  const routing = await install(fixture);
  expect((fixture.MessagePort.prototype as { postMessage: unknown }).postMessage).not.toBe(
    original,
  );
  routing.dispose();
  expect((fixture.MessagePort.prototype as { postMessage: unknown }).postMessage).toBe(original);
});

it("stays unavailable when Host connection values are ambiguous", async () => {
  const fixture = setup({ connectionFamilies: 2 });
  vi.useFakeTimers();
  try {
    const pending = installRendererDraftPrewarmPolicyDirect(fixture.renderer);
    const failure = expect(pending).rejects.toThrow("Renderer Host request manager is unavailable");
    await vi.advanceTimersByTimeAsync(61_000);
    await failure;
    expect(fixture.target.__codexhostHostRoutingV1).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the native manager path when Desktop exposes one in the Renderer", async () => {
  const fixture = setup({ nativeManager: true });
  const original = (fixture.MessagePort.prototype as { postMessage: unknown }).postMessage;
  const routing = await install(fixture);
  try {
    expect(routing.forComposer()?.manager).toHaveProperty("requestClient");
    const request = creation("prewarmConversation", carrier, {});
    fixture.post(request);
    expect(fixture.sent.at(-1)).toBe(request);
  } finally {
    routing.dispose();
    expect((fixture.MessagePort.prototype as { postMessage: unknown }).postMessage).toBe(original);
  }
});

it("uses the main-process RPC when a visible legacy registry has no ready manager", async () => {
  const fixture = setup({ unavailableNativeRegistry: true });
  vi.useFakeTimers();
  try {
    const pending = installRendererDraftPrewarmPolicyDirect(fixture.renderer);
    const result = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await result).toEqual({ value: { state: "ready", reason: "owned-request-bridge" } });
    const routing = fixture.target.__codexhostHostRoutingV1 as Routing;
    expect(routing.forComposer()?.manager).toMatchObject({ kind: "main-process-rpc" });
    routing.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("preserves an explicit different external model on a known draft", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    policyOf(routing.forComposer()).select(carrier, "client-new-thread:external");
    const explicit = creation("startConversation", "codexhost/pi-native", {
      clientThreadId: "client-new-thread:external",
    });
    const original = structuredClone(explicit);
    fixture.post(explicit);
    expect(fixture.sent.at(-1)).toEqual(
      creation(
        "startConversation",
        "codexhost/pi-native",
        { clientThreadId: "client-new-thread:external" },
        { model: "codexhost/pi-native" },
      ),
    );
    expect(explicit).toEqual(original);
    const routed = (((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as unknown[])[0];
    expect(
      await consumeCreationPrewarm(routed as Record<string, unknown>, () => "official-thread"),
    ).toBeNull();
  } finally {
    routing.dispose();
  }
});

it("gives a registered external draft its carrier when the creation omits a native Model", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    policyOf(routing.forComposer()).select(carrier, "client-new-thread:external");
    for (const settings of [
      { reasoning_effort: "high" },
      { model: "", reasoning_effort: "high" },
    ]) {
      const message = creation("startConversation", "unused", {
        clientThreadId: "client-new-thread:external",
      });
      const call = (message[1] as unknown[])[3] as [
        { collaborationMode: { settings: Record<string, unknown> } },
      ];
      call[0].collaborationMode.settings = settings;
      fixture.post(message);
      const sent = fixture.sent.at(-1) as unknown[];
      const routed = ((sent[1] as unknown[])[3] as typeof call)[0].collaborationMode.settings;
      expect(routed).toEqual({ ...settings, model: carrier });
    }
    // An unregistered draft stays untouched.
    const other = creation("startConversation", "unused", {
      clientThreadId: "client-new-thread:x",
    });
    (
      (other[1] as unknown[])[3] as [{ collaborationMode: { settings: unknown } }]
    )[0].collaborationMode.settings = { reasoning_effort: "high" };
    fixture.post(other);
    expect(fixture.sent.at(-1)).toBe(other);
  } finally {
    routing.dispose();
  }
});

it.each([true, false])(
  "marks explicit external prewarms with a local selection: %s",
  async (selected) => {
    const fixture = setup();
    const routing = await install(fixture);
    try {
      if (selected) policyOf(routing.forComposer()).select(carrier, "client-new-thread:external");
      fixture.post(creation("prewarmConversation", carrier, {}));
      const prewarmed = (
        ((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as unknown[]
      )[0] as {
        collaborationMode: { settings: { model: string } };
      };
      expect(decodeHarnessPluginRoute(prewarmed.collaborationMode.settings.model)).toEqual({
        ...decodeHarnessPluginRoute(carrier),
        prewarm: true,
      });
      // An explicit different, unmarked carrier keeps its Harness and Model and gains the marker,
      // so Host registers a discardable prewarm rather than publishing a Thread.
      const pi = encodeHarnessPluginRoute(
        harnessPluginRouteSchema.parse({ harnessId: "pi", model: { id: "pi-model-v1.native" } }),
      );
      fixture.post(creation("prewarmConversation", pi, {}));
      const explicit = (
        ((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as unknown[]
      )[0] as {
        collaborationMode: { settings: { model: string } };
      };
      expect(decodeHarnessPluginRoute(explicit.collaborationMode.settings.model)).toEqual({
        ...decodeHarnessPluginRoute(pi),
        prewarm: true,
      });
    } finally {
      routing.dispose();
    }
  },
);

it("excludes Desktop's reserved durable Host and disconnected catalog entries from knownHostIds", async () => {
  const sshHostId = "remote-ssh-discovered:yuwk-201";
  const disconnectedEnvId = "remote-control:env_e_6ac33e9d40788325a48a8c0aa62bc454";
  const f = setup({
    hosts: ["local", "durable", sshHostId, disconnectedEnvId],
  });
  const disconnected = f.connections.get(disconnectedEnvId);
  if (!disconnected) throw new Error("Missing disconnected Remote Control fixture");
  disconnected.status = "disconnected";
  const routing = await install(f);
  try {
    expect(routing.forHost("durable")).toBeNull();
    expect(routing.forHost(disconnectedEnvId)).toBeNull();
    expect(routing.knownHostIds?.()).toEqual(["local", sshHostId]);
  } finally {
    routing.dispose();
  }
});

it("strips roleSlug on external prewarms, keeps Codex Role prewarms native, and preserves native Codex model on startConversation", async () => {
  const fixture = setup();
  const routing = await install(fixture);
  try {
    const policy = policyOf(routing.forHost("local"));
    const externalRoleCarrier = encodeHarnessPluginRoute(
      harnessPluginRouteSchema.parse({
        harnessId: "claude-code",
        model: { id: "claude-model-v1.c29ubmV0" },
        thinkingOptionId: "auto",
        roleSlug: "reviewer",
      }),
    );
    policy.select(externalRoleCarrier, "client-new-thread:role-ext");
    fixture.post(creation("prewarmConversation", "gpt-5.4", {}));
    const prewarmedExternal = (
      ((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as unknown[]
    )[0] as { collaborationMode: { settings: { model: string } } };
    expect(decodeHarnessPluginRoute(prewarmedExternal.collaborationMode.settings.model)).toEqual({
      harnessId: "claude-code",
      model: { id: "claude-model-v1.c29ubmV0" },
      thinkingOptionId: "auto",
      prewarm: true,
    });

    const codexRoleCarrier = encodeHarnessPluginRoute(
      harnessPluginRouteSchema.parse({
        harnessId: "codex",
        roleSlug: "reviewer",
      }),
    );
    policy.select(codexRoleCarrier, "client-new-thread:role-codex");
    const nativePrewarm = creation("prewarmConversation", "gpt-5.4", {});
    fixture.post(nativePrewarm);
    expect(fixture.sent.at(-1)).toBe(nativePrewarm);

    fixture.post(
      creation("startConversation", "gpt-5.4", { clientThreadId: "client-new-thread:role-codex" }),
    );
    const startedCodex = (
      ((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as unknown[]
    )[0] as {
      config?: { model?: string };
      collaborationMode: { settings: { model: string } };
    };
    const expectedCarrier = encodeHarnessPluginRoute(
      harnessPluginRouteSchema.parse({
        harnessId: "codex",
        model: { id: "gpt-5.4" },
        roleSlug: "reviewer",
      }),
    );
    expect(startedCodex.collaborationMode.settings.model).toBe(expectedCarrier);
    expect(startedCodex.config?.model).toBe(expectedCarrier);
    expect(decodeHarnessPluginRoute(startedCodex.collaborationMode.settings.model)).toEqual({
      harnessId: "codex",
      model: { id: "gpt-5.4" },
      roleSlug: "reviewer",
    });

    // When nativeModel is empty, keep the carrier without injecting an empty model ref.
    const emptyModelStart = creation("startConversation", "", {
      clientThreadId: "client-new-thread:role-codex",
    });
    fixture.post(emptyModelStart);
    const startedWithoutModel = (
      ((fixture.sent.at(-1) as unknown[])[1] as unknown[])[3] as unknown[]
    )[0] as { collaborationMode: { settings: { model: string } } };
    expect(startedWithoutModel.collaborationMode.settings.model).toBe(codexRoleCarrier);
  } finally {
    routing.dispose();
  }
});

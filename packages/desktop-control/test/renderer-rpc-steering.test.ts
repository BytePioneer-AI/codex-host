import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { installRendererRpcSteeringDirect } from "../src/renderer-rpc-steering.js";

function fixture(
  options: {
    foreign?: boolean;
    ambiguous?: boolean;
    splitBlockScope?: boolean;
    aliasedBindings?: boolean;
    duplicateScope?: boolean;
    moduleOnly?: boolean;
  } = {},
) {
  const objects = new Map<string, object>();
  const scopeDescriptions = new WeakMap<object, string>();
  const scopes = new WeakMap<object, object>();
  let sequence = 0;
  const remote = (value: unknown): Record<string, unknown> => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null)
      return { type: typeof value, value };
    // Match real V8 CDP behavior: each wrap allocates a fresh remote objectId even for the same object.
    const objectId = String(++sequence);
    objects.set(objectId, value);
    return {
      objectId,
      type: typeof value,
      description:
        scopeDescriptions.get(value) ?? (typeof value === "function" ? String(value) : "Object"),
    };
  };
  const store = { familyBindings: new Map() };
  const scope = { node: store, chain: [], scope: {}, get() {}, set() {}, watch() {} };
  const root = {
    __reactContainer$test: { memoizedState: { memoizedState: { current: scope }, next: null } },
  };
  const document = { getElementById: () => root };
  const makeController = (foreign = false) => {
    const controller = {
      forHost() {},
      async collectAppStateSnapshot() {
        return "collectSnapshot";
      },
      getReviewPaneSnapshotMetrics() {},
      dispose() {},
    };
    const boundScope = foreign ? { ...scope, node: { familyBindings: new Map() } } : scope;
    if (options.moduleOnly) {
      const moduleBindings = { controller, scope: boundScope };
      scopeDescriptions.set(moduleBindings, "Module");
      scopes.set(controller.collectAppStateSnapshot, [moduleBindings]);
      return controller;
    }
    if (options.splitBlockScope) {
      // Desktop 26.1212+ Rspack splits destructured parameters (Closure) and body `let` bindings (Block).
      const blockBindings = options.aliasedBindings
        ? { $: controller, scopeAlias: boundScope }
        : { $: controller };
      const closureBindings = options.aliasedBindings
        ? { e: boundScope, controllerAlias: controller }
        : { e: boundScope };
      const outerClosureBindings = options.duplicateScope
        ? { extraScope: { ...scope, node: { familyBindings: new Map() } } }
        : { moduleHelper: {} };
      const moduleBindings = { controller, scope: boundScope };
      scopeDescriptions.set(blockBindings, "Block (K.serviceUsesPort)");
      scopeDescriptions.set(closureBindings, "Closure (K.serviceUsesPort)");
      scopeDescriptions.set(outerClosureBindings, "Closure (MB3j)");
      scopeDescriptions.set(moduleBindings, "Module");
      scopes.set(controller.collectAppStateSnapshot, [
        blockBindings,
        closureBindings,
        outerClosureBindings,
        moduleBindings,
      ]);
      return controller;
    }
    const bindings = { controller, scope: boundScope };
    scopeDescriptions.set(bindings, "Closure (native fixture)");
    scopes.set(controller.collectAppStateSnapshot, [bindings]);
    return controller;
  };
  const controller = makeController(options.foreign);
  const snapshots = [controller.collectAppStateSnapshot];
  if (options.ambiguous) snapshots.push(makeController().collectAppStateSnapshot);
  const install = vi.fn(() => true);
  let manager = { kind: "main-process-rpc" };
  const routing = { forHost: () => ({ manager }) };
  const window: Record<string, unknown> = {
    __codexhostHostRoutingV1: routing,
    __codexhostInstallRpcSteeringV1: install,
  };
  const globals = { window, document };
  const evaluationLosses: ("request" | "response")[] = [];
  const command = vi.fn(
    async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      if (method === "Runtime.evaluate") return { result: remote({}) };
      if (method === "Runtime.queryObjects") return { objects: remote(snapshots) };
      if (method === "Runtime.getProperties") {
        const object = objects.get(String(params.objectId));
        if (!object) throw new Error("Unknown remote object");
        return {
          result: Object.entries(Object.getOwnPropertyDescriptors(object)).flatMap(
            ([name, descriptor]) =>
              "value" in descriptor ? [{ name, value: remote(descriptor.value) }] : [],
          ),
          ...(scopes.has(object)
            ? { internalProperties: [{ name: "[[Scopes]]", value: remote(scopes.get(object)) }] }
            : {}),
        };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = vm.runInNewContext(`(${String(params.functionDeclaration)})`, globals) as (
          ...args: unknown[]
        ) => unknown;
        const args = ((params.arguments ?? []) as { objectId?: string }[]).map((arg) =>
          objects.get(String(arg.objectId)),
        );
        const result = Reflect.apply(fn, objects.get(String(params.objectId)), args);
        return { result: params.returnByValue ? { value: result } : remote(result) };
      }
      if (method === "Runtime.releaseObjectGroup") return {};
      throw new Error(`Unexpected command ${method}`);
    },
  );
  return {
    controller,
    install,
    command,
    window,
    loseEvaluations(...losses: ("request" | "response")[]) {
      evaluationLosses.push(...losses);
    },
    replaceManager() {
      manager = { kind: "main-process-rpc" };
    },
    navigate() {
      globals.window = {
        __codexhostHostRoutingV1: routing,
        __codexhostInstallRpcSteeringV1: install,
      };
    },
    client: {
      command,
      async evaluate<T>(expression: string): Promise<T> {
        const loss = evaluationLosses.shift();
        if (loss === "request") throw new Error("CDP request lost");
        const result = vm.runInNewContext(expression, globals) as T;
        if (loss === "response") throw new Error("CDP response lost");
        return result;
      },
    },
  };
}

describe("native RPC steering owner discovery", () => {
  it.each([
    { label: "single Closure scope", options: {} },
    { label: "split Block and Closure scopes", options: { splitBlockScope: true } },
    {
      label: "aliased controller and scope bindings across Block and Closure",
      options: { splitBlockScope: true, aliasedBindings: true },
    },
  ])(
    "installs only on the Controller paired with this committed app scope ($label) and releases handles",
    async ({ options }) => {
      const f = fixture(options);
      await expect(installRendererRpcSteeringDirect(f.client)).resolves.toBe(true);
      expect(f.install).toHaveBeenCalledExactlyOnceWith(f.controller);
      expect(f.command).toHaveBeenLastCalledWith("Runtime.releaseObjectGroup", {
        objectGroup: expect.any(String),
      });
    },
  );
  it.each([
    { foreign: true },
    { ambiguous: true },
    { splitBlockScope: true, foreign: true },
    { splitBlockScope: true, duplicateScope: true },
    { moduleOnly: true },
  ])("fails closed for an unverified owner: %j", async (options) => {
    const f = fixture(options);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(installRendererRpcSteeringDirect(f.client)).resolves.toBe(false);
    expect(logged).toHaveBeenCalledOnce();
    expect(f.install).not.toHaveBeenCalled();
    expect(f.command).toHaveBeenLastCalledWith("Runtime.releaseObjectGroup", {
      objectGroup: expect.any(String),
    });
    logged.mockRestore();
  });
  it.each([
    { losses: [], delays: [5_000, 10_000] },
    { losses: ["request"], delays: [5_000, 10_000] },
    { losses: ["response"], delays: [5_000, 10_000] },
    { losses: ["request", "request"], delays: [60_000, 60_000] },
  ] as const)(
    "backs off failed heap discovery with lost backoff writes $losses",
    async ({ losses, delays }) => {
      const f = fixture({ ambiguous: true });
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let now = 1_000;
      const client = {
        ...f.client,
        async command(method: string, params?: Record<string, unknown>) {
          if (method === "Runtime.queryObjects") f.loseEvaluations(...losses);
          return f.command(method, params);
        },
      };
      const discover = () => installRendererRpcSteeringDirect(client, () => now);
      const discoveries = () =>
        f.command.mock.calls.filter(([method]) => method === "Runtime.queryObjects").length;
      try {
        for (const [index, delay] of delays.entries()) {
          await discover();
          expect(discoveries()).toBe(index + 1);
          now += delay - 1;
          await discover();
          expect(discoveries()).toBe(index + 1);
          now += 1;
        }
        await discover();
        expect(discoveries()).toBe(3);
        now += 300_000;
        await discover();
        expect(discoveries()).toBe(3);
      } finally {
        logged.mockRestore();
      }
    },
  );
  it.each([null, 0, 60_000])(
    "stops heap discovery after three actual failures until the page changes (reservation loss recovery delay: %s)",
    async (recoveryDelay) => {
      const f = fixture({ ambiguous: true });
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let now = 1_000;
      const discover = () => installRendererRpcSteeringDirect(f.client, () => now);
      const discoveries = () =>
        f.command.mock.calls.filter(([method]) => method === "Runtime.queryObjects").length;
      try {
        await discover();
        now += 5_000;
        await discover();
        now += 10_000;
        if (recoveryDelay !== null) {
          f.loseEvaluations("response", "request", "response");
          for (let i = 0; i < 3; i++) {
            await discover();
            expect(discoveries()).toBe(2);
          }
          // A reconnect can recover the reservation before or after lease expiry.
          now += recoveryDelay;
          await installRendererRpcSteeringDirect({ ...f.client }, () => now);
        } else {
          await discover();
        }
        expect(discoveries()).toBe(3);
        now += 300_000;
        await discover();
        expect(discoveries()).toBe(3);

        f.replaceManager();
        await discover();
        expect(discoveries()).toBe(3);

        f.navigate();
        await discover();
        expect(discoveries()).toBe(4);
        now += 5_000;
        await discover();
        expect(discoveries()).toBe(5);
      } finally {
        logged.mockRestore();
      }
    },
  );
  it.each([61_000, 300_000])(
    "recovers only its own unclaimed reservation across pages and a reconnect after %sms",
    async (delay) => {
      const a = fixture({ ambiguous: true });
      // Each fixture owns its own CDP Realm and heap, while the Controller is shared.
      const b = fixture({ ambiguous: true });
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let now = 1_000;
      const discoveries = (f: typeof a) =>
        f.command.mock.calls.filter(([method]) => method === "Runtime.queryObjects").length;
      try {
        await installRendererRpcSteeringDirect(a.client, () => now);
        now += 5_000;
        await installRendererRpcSteeringDirect(a.client, () => now);
        now += 10_000;
        a.loseEvaluations("response");
        await installRendererRpcSteeringDirect(a.client, () => now);
        expect(discoveries(a)).toBe(2);
        await installRendererRpcSteeringDirect(b.client, () => now);
        expect(discoveries(b)).toBe(1);

        now += delay;
        const reconnected = { ...a.client };
        await installRendererRpcSteeringDirect(reconnected, () => now);
        expect(discoveries(a)).toBe(3);
        now += 300_000;
        await installRendererRpcSteeringDirect(reconnected, () => now);
        expect(discoveries(a)).toBe(3);
        await installRendererRpcSteeringDirect(b.client, () => now);
        expect(discoveries(b)).toBe(2);
      } finally {
        logged.mockRestore();
      }
    },
  );
  it("bounds the lost reservation tokens sent to each page and stops sending expired tokens", async () => {
    const f = fixture();
    const expressions: string[] = [];
    let now = Date.now();
    const client = {
      ...f.client,
      async evaluate<T>(expression: string): Promise<T> {
        expressions.push(expression);
        // Lose the reservation request before it can create any page state.
        if (expression.includes("window.__codexhostRpcSteeringDiscoveryV1 ="))
          throw new Error("CDP request lost");
        return f.client.evaluate<T>(expression);
      },
    };
    const tokens = (expression: string) =>
      expression.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu) ?? [];
    for (let i = 0; i < 40; i++) await installRendererRpcSteeringDirect(client, () => now);
    expect(
      Math.max(...expressions.map((expression) => tokens(expression).length)),
    ).toBeLessThanOrEqual(33);
    expect(expressions).toHaveLength(40);
    expect(f.command).not.toHaveBeenCalled();
    const firstToken = tokens(expressions[0] as string).at(-1);
    const lastToken = tokens(expressions.at(-1) as string).at(-1);

    // A healthy unrelated page needs only one evaluation, even with lost tokens.
    f.window.__codexhostRpcSteeringV1 = {
      controller: f.controller,
      forHost: f.controller.forHost,
    };
    const probe = {
      ...f.client,
      async evaluate<T>(expression: string): Promise<T> {
        expressions.push(expression);
        return f.client.evaluate<T>(expression);
      },
    };
    now += 300_000;
    await installRendererRpcSteeringDirect(probe, () => now);
    expect(expressions).toHaveLength(41);
    expect(tokens(expressions.at(-1) as string)).toContain(lastToken);
    expect(tokens(expressions.at(-1) as string)).not.toContain(firstToken);
    now += 300_001;
    await installRendererRpcSteeringDirect(probe, () => now);
    expect(expressions).toHaveLength(42);
    expect(tokens(expressions.at(-1) as string)).toHaveLength(1);
  });
  it("restores the budget after installation even if a later evaluation fails", async () => {
    const f = fixture();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let evaluationUnavailable = false;
    const client = {
      command: f.command,
      async evaluate<T>(expression: string): Promise<T> {
        if (evaluationUnavailable) throw new Error("CDP unavailable");
        return f.client.evaluate<T>(expression);
      },
    };
    f.install
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockImplementationOnce(() => {
        f.window.__codexhostRpcSteeringV1 = {
          controller: f.controller,
          forHost: f.controller.forHost,
          release: () => delete f.window.__codexhostRpcSteeringV1,
        };
        evaluationUnavailable = true;
        return true;
      });
    let now = 1_000;
    try {
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(false);
      now += 5_000;
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(false);
      now += 10_000;
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(true);
      evaluationUnavailable = false;
      f.controller.forHost = () => undefined;
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(true);
    } finally {
      logged.mockRestore();
    }
  });
  it("does not install a discovery from a previous page into a new realm", async () => {
    const f = fixture();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = {
      evaluate: f.client.evaluate,
      async command(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        if (
          method === "Runtime.callFunctionOn" &&
          String(params.functionDeclaration).includes("__codexhostInstallRpcSteeringV1")
        )
          f.navigate();
        return f.command(method, params);
      },
    };
    try {
      await expect(installRendererRpcSteeringDirect(client)).resolves.toBe(false);
      expect(f.install).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
  it("keeps a newer attempt's backoff when an expired discovery finishes", async () => {
    const f = fixture();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let startQuery!: () => void;
    let finishQuery!: () => void;
    const started = new Promise<void>((resolve) => (startQuery = resolve));
    const blocked = new Promise<void>((resolve) => (finishQuery = resolve));
    let firstQuery = true;
    const client = {
      evaluate: f.client.evaluate,
      async command(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        if (method === "Runtime.queryObjects" && firstQuery) {
          firstQuery = false;
          startQuery();
          await blocked;
        }
        return f.command(method, params);
      },
    };
    let now = 1_000;
    try {
      const first = installRendererRpcSteeringDirect(client, () => now);
      await started;
      now += 60_000;
      f.install.mockReturnValueOnce(false);
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(false);
      f.loseEvaluations("request");
      finishQuery();
      await expect(first).resolves.toBe(false);
      now += 5_000;
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(false);
      now += 5_000;
      await expect(installRendererRpcSteeringDirect(client, () => now)).resolves.toBe(true);
    } finally {
      finishQuery();
      logged.mockRestore();
    }
  });
  it("keeps a wrapper that still owns forHost and reinstalls one a later install displaced", async () => {
    const f = fixture();
    const release = vi.fn(() => delete f.window.__codexhostRpcSteeringV1);
    f.window.__codexhostRpcSteeringV1 = {
      controller: f.controller,
      forHost: f.controller.forHost,
      release,
    };
    await expect(installRendererRpcSteeringDirect(f.client)).resolves.toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(f.install).not.toHaveBeenCalled();

    f.controller.forHost = () => undefined;
    await expect(installRendererRpcSteeringDirect(f.client)).resolves.toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(f.window.__codexhostRpcSteeringV1).toBeUndefined();
    expect(f.install).toHaveBeenCalledExactlyOnceWith(f.controller);
  });
  it("treats a page that cannot be evaluated as not installed", async () => {
    const f = fixture();
    const client = { command: f.command, evaluate: () => Promise.reject(new Error("closed")) };
    await expect(installRendererRpcSteeringDirect(client)).resolves.toBe(false);
  });
});

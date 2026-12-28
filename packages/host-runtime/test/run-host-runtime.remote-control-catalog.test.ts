import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { expect, it, vi } from "vitest";

import type { AppServerHostOptions } from "../src/app-server-host.js";
import type * as RemoteAppServer from "../src/remote-app-server.js";
import type {
  DelegationControlApi,
  DelegationControlRegistration,
  DelegationThreadListResult,
} from "../src/delegation-types.js";

const state = vi.hoisted(() => ({
  api: undefined as DelegationControlApi | undefined,
  hosts: [] as AppServerHostOptions[],
  lists: [] as ReturnType<typeof vi.fn>[],
  prepareInput: undefined as { remoteControl?: boolean; directDesktop?: boolean } | undefined,
  result: undefined as DelegationThreadListResult | undefined,
  store: { initialize: vi.fn(async () => {}), close: vi.fn(async () => {}) },
  scope: {},
}));

vi.mock("../src/app-server-host.js", () => ({
  AppServerHost: class {
    constructor(options: AppServerHostOptions) {
      state.hosts.push(options);
      const list = vi.fn(async () => ({
        threads: [{ threadId: "native", harnessId: "codex", deepLink: "", status: "completed" }],
        nextCursor: "native-cursor",
      }));
      state.lists.push(list);
      options.onDelegationApi?.({ list } as unknown as DelegationControlRegistration);
    }
    async run() {
      const api = state.api;
      if (!api) throw new Error("Missing delegation Registry");
      state.result = await api.list({ limit: 2, sort: "created-desc" });
      return 0;
    }
  },
  officialEnvironment: (environment: NodeJS.ProcessEnv) => environment,
}));
vi.mock("../src/native-account-host.js", () => ({
  prepareLocalCodex: async (input: { remoteControl?: boolean; directDesktop?: boolean }) => {
    state.prepareInput = input;
    return {
      officialRuntimeScope: state.scope,
      accountControl: {},
      close: async () => {},
    };
  },
}));
vi.mock("../src/delegation-control-server.js", () => ({
  startDelegationControlServer: async ({ api }: { api: DelegationControlApi }) => {
    state.api = api;
    return { endpoint: "http://127.0.0.1:1", close: async () => {} };
  },
}));
vi.mock("../src/delegation-skill.js", () => ({ installDelegationSkills: async () => [] }));
vi.mock("../src/installed-harness-plugins.js", () => ({
  installedHarnessPluginOptions: () => ({}),
}));
vi.mock("../src/external-thread-repository.js", () => ({
  createProductionExternalThreadStore: () => state.store,
}));
vi.mock("../src/model-prices.js", () => ({
  ModelPriceCatalog: class {
    async start() {}
  },
  defaultModelPriceDirectory: () => "/synthetic/prices",
}));
vi.mock("../src/usage-statistics.js", () => ({
  UsageStatistics: class {
    scheduleWarmup = vi.fn();
    close = vi.fn();
  },
}));
vi.mock("../src/remote-control-app-server.js", () => ({
  createRemoteControlAppServerPlan: vi.fn(
    ({ environment }: { environment: NodeJS.ProcessEnv }) => ({
      environment,
      officialArguments: [],
      pipePath: "\\\\.\\pipe\\synthetic-catalog-test",
    }),
  ),
  publishRemoteControlAppServerDescriptor: async () => {},
}));
vi.mock("../src/remote-app-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RemoteAppServer>()),
  createRemoteAppServerWebSocketListener: (options: {
    createSession(streams: {
      input: PassThrough;
      output: PassThrough;
      diagnosticOutput: PassThrough;
    }): unknown;
  }) => ({
    async listen() {
      options.createSession({
        input: new PassThrough(),
        output: new PassThrough(),
        diagnosticOutput: new PassThrough(),
      });
    },
    async close() {},
  }),
}));

it.each([true, false])(
  "preserves Desktop ownership and routes the catalog (bridge=%s)",
  async (bridge) => {
    state.hosts.length = 0;
    state.lists.length = 0;
    state.prepareInput = undefined;
    if (!bridge) {
      const { createRemoteControlAppServerPlan } =
        await import("../src/remote-control-app-server.js");
      vi.mocked(createRemoteControlAppServerPlan).mockReturnValueOnce(null);
    }
    // Exercise the production composition without installing skills or starting a native process.
    const { runHostRuntime } = await import("../src/run-host-runtime.js");
    expect(
      await runHostRuntime({
        arguments: [],
        environment: {
          CODEXHOST_STOCK_CODEX_PATH: "/synthetic/codex",
          // Keep the user's watches, clients and listener port out of the test.
          CODEXHOST_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "codexhost-runtime-")),
          CODEXHOST_EXTERNAL_CLIENT_PORT: "off",
        },
      }),
    ).toBe(0);
    expect(state.prepareInput).toMatchObject({ remoteControl: bridge, directDesktop: !bridge });
    if (!bridge) {
      expect(state.hosts).toHaveLength(1);
      return;
    }
    expect(state.hosts).toHaveLength(2);
    for (const host of state.hosts) {
      expect(host.mappingStore).toBe(state.store);
      expect(host.officialRuntimeScope).toBe(state.scope);
    }
    const [primary, connection] = state.hosts.map((host) => host.remoteControlGroupRooms);
    expect(primary?.primary).toBe(true);
    expect(connection?.primary).toBe(false);
    expect(connection?.locks).toBe(primary?.locks);
    expect(state.lists[0]).toHaveBeenCalledExactlyOnceWith({ limit: 2, sort: "created-desc" });
    expect(state.lists[1]).not.toHaveBeenCalled();
    expect(state.result?.threads.map((entry) => entry.threadId)).toEqual(["native"]);
    expect(state.result?.nextCursor).toBe("native-cursor");
  },
);

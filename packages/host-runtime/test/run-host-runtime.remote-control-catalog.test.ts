import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { beforeEach, expect, it, vi } from "vitest";
import { THREAD_HANDOFF_RETURN_METHOD } from "@codexhost/shared-contracts";

import type { AppServerHostOptions } from "../src/app-server-host.js";
import type * as RemoteAppServer from "../src/remote-app-server.js";
import type {
  DelegationControlApi,
  DelegationControlRegistration,
  DelegationWatchApi,
  DelegationThreadListResult,
} from "../src/delegation-types.js";

const state = vi.hoisted(() => ({
  api: undefined as DelegationControlApi | undefined,
  watches: undefined as DelegationWatchApi | undefined,
  notices: [] as string[],
  hosts: [] as AppServerHostOptions[],
  lists: [] as ReturnType<typeof vi.fn>[],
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
    close() {}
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
  prepareLocalCodex: async () => ({
    officialRuntimeScope: state.scope,
    accountControl: {},
    close: async () => {},
  }),
}));
vi.mock("../src/delegation-control-server.js", () => ({
  startDelegationControlServer: async ({
    api,
    watchApi,
  }: {
    api: DelegationControlApi;
    watchApi: DelegationWatchApi;
  }) => {
    state.api = api;
    state.watches = watchApi;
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
vi.mock("../src/usage-statistics.js", () => ({ UsageStatistics: vi.fn() }));
vi.mock("../src/remote-control-app-server.js", () => ({
  createRemoteControlAppServerPlan: ({ environment }: { environment: NodeJS.ProcessEnv }) => ({
    environment,
    officialArguments: [],
    pipePath: "\\\\.\\pipe\\synthetic-catalog-test",
  }),
  publishRemoteControlAppServerDescriptor: async () => {},
}));
vi.mock("../src/remote-listener-supervisor.js", () => ({
  watchRemoteListenerSupervisor: ({ onLost }: { onLost(reason: string): void }) => {
    onLost("synthetic supervisor exit");
    return { close() {} };
  },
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
      const connection = state.hosts.at(-1)!;
      await connection.handoffNotifications?.("former-owner", "recipient");
      const inbox = await state.watches!.watches();
      state.notices = inbox.watches.flatMap((watch) =>
        watch.threadId === "former-owner" && watch.message ? [watch.message] : [],
      );
    },
    async close() {},
  }),
}));

beforeEach(() => {
  state.hosts.length = 0;
  state.lists.length = 0;
});

it("shares the Remote Control catalog and handback mailbox with attached sessions", async () => {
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
  expect(state.hosts).toHaveLength(2);
  expect(state.hosts[0]?.handoffObservers).toBeInstanceOf(Set);
  expect(state.hosts[1]?.handoffObservers).toBe(state.hosts[0]?.handoffObservers);
  expect(state.notices).toEqual([expect.stringContaining("thread://recipient")]);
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
});

it.skipIf(process.platform === "win32")(
  "provides the public watch registry to the SSH catalog and retains owner routing",
  async () => {
    const { runHostRuntime } = await import("../src/run-host-runtime.js");
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-ssh-catalog-"));
    try {
      await expect(
        runHostRuntime({
          arguments: ["app-server", "--listen", "unix://"],
          environment: {
            CODEXHOST_STOCK_CODEX_PATH: "/synthetic/codex",
            CODEX_HOME: path.join(directory, "codex"),
            CODEXHOST_DATA_DIR: directory,
            CODEXHOST_EXTERNAL_CLIENT_PORT: "off",
          },
        }),
      ).resolves.toBe(0);
      const [catalog] = state.hosts;
      expect(catalog?.externalOnly).toBe(true);
      expect(catalog?.sharedThreads?.handlesControl(THREAD_HANDOFF_RETURN_METHOD)).toBe(true);
      expect(catalog?.watchRebindRegistry).toBeDefined();
      expect(Object.is(catalog?.watchRebindRegistry, state.watches)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

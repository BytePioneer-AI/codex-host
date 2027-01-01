import type { HarnessAdapter } from "@codexhost/harness-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";

const loadHarnessPluginsMock = vi.fn();
const startHarnessBrokerServerMock = vi.fn();
const installedHarnessPluginOptionsMock = vi.fn(() => ({
  pluginRoots: ["/synthetic/plugins"],
  sharedPluginRoots: ["/synthetic/shared"],
  pluginContext: {},
}));

vi.mock("../src/harness-plugin-loader.js", () => ({
  loadHarnessPlugins: loadHarnessPluginsMock,
}));

vi.mock("../src/installed-harness-plugins.js", () => ({
  installedHarnessPluginOptions: installedHarnessPluginOptionsMock,
}));

vi.mock("@codexhost/harness-broker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codexhost/harness-broker")>();
  return {
    ...actual,
    startHarnessBrokerServer: startHarnessBrokerServerMock,
  };
});

describe("runClaudeAquaHarnessBroker exact harnessId selection", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  afterEach(() => {
    vi.restoreAllMocks();
    loadHarnessPluginsMock.mockReset();
    startHarnessBrokerServerMock.mockReset();
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
  });

  function stubDarwin(): void {
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    });
  }

  it("selects the exact adapter matching harnessId when multiple adapters are loaded and closes siblings", async () => {
    stubDarwin();
    const firstAdapter = {
      harnessId: "acp-alpha",
      close: vi.fn(async () => undefined),
    } as unknown as HarnessAdapter;
    const targetAdapter = {
      harnessId: "acp-beta",
      close: vi.fn(async () => undefined),
    } as unknown as HarnessAdapter;
    const pluginsClose = vi.fn(async () => undefined);
    const serverClose = vi.fn(async () => undefined);

    loadHarnessPluginsMock.mockResolvedValue({
      adapters: new Map<string, HarnessAdapter>([
        ["acp-alpha", firstAdapter],
        ["acp-beta", targetAdapter],
      ]),
      close: pluginsClose,
    });
    startHarnessBrokerServerMock.mockImplementation(
      async (input: { adapter: HarnessAdapter; idle?: { onRetire(): void } }) => {
        // Trigger retirement after runClaudeAquaHarnessBroker attaches its SIGTERM listener.
        setImmediate(() => {
          process.emit("SIGTERM");
        });
        return { descriptor: {}, close: serverClose };
      },
    );

    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { runClaudeAquaHarnessBroker } = await import("../src/aqua-harness-broker.js");
    const exitCode = await runClaudeAquaHarnessBroker(
      { ...process.env, HOME: "/tmp/codexhost-aqua-test" },
      "acp-beta",
    );

    expect(exitCode).toBe(0);
    expect(loadHarnessPluginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        onlyIds: new Set(["acp-beta"]),
      }),
    );
    expect(startHarnessBrokerServerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: targetAdapter,
      }),
    );
    expect(firstAdapter.close).toHaveBeenCalledTimes(1);
    expect(serverClose).toHaveBeenCalledTimes(1);
  });

  it("closes loaded plugins and throws when plugins.adapters does not contain the exact requested harnessId", async () => {
    stubDarwin();
    const otherAdapter = {
      harnessId: "acp-alpha",
      close: vi.fn(async () => undefined),
    } as unknown as HarnessAdapter;
    const pluginsClose = vi.fn(async () => undefined);

    loadHarnessPluginsMock.mockResolvedValue({
      adapters: new Map<string, HarnessAdapter>([["acp-alpha", otherAdapter]]),
      close: pluginsClose,
    });

    const { runClaudeAquaHarnessBroker } = await import("../src/aqua-harness-broker.js");
    await expect(
      runClaudeAquaHarnessBroker({ ...process.env, HOME: "/tmp/codexhost-aqua-test" }, "acp-beta"),
    ).rejects.toThrow("The installed Harness plugin required by the Aqua broker is unavailable");
    expect(pluginsClose).toHaveBeenCalledTimes(1);
    expect(startHarnessBrokerServerMock).not.toHaveBeenCalled();
  });
});

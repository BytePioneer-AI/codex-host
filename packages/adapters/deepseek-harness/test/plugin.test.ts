import { beforeEach, describe, expect, it, vi } from "vitest";

import { createHarnessInstaller } from "@codexhost/harness-discovery";
import type * as HarnessDiscovery from "@codexhost/harness-discovery";
import { DeepSeekHarnessAdapter } from "../src/deepseek-harness-adapter.js";
import { createDeepSeekInstallation } from "../src/installation.js";
import { createHarnessAdapter } from "../src/plugin.js";

vi.mock("../src/deepseek-harness-adapter.js", () => ({
  DeepSeekHarnessAdapter: vi.fn(function () {}),
}));

vi.mock("../src/installation.js", () => ({
  createDeepSeekInstallation: vi.fn(() => vi.fn()),
}));

vi.mock("@codexhost/harness-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof HarnessDiscovery>()),
  createHarnessInstaller: vi.fn(() => vi.fn(async () => undefined)),
}));

beforeEach(() => vi.clearAllMocks());

describe("DeepSeek plugin construction policy", () => {
  it("installs the npm latest tag instead of pinning an older release", () => {
    const environment = { PATH: "/synthetic/bin" };
    createHarnessAdapter({ environment, platform: "darwin", managedRemoteHost: false });
    expect(createHarnessInstaller).toHaveBeenCalledExactlyOnceWith(environment, {
      npm: "@deepseek-ai/dsh@latest",
    });
  });

  it("preserves the explicit command, endpoint, environment and local Web UI handoff", async () => {
    const environment = {
      CODEXHOST_DEEPSEEK_HARNESS_COMMAND: "/synthetic/dsh",
      CODEXHOST_DEEPSEEK_HARNESS_ENDPOINT: "http://127.0.0.1:12345",
      CODEXHOST_RUNTIME_TOKEN: "synthetic-token",
    };
    const openLocalUrl = vi.fn(async () => undefined);
    createHarnessAdapter({
      environment,
      platform: "darwin",
      managedRemoteHost: false,
      openLocalUrl,
    });
    expect(DeepSeekHarnessAdapter).toHaveBeenCalledWith({
      command: environment.CODEXHOST_DEEPSEEK_HARNESS_COMMAND,
      endpoint: environment.CODEXHOST_DEEPSEEK_HARNESS_ENDPOINT,
      environment,
      openWebUi: expect.any(Function),
    });
    const options = vi.mocked(DeepSeekHarnessAdapter).mock.calls[0]?.[0];
    expect(options?.environment).not.toBe(environment);
    if (!options?.openWebUi) throw new Error("Expected local Web UI handoff");
    await options.openWebUi(new URL("http://127.0.0.1:12345/"));
    expect(openLocalUrl).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:12345/");
  });

  it("never exposes a local URL opener to a managed remote Adapter", () => {
    createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: true,
      openLocalUrl: vi.fn(),
    });
    expect(DeepSeekHarnessAdapter).toHaveBeenCalledExactlyOnceWith({ environment: {} });
  });

  it("prefers context.launchCommand over the environment variable for both Adapter and installation", () => {
    const environment = {
      CODEXHOST_DEEPSEEK_HARNESS_COMMAND: "/env/dsh",
    };
    createHarnessAdapter({
      environment,
      launchCommand: "  /Custom/DeepSeek Harness.app  ",
      platform: "darwin",
      managedRemoteHost: false,
    });
    expect(DeepSeekHarnessAdapter).toHaveBeenCalledWith({
      command: "/Custom/DeepSeek Harness.app",
      environment,
    });
    expect(createDeepSeekInstallation).toHaveBeenCalledExactlyOnceWith(
      environment,
      "/Custom/DeepSeek Harness.app",
    );

    vi.clearAllMocks();
    createHarnessAdapter({
      environment,
      launchCommand: "   ",
      platform: "darwin",
      managedRemoteHost: false,
    });
    expect(DeepSeekHarnessAdapter).toHaveBeenCalledWith({
      command: "/env/dsh",
      environment,
    });
    expect(createDeepSeekInstallation).toHaveBeenCalledExactlyOnceWith(environment, "/env/dsh");
  });
});

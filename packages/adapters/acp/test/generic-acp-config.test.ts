import {
  genericAcpCapabilities,
  genericAcpCatalog,
  genericAcpPermissionModes,
  genericAcpState,
  resolveGenericAcpInvocation,
  sanitizeGenericAcpEnvironment,
} from "@codexhost/adapter-acp";
import { describe, expect, test } from "vitest";

describe("sanitizeGenericAcpEnvironment", () => {
  test("strips CODEXHOST_* internal control variables and applies explicit overrides", () => {
    const sanitized = sanitizeGenericAcpEnvironment(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/tester",
        CODEXHOST_RUNTIME_TOKEN: "secret-token",
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:9999",
        CODEXHOST_THREAD_ID: "thread-123",
        codexhost_custom_flag: "leak",
        KEEP_ME: "original",
      },
      {
        KEEP_ME: "overridden",
        AGENT_API_KEY: "agent-secret",
      },
    );

    expect(sanitized).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      KEEP_ME: "overridden",
      AGENT_API_KEY: "agent-secret",
    });
    expect(Object.keys(sanitized).some((key) => /^CODEXHOST_/iu.test(key))).toBe(false);
  });
});

describe("resolveGenericAcpInvocation", () => {
  test("throws notInstalled when command cannot be resolved", () => {
    expect(() =>
      resolveGenericAcpInvocation(
        { id: "acp.missing", command: "definitely-nonexistent-acp-binary-xyz" },
        { environment: { PATH: "" } },
      ),
    ).toThrowError(expect.objectContaining({ code: "notInstalled" }));
  });

  test("resolves absolute paths and separates argv without shell interpolation", () => {
    const invocation = resolveGenericAcpInvocation(
      {
        id: "acp.echo",
        command: process.execPath,
        args: ["--flag", "value with spaces; rm -rf /"],
      },
      { environment: process.env },
    );

    expect(invocation.command).toBe(process.execPath);
    expect(invocation.arguments).toEqual(["--flag", "value with spaces; rm -rf /"]);
    expect(invocation.windowsVerbatimArguments).toBe(false);
  });

  test("wraps Windows .cmd shims through commandInvocation", () => {
    const invocation = resolveGenericAcpInvocation(
      { id: "acp.win", command: "C:\\tools\\agent.cmd", args: ["--mode", "a%PATH%b"] },
      {
        environment: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        dependencies: { isExecutable: (candidate) => candidate === "C:\\tools\\agent.cmd" },
      },
    );

    expect(invocation.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(invocation.windowsVerbatimArguments).toBe(true);
    expect(invocation.arguments.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
  });
});

describe("genericAcpModels", () => {
  test("handles minimal ACP agents that advertise neither configOptions nor modes", () => {
    const catalog = genericAcpCatalog({});
    expect(catalog).toEqual({ models: [], thinkingOptions: [] });
    expect(genericAcpPermissionModes({})).toBeUndefined();
    expect(genericAcpCapabilities({}, { liveOnly: true })).toEqual({
      configuration: {
        selectModel: false,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: {
        fork: false,
        forkAcrossCwd: false,
        rollbackLastTurn: false,
        liveOnly: true,
      },
    });
    expect(genericAcpState({})).toEqual({ availableThinkingOptions: [] });
  });

  test("maps grouped configOptions and modes to catalogs and state", () => {
    const info = {
      modes: {
        currentModeId: "plan",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan", description: "Read-only planning" },
        ],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model" as const,
          type: "select" as const,
          currentValue: "m2",
          options: [
            { value: "m1", name: "Model 1" },
            { group: "Pro", name: "Pro", options: [{ value: "m2", name: "Model 2" }] },
          ],
        },
        {
          id: "effort",
          name: "Effort",
          category: "thought_level" as const,
          type: "select" as const,
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
    };

    const catalog = genericAcpCatalog(info);
    expect(catalog.models.map((entry) => entry.ref.id)).toEqual(["m1", "m2"]);
    expect(catalog.defaultModel?.id).toBe("m2");
    expect(catalog.defaultThinkingOptionId).toBe("high");
    expect(genericAcpPermissionModes(info)?.defaultModeId).toBe("plan");
    expect(genericAcpState(info)).toMatchObject({
      effectiveModel: { id: "m2" },
      resolvedModelLabel: "Model 2",
      effectiveThinkingOptionId: "high",
      effectivePermissionModeId: "plan",
    });
    expect(genericAcpCapabilities(info)).toMatchObject({
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: true,
        permissionModeScope: "live",
      },
    });
  });
});

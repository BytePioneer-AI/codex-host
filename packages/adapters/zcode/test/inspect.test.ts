import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { harnessModelRefSchema, harnessPermissionModeIdSchema } from "@codexhost/shared-contracts";
import { ZcodeAdapter } from "../src/adapter.js";
import type { CliTransport } from "../src/transport.js";

const workspace = { workspacePath: tmpdir(), workspaceKey: tmpdir() };
type CreationMode = "build" | "auto" | "yolo";
function snapshot(available: unknown[], mode: CreationMode = "build", sessionId = "draft") {
  return {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId,
      workspace,
      title: "",
      status: "idle",
      mode,
      createdAt: 0,
      updatedAt: 0,
      sessionKind: "main",
    },
    settings: {
      model: { available },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: mode },
    },
    projection: { status: "idle", contextUsed: 0, contextWindow: 0 },
    messages: [],
    runtime: {},
  };
}
function adapterWith(
  signedIn: boolean,
  available: unknown[] = [],
  startPlanChecked = true,
  codingPlanIssue?: string,
  credentialIssue?: string,
) {
  const transport = {
    signedIn,
    startPlanChecked,
    codingPlanIssue,
    credentialIssue,
    startPlan: false,
    start: async () => undefined,
    close: async () => undefined,
    request: async (method: string) =>
      method === "createDraftSession" ? snapshot(available) : undefined,
  };
  return new ZcodeAdapter({ createTransport: () => transport as unknown as CliTransport });
}

describe("ZCode connection check without available models", () => {
  it("reports a personal credential failure without claiming the paid subscription is inactive", async () => {
    const issue =
      "Personal Coding Plan credentials could not be read; subscription status is unknown.";
    const adapter = adapterWith(true, [], true, issue);
    expect(await adapter.inspect({ cwd: tmpdir() })).toMatchObject({
      status: "unavailable",
      error: { code: "configurationRequired", message: issue },
    });
    await adapter.close();
  });
  it("reports a signed-in account without an active plan as setup, not login", async () => {
    const adapter = adapterWith(true);
    const inspected = await adapter.inspect({ cwd: tmpdir() });
    expect(inspected).toMatchObject({
      status: "unavailable",
      error: { code: "configurationRequired", retryable: true },
    });
    if (inspected.status !== "unavailable") throw new Error("expected unavailable");
    expect(inspected.error?.message).toContain("ZCode is signed in");
    await adapter.close();
  });

  it("does not claim there is no plan when the Start Plan balance could not be checked", async () => {
    const adapter = adapterWith(true, [], false);
    const inspected = await adapter.inspect({ cwd: tmpdir() });
    expect(inspected).toMatchObject({
      status: "unavailable",
      error: { code: "configurationRequired", retryable: true },
    });
    if (inspected.status !== "unavailable") throw new Error("expected unavailable");
    expect(inspected.error?.message).toContain("could not be checked");
    expect(inspected.error?.message).not.toContain("no active Start Plan");
    await adapter.close();
  });

  it("keeps the login prompt for a signed-out ZCode Desktop", async () => {
    const adapter = adapterWith(false);
    expect(await adapter.inspect({ cwd: tmpdir() })).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired", retryable: true },
    });
    await adapter.close();
  });

  it("is ready once the account exposes a model", async () => {
    const adapter = adapterWith(true, [
      {
        ref: { providerId: "account:bigmodel-start-plan", modelId: "GLM-5.3-Flash" },
        label: "Start Plan / GLM-5.3-Flash",
      },
    ]);
    const inspected = await adapter.inspect({ cwd: tmpdir() });
    expect(inspected).toMatchObject({
      status: "ready",
      catalog: { models: [{ ref: { id: "account:bigmodel-start-plan/GLM-5.3-Flash" } }] },
    });
    if (inspected.status !== "ready") throw new Error("expected ready");
    const saved = harnessModelRefSchema.parse({
      id: "zcode-local-v1.WyJhY2NvdW50OmJpZ21vZGVsLXN0YXJ0LXBsYW4iLCJHTE0tNS4zLUZsYXNoIl0",
    });
    expect(adapter.normalizeStoredModelRef(saved, structuredClone(inspected.catalog))).toEqual({
      id: "account:bigmodel-start-plan/GLM-5.3-Flash",
    });
    await adapter.close();
  });

  it("marks credential read failures non-retryable to avoid automatic Keychain prompt loops", async () => {
    const issue = "ZCode could not read credentials: macOS Keychain read timed out.";
    const adapter = adapterWith(false, [], false, undefined, issue);
    expect(await adapter.inspect({ cwd: tmpdir() })).toMatchObject({
      status: "unavailable",
      error: { code: "configurationRequired", message: issue, retryable: false },
    });
    await adapter.close();
  });
});

describe("ZCode permission modes when creating a Session", () => {
  it.each([
    ["build", true, false, "auto"],
    ["auto", true, false, "auto"],
    ["build", false, false, null],
    ["build", true, true, "yolo"],
  ] as const)(
    "handles creation from %s with live auto support %s and unattended policy %s",
    async (initialMode, acceptsAuto, unattended, expectedMode) => {
      let mode: CreationMode = initialMode;
      let subscribedMode: CreationMode | undefined;
      let transportClosed = false;
      const closedSessions: string[] = [];
      const transport = {
        start: async () => undefined,
        close: async () => {
          transportClosed = true;
        },
        listen: async () => {
          subscribedMode = mode;
        },
        command: async (_id: null, method: string, params: { config: { mode?: CreationMode } }) => {
          if (method !== "createSession" || params.config.mode === "auto")
            throw new Error("Native create does not accept auto");
          mode = params.config.mode ?? mode;
          return { result: { type: "createSession", sessionId: "created" } };
        },
        request: async (method: string, params?: { sessionId: string; mode?: CreationMode }) => {
          switch (method) {
            case "createDraftSession":
              return snapshot([]);
            case "closeSession":
              if (!params) throw new Error("Missing Session to close");
              closedSessions.push(params.sessionId);
              return;
            case "setMode":
              if (params?.sessionId === "created" && params.mode === "auto" && acceptsAuto)
                mode = params.mode;
              return snapshot([], mode, "created");
            case "readSession":
              return snapshot([], mode, "created");
          }
          throw new Error(`Unexpected request: ${method}`);
        },
      };
      const adapter = new ZcodeAdapter({
        createTransport: () => transport as unknown as CliTransport,
      });
      try {
        const result = await adapter.open({
          kind: "create",
          cwd: tmpdir(),
          permissionModeId: harnessPermissionModeIdSchema.parse("auto"),
          ...(unattended ? { executionPolicy: "unattended-full-access" as const } : {}),
        });
        if (expectedMode) {
          expect(result).toMatchObject({
            ok: true,
            value: { initialState: { effectivePermissionModeId: expectedMode } },
          });
          expect(subscribedMode).toBe(expectedMode);
        } else {
          expect(result).toMatchObject({
            ok: false,
            error: {
              code: "nativeFailure",
              message: "ZCode did not apply the requested permission mode",
            },
          });
          expect(subscribedMode).toBeUndefined();
          expect(closedSessions).toEqual(["draft", "created"]);
          expect(transportClosed).toBe(true);
        }
      } finally {
        await adapter.close();
      }
    },
  );
});

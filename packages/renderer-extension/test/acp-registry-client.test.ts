import { describe, expect, test, vi } from "vitest";
import {
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  customAcpHarnessIdSchema,
} from "@codexhost/shared-contracts";
import { createRendererAcpAgentsClient } from "../src/acp-registry-client.js";

describe("createRendererAcpAgentsClient", () => {
  test("validates and forwards all 7 ACP Registry and Custom Agents RPCs", async () => {
    const taskId = "11111111-2222-4333-8444-555555555555";
    const sampleAgent = {
      id: customAcpHarnessIdSchema.parse("acp.demo"),
      name: "Demo ACP",
      command: "/usr/local/bin/demo-acp",
      args: ["--stdio"],
      enabled: true,
    };
    const confirmation = {
      sourceUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
      agentId: "gemini",
      version: "1.2.3",
      distributionKind: "npx" as const,
      platform: "darwin-aarch64" as const,
      targetSpec: "@google/gemini-cli@1.2.3",
      command: "gemini",
    };

    const request = vi.fn(async (method: string) => {
      switch (method) {
        case ACP_REGISTRY_LIST_METHOD:
          return {
            writable: true,
            sourceUrl: confirmation.sourceUrl,
            fetchedAt: "2026-12-31T00:00:00.000Z",
            agents: [
              {
                id: "gemini",
                harnessId: "acp.gemini",
                name: "Gemini CLI",
                version: "1.2.3",
                updateAvailable: false,
                resolution: {
                  supported: true,
                  kind: "npx",
                  platform: "darwin-aarch64",
                  targetSpec: confirmation.targetSpec,
                  command: "gemini",
                  canAutoInstall: true,
                  confirmation,
                },
              },
            ],
          };
        case ACP_REGISTRY_INSTALL_START_METHOD:
          return { taskId, status: "running" };
        case ACP_REGISTRY_INSTALL_STATUS_METHOD:
          return {
            taskId,
            status: "succeeded",
            result: {
              harnessId: "acp.gemini",
              record: {
                schemaVersion: 1,
                agentId: "gemini",
                harnessId: "acp.gemini",
                name: "Gemini CLI",
                version: "1.2.3",
                distributionKind: "npx",
                platform: "darwin-aarch64",
                targetSpec: confirmation.targetSpec,
                installPath: "/tmp/acp/gemini/1.2.3",
                command: "/tmp/acp/gemini/1.2.3/bin/gemini",
                sourceUrl: confirmation.sourceUrl,
                installedAt: "2026-12-31T00:00:00.000Z",
              },
              agent: {
                id: "acp.gemini",
                name: "Gemini CLI",
                command: "/tmp/acp/gemini/1.2.3/bin/gemini",
                enabled: true,
              },
              restartRequired: false,
            },
          };
        case ACP_REGISTRY_UNINSTALL_METHOD:
          return {
            harnessId: "acp.gemini",
            removedConfig: true,
            removedFiles: true,
            restartRequired: true,
          };
        case CUSTOM_ACP_AGENTS_LIST_METHOD:
          return { writable: true, agents: [sampleAgent] };
        case CUSTOM_ACP_AGENTS_UPSERT_METHOD:
          return { agent: sampleAgent, restartRequired: false };
        case CUSTOM_ACP_AGENTS_REMOVE_METHOD:
          return { removed: true, restartRequired: true };
        default:
          throw new Error(`Unexpected method ${method}`);
      }
    });

    const client = createRendererAcpAgentsClient(request, "local");
    const catalog = await client.listRegistry({ refresh: true });
    expect(catalog.agents).toHaveLength(1);
    expect(catalog.agents[0]?.id).toBe("gemini");

    const started = await client.startInstall({ agentId: "gemini", confirmation });
    expect(started.status).toBe("running");

    const status = await client.getInstallStatus({ taskId });
    expect(status.status).toBe("succeeded");

    const uninstalled = await client.uninstallRegistry({ agentId: "gemini" });
    expect(uninstalled.removedConfig).toBe(true);

    const listed = await client.listCustomAgents();
    expect(listed.agents).toHaveLength(1);

    const upserted = await client.upsertCustomAgent({ agent: sampleAgent });
    expect(upserted.restartRequired).toBe(false);

    const removed = await client.removeCustomAgent({ id: sampleAgent.id });
    expect(removed.removed).toBe(true);

    expect(request).toHaveBeenCalledTimes(7);
    expect(request.mock.calls.every((call) => call[2] === "local")).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";
import { WorkBuddyAdapter } from "@codexhost/adapter-workbuddy";

import { createHarnessAdapter } from "../src/plugin.js";

describe("WorkBuddy CN external-app-handoff auth", () => {
  it("reports externalAppName 'WorkBuddy' under workbuddy-cn and isolates global release", async () => {
    let signedIn = false;
    const launches: Array<{ command: string; args: string[] }> = [];
    const adapter = new WorkBuddyAdapter({
      distribution: "cn",
      environment: {
        HOME: process.cwd(),
        CODEXHOST_WORKBUDDY_COMMAND: "/Applications/WorkBuddy AI.app",
      },
      platform: "darwin",
      managedRemoteHost: false,
      clientFactory: () => ({
        initialize: async () => ({ protocolVersion: 1 }),
        open: async () => {
          if (!signedIn) {
            throw Object.assign(new Error("Authentication required"), { code: -32000 });
          }
          return {
            sessionId: "wb-cn-inspect",
            configOptions: [
              {
                id: "model",
                currentValue: "wb/default",
                options: [{ value: "wb/default", name: "WorkBuddy Model" }],
              },
              {
                id: "mode",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
            ],
          };
        },
        configure: async () => ({}),
        prompt: async () => ({ stopReason: "end_turn" }),
        cancel: async () => {},
        answer: async () => {},
        close: async () => {},
      }),
      authDependencies: {
        resolveAppTarget: () => "/Applications/WorkBuddy.app",
        launchApp: (req) => {
          launches.push({ command: req.command, args: req.args });
        },
      },
    });

    try {
      await expect(adapter.inspect({ purpose: "availability" })).resolves.toMatchObject({
        status: "unavailable",
        error: { code: "authenticationRequired" },
      });

      const status = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({ harnessId: "workbuddy-cn", action: "status" }),
      );
      expect(status.harnessId).toBe("workbuddy-cn");
      expect(status.mode).toBe("external-app");
      expect(status.externalAppName).toBe("WorkBuddy");
      expect(status.authenticated).toBe(false);
      expect(status.methods).toHaveLength(1);
      expect(status.methods[0]).toMatchObject({
        id: "workbuddy-cn-desktop",
        primitive: "external-app-handoff",
      });

      const started = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "workbuddy-cn",
          action: "loginStart",
          methodId: "workbuddy-cn-desktop",
        }),
      );
      expect(launches).toEqual([
        { command: "/usr/bin/open", args: ["-a", "/Applications/WorkBuddy.app"] },
      ]);
      expect(started.activeLogin?.state).toBe("waiting");

      signedIn = true;
      await expect(
        adapter.inspect({ purpose: "availability", refresh: true }),
      ).resolves.toMatchObject({ status: "ready" });
    } finally {
      await adapter.close();
    }
  });

  it("exposes brokered auth capability on macOS managedRemoteHost", async () => {
    const brokered = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: true,
      brokerDescriptorPath: "/unused/workbuddy-cn-broker-v1.json",
    });
    try {
      expect(brokered.constructor.name).toBe("BrokeredHarnessAdapter");
      expect(brokered.harnessId).toBe("workbuddy-cn");
      expect(brokered.auth).toBeDefined();
    } finally {
      await brokered.close();
    }
  });
});

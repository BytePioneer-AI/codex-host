import { describe, expect, it } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import {
  buildWorkBuddyLaunchRequest,
  extractMacAppBundlePath,
  type WorkBuddyLaunchRequest,
} from "../src/auth.js";
import { createHarnessAdapter } from "../src/plugin.js";
import { WorkBuddyAdapter } from "../src/workbuddy-adapter.js";

function createFakeClient(authenticated: () => boolean) {
  return () => ({
    initialize: async () => ({ protocolVersion: 1 }),
    open: async () => {
      if (!authenticated()) {
        throw new Error("Authentication required. Sign in inside WorkBuddy AI.");
      }
      return {
        sessionId: "wb-inspect",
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
  });
}

describe("WorkBuddy external-app-handoff auth", () => {
  it("builds platform-native launch requests without bypassing desktop encryption", () => {
    expect(extractMacAppBundlePath("/Applications/WorkBuddy AI.app/Contents/MacOS/Electron")).toBe(
      "/Applications/WorkBuddy AI.app",
    );
    expect(buildWorkBuddyLaunchRequest("/Applications/WorkBuddy AI.app", "darwin")).toEqual({
      command: "/usr/bin/open",
      args: ["-a", "/Applications/WorkBuddy AI.app"],
      platform: "darwin",
    });
    expect(buildWorkBuddyLaunchRequest("C:\\WorkBuddy AI\\WorkBuddy AI.exe", "win32")).toEqual({
      command: "C:\\WorkBuddy AI\\WorkBuddy AI.exe",
      args: [],
      platform: "win32",
    });
  });

  it("launches WorkBuddy AI locally on loginStart and transitions to authenticated on re-check", async () => {
    let signedIn = false;
    const launches: WorkBuddyLaunchRequest[] = [];

    const adapter = new WorkBuddyAdapter({
      distribution: "global",
      environment: { HOME: process.cwd() },
      platform: "darwin",
      managedRemoteHost: false,
      clientFactory: createFakeClient(() => signedIn),
      authDependencies: {
        resolveAppTarget: () => "/Applications/WorkBuddy AI.app",
        launchApp: (req) => {
          launches.push(req);
        },
      },
    });

    try {
      const initial = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({ harnessId: "workbuddy", action: "status" }),
      );
      expect(initial.mode).toBe("external-app");
      expect(initial.externalAppName).toBe("WorkBuddy AI");
      expect(initial.authenticated).toBe(false);
      expect(initial.methods).toHaveLength(1);
      expect(initial.methods[0]).toMatchObject({
        id: "workbuddy-desktop",
        primitive: "external-app-handoff",
      });

      const started = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "workbuddy",
          action: "loginStart",
          methodId: "workbuddy-desktop",
        }),
      );
      expect(launches).toEqual([
        {
          command: "/usr/bin/open",
          args: ["-a", "/Applications/WorkBuddy AI.app"],
          platform: "darwin",
        },
      ]);
      expect(started.activeLogin).toMatchObject({
        methodId: "workbuddy-desktop",
        primitive: "external-app-handoff",
        state: "waiting",
      });

      signedIn = true;
      const checked = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "workbuddy",
          action: "loginStatus",
          loginId: started.activeLogin!.loginId,
        }),
      );
      expect(checked.authenticated).toBe(true);
      expect(checked.activeLogin?.state).toBe("succeeded");
      expect(checked.activeAccountId).toBe("workbuddy:desktop");

      await expect(
        adapter.auth.handle({
          harnessId: "workbuddy",
          action: "switchAccount",
          accountId: "workbuddy:desktop",
        }),
      ).rejects.toThrow(/WorkBuddy AI/i);
    } finally {
      await adapter.close();
    }
  });

  it("never launches the desktop app on managedRemoteHost and enables brokered auth", async () => {
    const launches: WorkBuddyLaunchRequest[] = [];
    const remoteAdapter = new WorkBuddyAdapter({
      distribution: "global",
      environment: { HOME: process.cwd() },
      platform: "darwin",
      managedRemoteHost: true,
      clientFactory: createFakeClient(() => false),
      authDependencies: {
        resolveAppTarget: () => "/Applications/WorkBuddy AI.app",
        launchApp: (req) => {
          launches.push(req);
        },
      },
    });
    const brokered = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: true,
      brokerDescriptorPath: "/unused/workbuddy-broker-v1.json",
    });

    try {
      const started = await remoteAdapter.auth.handle({
        harnessId: "workbuddy",
        action: "loginStart",
        methodId: "workbuddy-desktop",
      });
      expect(launches).toHaveLength(0);
      expect(started.activeLogin?.state).toBe("waiting");
      expect(brokered.constructor.name).toBe("BrokeredHarnessAdapter");
      expect(brokered.auth).toBeDefined();
    } finally {
      await remoteAdapter.close();
      await brokered.close();
    }
  });
});

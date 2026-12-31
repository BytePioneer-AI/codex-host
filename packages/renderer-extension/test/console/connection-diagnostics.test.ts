import { describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { createConsoleConnectionDiagnostics } from "../../src/console/connection-diagnostics.js";
import type { RendererModelClient } from "../../src/renderer-model-client.js";

function client(overrides: Partial<RendererModelClient>): RendererModelClient {
  return {
    listHarnessPlugins: async () => ({
      plugins: [
        ...["pi", "grok", "hermes"].map((id) => ({ id, name: id, version: "1" })),
        { id: "codex-usage", name: "Codex usage", version: "1", kind: "usage" as const },
      ],
    }),
    ...overrides,
  } as RendererModelClient;
}

describe("console connection diagnostics", () => {
  it.each([
    "directory notification",
    "reconnect",
    "directory notification then reconnect",
    "resubscribe",
  ])("rereads after a %s during an inspection", async (event) => {
    const plugin = { id: harnessIdSchema.parse("pi"), name: "Pi", version: "1" };
    let enabled = true;
    let codexVersion = "1.0.0";
    let receive: ((harnessId?: string, directoryChanged?: boolean) => void) | undefined;
    const inspection = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    const diagnostics = createConsoleConnectionDiagnostics(
      client({
        getHarnessEnablement: async () => ({ writable: true, harnesses: [{ plugin, enabled }] }),
        setHarnessEnablement: async (input) => ({ enabled: (enabled = input.enabled) }),
        listHarnessPlugins: async () => ({ plugins: enabled ? [plugin] : [] }),
        inspectCodexStatus: (async () => ({ status: "ready", version: codexVersion })) as never,
        inspectHarness: () => {
          if (!enabled) throw new Error("A disabled Harness was inspected");
          started.resolve();
          return inspection.promise;
        },
      }),
      (listener) => {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
    );
    let stop = diagnostics.subscribe(() => {});
    const snapshot = () => diagnostics.snapshot().hosts[0];
    try {
      snapshot();
      await started.promise;
      await vi.waitFor(() => expect(snapshot()?.codex?.status?.version).toBe("1.0.0"));
      enabled = false;
      codexVersion = "2.0.0";
      if (event === "resubscribe") {
        stop();
        stop = diagnostics.subscribe(() => {});
      } else {
        if (event !== "reconnect") receive?.("pi", true);
        if (event !== "directory notification") receive?.();
      }
      inspection.reject(new Error("Stale inspection"));
      await vi.waitFor(() => {
        expect(snapshot()?.agents).toEqual([]);
        expect(snapshot()?.enablement?.harnesses).toEqual([{ plugin, enabled: false }]);
        expect(snapshot()?.codex?.status?.version).toBe(
          event === "directory notification" ? "1.0.0" : "2.0.0",
        );
      });
      await diagnostics.setHarnessEnabled?.("local", "pi", true);
      expect(snapshot()?.agents[0]?.agent).toBe("pi");
    } finally {
      stop();
    }
  });

  it("keeps the newer manual Codex result if a reconnect read settles late", async () => {
    const reconnect = Promise.withResolvers<{ status: "ready"; version: string }>();
    const reconnectReadStarted = Promise.withResolvers<void>();
    let receive: (() => void) | undefined;
    let reconnectStarted = false;
    const diagnostics = createConsoleConnectionDiagnostics(
      client({
        listHarnessPlugins: async () => ({ plugins: [] }),
        inspectCodexStatus: (async ({ refresh }: { refresh?: boolean }) => {
          if (refresh) return { status: "ready", version: "3.0.0" };
          if (!reconnectStarted) return { status: "ready", version: "1.0.0" };
          reconnectReadStarted.resolve();
          return reconnect.promise;
        }) as never,
      }),
      (listener) => {
        receive = listener;
        return () => {};
      },
    );
    const versions: Array<string | null | undefined> = [];
    const stop = diagnostics.subscribe(() => {
      versions.push(diagnostics.snapshot().hosts[0]?.codex?.status?.version);
    });
    try {
      diagnostics.snapshot();
      await vi.waitFor(() => expect(versions.at(-1)).toBe("1.0.0"));
      reconnectStarted = true;
      receive?.();
      await reconnectReadStarted.promise;
      await diagnostics.refreshCodex?.("local");
      reconnect.resolve({ status: "ready", version: "2.0.0" });
      await diagnostics.refresh();
      expect(versions).not.toContain("2.0.0");
      expect(versions.at(-1)).toBe("3.0.0");
    } finally {
      reconnect.resolve({ status: "ready", version: "2.0.0" });
      stop();
    }
  });

  it("preserves settled Harnesses without flashing checking when toggling enablement", async () => {
    const pi = { id: harnessIdSchema.parse("pi"), name: "Pi", version: "1" };
    const grok = { id: harnessIdSchema.parse("grok"), name: "Grok", version: "1" };
    const enabled = new Map<string, boolean>([
      ["pi", true],
      ["grok", true],
    ]);
    let receive: ((harnessId?: string, directoryChanged?: boolean) => void) | undefined;
    const inspectHarness = vi.fn(async () => ({ status: "ready" as const }));
    const inspectCodexStatus = vi.fn(async () => ({
      status: "ready" as const,
      version: "1.0.0",
    }));
    const diagnostics = createConsoleConnectionDiagnostics(
      client({
        getHarnessEnablement: async () => ({
          writable: true,
          harnesses: [
            { plugin: pi, enabled: enabled.get("pi") === true },
            { plugin: grok, enabled: enabled.get("grok") === true },
          ],
        }),
        setHarnessEnablement: async (input) => {
          enabled.set(input.harnessId, input.enabled);
          receive?.(input.harnessId, true);
          return { enabled: input.enabled };
        },
        listHarnessPlugins: async () => ({
          plugins: [pi, grok].filter(({ id }) => enabled.get(id) === true),
        }),
        inspectHarness: inspectHarness as never,
        inspectCodexStatus: inspectCodexStatus as never,
      }),
      (listener) => {
        receive = listener;
        return () => {};
      },
    );
    const seenGrok: unknown[] = [];
    const stop = diagnostics.subscribe(() => {
      const state = diagnostics
        .snapshot()
        .hosts[0]?.agents.find((agent) => agent.agent === "grok")?.availability;
      if (state !== undefined) seenGrok.push(state);
    });
    try {
      diagnostics.snapshot();
      await vi.waitFor(() => expect(seenGrok.at(-1)).toBe("ready"));
      seenGrok.length = 0;
      inspectHarness.mockClear();
      inspectCodexStatus.mockClear();

      await diagnostics.setHarnessEnabled?.("local", "pi", false);
      expect(seenGrok).not.toContain("checking");
      expect(inspectHarness).not.toHaveBeenCalled();
      expect(inspectCodexStatus).not.toHaveBeenCalled();

      await diagnostics.setHarnessEnabled?.("local", "pi", true);
      expect(seenGrok).not.toContain("checking");
      expect(inspectHarness).toHaveBeenCalledTimes(1);
      expect(inspectHarness).toHaveBeenCalledWith({
        harnessId: "pi",
        refresh: false,
        purpose: "availability",
      });
      expect(inspectCodexStatus).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each(["notification", "local toggle", "directory read failure"])(
    "recovers a re-enabled Harness after a coalesced refresh (%s)",
    async (scenario) => {
      const pi = { id: harnessIdSchema.parse("pi"), name: "Pi", version: "1" };
      const grok = { id: harnessIdSchema.parse("grok"), name: "Grok", version: "1" };
      type Inspection = Awaited<ReturnType<RendererModelClient["inspectHarness"]>>;
      const ready = { status: "ready" } as Inspection;
      const piCheck = Promise.withResolvers<Inspection>();
      const grokCheck = Promise.withResolvers<Inspection>();
      const grokStarted = Promise.withResolvers<void>();
      let enabled = true;
      let piReenabled = false;
      let failDirectory = false;
      let receive: ((harnessId?: string, directoryChanged?: boolean) => void) | undefined;
      const diagnostics = createConsoleConnectionDiagnostics(
        client({
          getHarnessEnablement: async () => ({
            writable: true,
            harnesses: [
              { plugin: pi, enabled },
              { plugin: grok, enabled: true },
            ],
          }),
          setHarnessEnablement: async (input) => ({ enabled: (enabled = input.enabled) }),
          listHarnessPlugins: async () => {
            if (failDirectory) throw new Error("Directory unavailable");
            return { plugins: enabled ? [pi, grok] : [grok] };
          },
          inspectHarness: async ({ harnessId }) => {
            if (harnessId === pi.id) return piReenabled ? ready : piCheck.promise;
            if (piReenabled) throw new Error("Unchanged Harness was checked again");
            grokStarted.resolve();
            return grokCheck.promise;
          },
        }),
        (listener) => {
          receive = listener;
          return () => {};
        },
      );
      const host = () => diagnostics.snapshot().hosts[0];
      const agent = (id: string) => host()?.agents.find((candidate) => candidate.agent === id);
      const stop = diagnostics.subscribe(() => {});
      const toggle = (next: boolean) => {
        if (scenario === "local toggle")
          return diagnostics.setHarnessEnabled?.("local", pi.id, next);
        enabled = next;
        receive?.(pi.id, true);
      };

      try {
        host();
        await grokStarted.promise;
        const disable = toggle(false);
        piCheck.reject(new Error("Harness is disabled"));
        await vi.waitFor(() => expect(agent(pi.id)?.availability).toBe("error"));
        const enable = toggle(true);
        piReenabled = true;
        failDirectory = scenario === "directory read failure";
        grokCheck.resolve(ready);
        if (failDirectory) {
          await vi.waitFor(() => expect(host()?.directoryError).toBe("Directory unavailable"));
          failDirectory = false;
          receive?.("hermes", true);
        }
        await vi.waitFor(() =>
          expect(agent(pi.id)).toMatchObject({ availability: "ready", error: null }),
        );
        expect(agent(grok.id)?.availability).toBe("ready");
        await Promise.all([disable, enable]);
      } finally {
        stop();
      }
    },
  );

  it.each(["missing inventory", "known inventory", "unsubscribe"])(
    "keeps a visible Harness until its inventory recovers (%s)",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const plugin = { id: harnessIdSchema.parse("pi"), name: "Pi", version: "1" };
      let enabled = true;
      let inventoryAvailable = scenario === "known inventory";
      let receive: ((harnessId?: string, directoryChanged?: boolean) => void) | undefined;
      const diagnostics = createConsoleConnectionDiagnostics(
        client({
          listHarnessPlugins: async () => ({ plugins: enabled ? [plugin] : [] }),
          getHarnessEnablement: async () => {
            if (!inventoryAvailable) throw new Error("Inventory unavailable");
            return { writable: true, harnesses: [{ plugin, enabled }] };
          },
          inspectHarness: (async () => ({ status: "ready" })) as never,
        }),
        (listener) => {
          receive = listener;
          return () => {};
        },
      );
      const stop = diagnostics.subscribe(() => {});
      const host = () => diagnostics.snapshot().hosts[0];
      try {
        await vi.waitFor(() => expect(host()?.agents[0]?.availability).toBe("ready"));
        enabled = false;
        inventoryAvailable = false;
        receive?.(plugin.id, true);
        await vi.waitFor(() => expect(host()?.directoryError).toBe("Inventory unavailable"));
        expect(host()?.agents[0]?.agent).toBe(plugin.id);

        if (scenario === "unsubscribe") stop();
        inventoryAvailable = true;
        await vi.advanceTimersByTimeAsync(500);
        if (scenario === "unsubscribe") {
          expect(host()?.directoryError).toBe("Inventory unavailable");
          expect(host()?.agents[0]?.agent).toBe(plugin.id);
          return;
        }
        expect(host()?.directoryError).toBeUndefined();
        expect(host()?.enablement?.harnesses).toEqual([{ plugin, enabled: false }]);
        expect(host()?.agents).toEqual([]);
      } finally {
        stop();
        vi.useRealTimers();
      }
    },
  );

  it("derives availability, errors and Web UI from Harness inspections", async () => {
    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId: string }) => {
      if (harnessId === "pi") return { status: "ready", webUi: { open: true } };
      if (harnessId === "grok") {
        return {
          status: "notInstalled",
          error: { code: "notInstalled", message: "grok was not found", retryable: false },
        };
      }
      throw new Error("Host request failed");
    });
    const diagnostics = createConsoleConnectionDiagnostics(
      client({ inspectHarness: inspectHarness as never }),
    );
    const updates = vi.fn();
    diagnostics.subscribe(updates);

    const initial = diagnostics.snapshot();
    expect(initial.hosts).toHaveLength(1);
    expect(initial.hosts[0]?.agents.every((agent) => agent.availability === "checking")).toBe(true);
    await vi.waitFor(() => expect(diagnostics.snapshot().hosts[0]?.agents).toHaveLength(3));
    await vi.waitFor(() =>
      expect(
        diagnostics.snapshot().hosts[0]?.agents.some((agent) => agent.availability === "checking"),
      ).toBe(false),
    );

    const agents = new Map(
      diagnostics.snapshot().hosts[0]?.agents.map((agent) => [agent.agent, agent]),
    );
    expect(agents.get("pi")).toMatchObject({
      availability: "ready",
      error: null,
      webUiAvailable: true,
    });
    expect(agents.get("grok")).toMatchObject({
      availability: "notInstalled",
      error: { message: "grok was not found" },
    });
    expect(agents.get("hermes")).toMatchObject({
      availability: "error",
      error: { message: "Host request failed", stage: "request" },
    });
    expect(inspectHarness).toHaveBeenCalledWith({
      harnessId: "pi",
      refresh: false,
      purpose: "availability",
    });
    expect(updates).toHaveBeenCalled();

    await diagnostics.refresh();
    expect(inspectHarness).toHaveBeenCalledWith({
      harnessId: "pi",
      refresh: true,
      purpose: "availability",
    });
  });

  it("re-reads only the invalidated Harness after an in-flight cached response", async () => {
    let receive: ((harnessId?: string) => void) | undefined;
    const initial = Promise.withResolvers<unknown>();
    const unsubscribe = vi.fn();
    const inspectHarness = vi
      .fn(async () => ({ status: "ready" }))
      .mockImplementationOnce(() => initial.promise as Promise<{ status: string }>);
    const diagnostics = createConsoleConnectionDiagnostics(
      client({ inspectHarness: inspectHarness as never }),
      (listener) => {
        receive = listener;
        return unsubscribe;
      },
    );
    const seen: unknown[] = [];
    const stop = diagnostics.subscribe(() => {
      seen.push(
        diagnostics.snapshot().hosts[0]?.agents.find((item) => item.agent === "pi")?.availability,
      );
    });
    try {
      diagnostics.snapshot();
      await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(3));
      receive?.("pi");
      initial.resolve({
        status: "notInstalled",
        error: { code: "notInstalled", message: "CLI missing", retryable: false },
      });
      await vi.waitFor(() => expect(seen.at(-1)).toBe("ready"));
      expect(seen).toContain("notInstalled");
      expect(inspectHarness).toHaveBeenCalledTimes(4);
      expect(inspectHarness).toHaveBeenLastCalledWith({
        harnessId: "pi",
        purpose: "availability",
        refresh: false,
      });
    } finally {
      stop();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each([1, 3])(
    "queues one manual refresh for %s clicks during a background check",
    async (clicks) => {
      const background = Promise.withResolvers<never>();
      const refreshed = Promise.withResolvers<never>();
      const inspectHarness = vi
        .fn()
        .mockReturnValueOnce(background.promise)
        .mockReturnValueOnce(refreshed.promise);
      const diagnostics = createConsoleConnectionDiagnostics(
        client({
          listHarnessPlugins: async () => ({
            plugins: [{ id: harnessIdSchema.parse("pi"), name: "Pi", version: "1" }],
          }),
          inspectHarness,
        }),
      );
      diagnostics.snapshot();
      await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(1));
      const refreshes = Array.from({ length: clicks }, () =>
        diagnostics.refresh(undefined, "retry"),
      );
      expect(inspectHarness).toHaveBeenCalledExactlyOnceWith({
        harnessId: "pi",
        refresh: false,
        purpose: "availability",
      });
      background.reject(new Error("background failed"));
      await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
      expect(inspectHarness).toHaveBeenLastCalledWith({
        harnessId: "pi",
        refresh: true,
        purpose: "availability",
        credentialAccess: "retry",
      });
      const settled = vi.fn();
      void Promise.all(refreshes).then(settled);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      refreshed.reject(new Error("refresh failed"));
      await Promise.all(refreshes);
      expect(inspectHarness).toHaveBeenCalledTimes(2);
      await diagnostics.refresh();
      expect(inspectHarness).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["install", "check", "update"] as const)(
    "forwards %s to the local Host",
    async (action) => {
      const state = {
        currentVersion: "1.0",
        latestVersion: "1.0",
        updateAvailable: false,
        canUpdate: true,
      };
      const installation = vi.fn(async () => state);
      const diagnostics = createConsoleConnectionDiagnostics(client({ installation }));
      await expect(diagnostics.installation?.("local", "pi", action)).resolves.toEqual(state);
      expect(installation).toHaveBeenCalledExactlyOnceWith({ harnessId: "pi", action });
    },
  );

  it("does not advertise installation when the client lacks the interface", () => {
    expect(createConsoleConnectionDiagnostics(client({})).installation).toBeUndefined();
  });

  it("rejects remote installation without invoking the local Host", async () => {
    const installation = vi.fn();
    const diagnostics = createConsoleConnectionDiagnostics(client({ installation }));
    await expect(diagnostics.installation?.("remote-test", "pi", "install")).rejects.toThrow(
      "only supports the local Host",
    );
    expect(installation).not.toHaveBeenCalled();
  });

  it("preserves Host installation errors", async () => {
    const error = new Error("Installer failed");
    const installation = vi.fn().mockRejectedValue(error);
    const diagnostics = createConsoleConnectionDiagnostics(client({ installation }));
    await expect(diagnostics.installation?.("local", "pi", "install")).rejects.toBe(error);
  });

  it("uses the Host for launch settings and Web UI", async () => {
    const getHarnessLaunchSettings = vi.fn(async () => ({ path: null, restartRequired: false }));
    const setHarnessLaunchSettings = vi.fn(async () => ({
      path: "/opt/pi",
      restartRequired: true,
    }));
    const openHarnessWebUi = vi.fn(async () => ({}));
    const diagnostics = createConsoleConnectionDiagnostics(
      client({
        inspectHarness: vi.fn(async () => ({ status: "ready" })) as never,
        getHarnessLaunchSettings: getHarnessLaunchSettings as never,
        setHarnessLaunchSettings: setHarnessLaunchSettings as never,
        openHarnessWebUi: openHarnessWebUi as never,
      }),
    );
    await diagnostics.getLaunchSettings?.("local", "pi");
    await diagnostics.setLaunchSettings?.("local", "pi", "/opt/pi");
    await diagnostics.openWebUi?.("local", "pi");
    expect(getHarnessLaunchSettings).toHaveBeenCalledWith({ harnessId: "pi" });
    expect(setHarnessLaunchSettings).toHaveBeenCalledWith({ harnessId: "pi", path: "/opt/pi" });
    expect(openHarnessWebUi).toHaveBeenCalledWith({ harnessId: "pi" });
  });

  it("refreshes a single Harness without inspecting other Host peers", async () => {
    const pi = { id: harnessIdSchema.parse("pi"), name: "Pi", version: "1" };
    const grok = { id: harnessIdSchema.parse("grok"), name: "Grok", version: "1" };
    const inspectHarness = vi.fn(async () => ({ status: "ready" as const }));
    const inspectCodexStatus = vi.fn(async () => ({
      status: "ready" as const,
      version: "1.0.0",
    }));
    const diagnostics = createConsoleConnectionDiagnostics(
      client({
        listHarnessPlugins: async () => ({ plugins: [pi, grok] }),
        inspectHarness: inspectHarness as never,
        inspectCodexStatus: inspectCodexStatus as never,
      }),
    );
    diagnostics.snapshot();
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    inspectHarness.mockClear();
    inspectCodexStatus.mockClear();

    await diagnostics.refresh("local", "retry", "pi");
    expect(inspectHarness).toHaveBeenCalledTimes(1);
    expect(inspectHarness).toHaveBeenCalledWith({
      harnessId: "pi",
      refresh: true,
      purpose: "availability",
      credentialAccess: "retry",
    });
    expect(inspectCodexStatus).not.toHaveBeenCalled();

    inspectHarness.mockClear();
    await diagnostics.refreshHarness?.("local", "grok", "retry");
    expect(inspectHarness).toHaveBeenCalledTimes(1);
    expect(inspectHarness).toHaveBeenCalledWith({
      harnessId: "grok",
      refresh: true,
      purpose: "availability",
      credentialAccess: "retry",
    });
  });
});

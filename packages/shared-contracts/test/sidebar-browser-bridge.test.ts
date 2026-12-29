import { describe, expect, it } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  SIDEBAR_BROWSER_BRIDGE_COMMANDS,
  SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE,
  SIDEBAR_BROWSER_BRIDGE_DIR,
  SIDEBAR_BROWSER_BRIDGE_ROUTE,
  SIDEBAR_BROWSER_COLLAB_CHANGED_CAPABILITY,
  SIDEBAR_BROWSER_CONTROL_METHOD,
  SIDEBAR_BROWSER_DEVICE_PRESETS,
  SIDEBAR_BROWSER_ERROR_CODES,
  SIDEBAR_BROWSER_VIEWPORT_MODES,
  clientChannelEventSchema,
  formatSidebarBrowserZodError,
  sidebarBrowserActionObservationSchema,
  sidebarBrowserActionStepSchema,
  sidebarBrowserBridgeDescriptorSchema,
  sidebarBrowserBridgeRequestSchema,
  sidebarBrowserBridgeResponseSchema,
  sidebarBrowserControlParamsSchema,
  sidebarBrowserControlResultSchema,
  sidebarBrowserDialogParamsSchema,
  sidebarBrowserHandoffParamsSchema,
  sidebarBrowserOpenParamsSchema,
  sidebarBrowserOpenedTabSchema,
  sidebarBrowserPendingDialogSchema,
  sidebarBrowserRunCodeParamsSchema,
  sidebarBrowserRunParamsSchema,
} from "@codexhost/shared-contracts";

describe("sidebar browser bridge and client-channel contracts", () => {
  it("validates ClientChannel sidebar-browser collab events and control RPC", () => {
    expect(SIDEBAR_BROWSER_COLLAB_CHANGED_CAPABILITY).toBe("sidebar-browser-collab-changed");
    expect(SIDEBAR_BROWSER_CONTROL_METHOD).toBe("codexhost/sidebar-browser/control");
    expect(CLIENT_CHANNEL_METHODS).toContain(SIDEBAR_BROWSER_CONTROL_METHOD);

    const event = {
      type: "sidebar-browser-collab-changed",
      cursor: { epoch: "11111111-1111-4111-8111-111111111111", sequence: 7 },
      tabs: [
        {
          tabKey: "collab:tab-1",
          pageInstanceId: "page-1",
          collabTab: true,
          createdByAgent: true,
          boundThreadId: "thread-1",
          boundAgentLabel: "Claude",
          controlMode: "agent_driving",
          actionText: "Clicking Save",
          displayUrl: "http://localhost:3000/",
          title: "App",
          updatedAt: 1735130000000,
        },
      ],
    };
    expect(clientChannelEventSchema.parse(event)).toEqual(event);

    expect(
      sidebarBrowserControlParamsSchema.parse({
        tabKey: "collab:tab-1",
        action: "takeover",
      }),
    ).toEqual({
      tabKey: "collab:tab-1",
      action: "takeover",
    });
    expect(
      sidebarBrowserControlParamsSchema.parse({
        tabKey: "collab:tab-1",
        action: "dismiss",
      }),
    ).toEqual({
      tabKey: "collab:tab-1",
      action: "dismiss",
    });
    expect(
      sidebarBrowserControlResultSchema.parse({
        ok: true,
        tabKey: "collab:tab-1",
        controlMode: "awaiting_user",
        revision: 4,
      }),
    ).toMatchObject({ ok: true, controlMode: "awaiting_user" });
    expect(
      sidebarBrowserHandoffParamsSchema.parse({
        tabKey: "collab:tab-1",
        reason: "  Complete 2FA  ",
      }),
    ).toEqual({
      tabKey: "collab:tab-1",
      reason: "Complete 2FA",
    });
    expect(sidebarBrowserHandoffParamsSchema.safeParse({ reason: "   " }).success).toBe(false);
  });

  it("validates bridge descriptors, action steps, observations, and envelopes", () => {
    expect(SIDEBAR_BROWSER_BRIDGE_DIR).toBe("sidebar-browser-bridges");
    expect(SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE).toBe("sidebar-browser-bridge.json");
    expect(SIDEBAR_BROWSER_BRIDGE_ROUTE).toBe("/v1/sidebar-browser/command");
    expect(SIDEBAR_BROWSER_BRIDGE_COMMANDS).toEqual([
      "tabs",
      "open",
      "snapshot",
      "run",
      "dialog",
      "console",
      "network",
      "screenshot",
      "run-code",
      "handoff",
      "close",
      "status",
    ]);
    expect(SIDEBAR_BROWSER_DEVICE_PRESETS).toEqual(["desktop", "phone"]);
    expect(SIDEBAR_BROWSER_VIEWPORT_MODES).toEqual(["auto", "fixed"]);
    expect(SIDEBAR_BROWSER_ERROR_CODES).toContain("USER_TOOK_OVER");
    expect(SIDEBAR_BROWSER_ERROR_CODES).toContain("STALE_AFTER_HANDOFF");

    const descriptor = {
      version: 1,
      instanceId: "inst-1",
      pid: 4242,
      endpoint: "http://127.0.0.1:54321",
      token: "a".repeat(64),
      startedAt: 1735130000000,
    };
    expect(sidebarBrowserBridgeDescriptorSchema.parse(descriptor)).toEqual(descriptor);

    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "click",
        ref: "e12",
        label: "Click Save",
      }),
    ).toMatchObject({ action: "click", ref: "e12" });
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "check",
        role: "checkbox",
        name: "Accept terms",
        checked: true,
        force: true,
      }),
    ).toMatchObject({ action: "check", checked: true, force: true });
    expect(
      sidebarBrowserOpenParamsSchema.parse({
        url: "http://localhost:3000",
        viewportMode: "auto",
        noSnapshot: true,
      }),
    ).toEqual({
      url: "http://localhost:3000",
      viewportMode: "auto",
      noSnapshot: true,
    });
    expect(
      sidebarBrowserOpenParamsSchema.safeParse({
        url: "http://localhost:3000",
        noSnapshot: "yes",
      }).success,
    ).toBe(false);
    expect(
      sidebarBrowserOpenParamsSchema.safeParse({
        url: "http://localhost:3000",
        viewportMode: "stretch",
      }).success,
    ).toBe(false);
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "wait",
        for: "response",
        urlIncludes: "/api/save",
        status: 200,
      }),
    ).toMatchObject({ action: "wait", for: "response" });
    expect(
      sidebarBrowserActionStepSchema.safeParse({
        action: "click",
      }).success,
    ).toBe(false);

    // Select step supports single `value` string or `values` string[], with clear error when omitted
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "select",
        ref: "e5",
        value: "available",
      }),
    ).toMatchObject({ action: "select", ref: "e5", value: "available" });
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "select",
        selector: "#tags",
        values: ["a", "b"],
      }),
    ).toMatchObject({ action: "select", selector: "#tags", values: ["a", "b"] });
    const badSelect = sidebarBrowserRunParamsSchema.safeParse({
      steps: [{ action: "select", ref: "e5" }],
    });
    expect(badSelect.success).toBe(false);
    if (!badSelect.success) {
      expect(formatSidebarBrowserZodError(badSelect.error)).toContain(
        'select step requires "value" (string) or "values" (string[])',
      );
    }

    // run-code timeoutMs bounds (1..120000), settleMs bounds (0..30000), optional noSnapshot flag, and openedTabs summary schema
    expect(
      sidebarBrowserRunCodeParamsSchema.parse({
        code: "return await page.title();",
        settleMs: 0,
        timeoutMs: 120_000,
        noSnapshot: true,
      }),
    ).toMatchObject({ settleMs: 0, timeoutMs: 120_000, noSnapshot: true });
    expect(
      sidebarBrowserRunCodeParamsSchema.parse({
        code: "return 1;",
        settleMs: 30_000,
      }),
    ).toMatchObject({ settleMs: 30_000 });
    for (const badSettleMs of [-1, 30_001, 1.5]) {
      expect(
        sidebarBrowserRunCodeParamsSchema.safeParse({
          code: "return 1;",
          settleMs: badSettleMs,
        }).success,
      ).toBe(false);
    }
    expect(
      sidebarBrowserRunCodeParamsSchema.safeParse({
        code: "return 1;",
        noSnapshot: "yes",
      }).success,
    ).toBe(false);
    expect(
      sidebarBrowserRunCodeParamsSchema.safeParse({
        code: "return 1;",
        timeoutMs: 120_001,
      }).success,
    ).toBe(false);
    expect(
      sidebarBrowserRunCodeParamsSchema.safeParse({
        code: "return 1;",
        timeoutMs: 0,
      }).success,
    ).toBe(false);
    expect(
      sidebarBrowserOpenedTabSchema.parse({
        tabKey: "collab:popup-1",
        url: "http://127.0.0.1:3000/new",
        title: "New Window",
      }),
    ).toMatchObject({ tabKey: "collab:popup-1", title: "New Window" });

    // Drag and dialog step contracts
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "drag",
        fromRef: "e1",
        toRef: "e2",
      }),
    ).toMatchObject({ action: "drag", fromRef: "e1", toRef: "e2" });
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "drag",
        fromSelector: "#card-1",
        toSelector: "#done-col",
        force: true,
      }),
    ).toMatchObject({ action: "drag", fromSelector: "#card-1", toSelector: "#done-col" });
    expect(
      sidebarBrowserActionStepSchema.safeParse({
        action: "drag",
        fromRef: "e1",
      }).success,
    ).toBe(false);

    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "dialog",
        decision: "accept",
        promptText: "confirmed",
      }),
    ).toMatchObject({ action: "dialog", decision: "accept", promptText: "confirmed" });
    expect(
      sidebarBrowserActionStepSchema.parse({
        action: "dialog",
        accept: false,
      }),
    ).toMatchObject({ action: "dialog", accept: false });
    expect(
      sidebarBrowserActionStepSchema.safeParse({
        action: "dialog",
      }).success,
    ).toBe(false);
    expect(
      sidebarBrowserActionStepSchema.safeParse({
        action: "dialog",
        decision: "accept",
        accept: false,
      }).success,
    ).toBe(false);

    expect(
      sidebarBrowserDialogParamsSchema.parse({
        tabKey: "collab:tab-1",
        action: "accept",
        promptText: "hello",
      }),
    ).toEqual({
      tabKey: "collab:tab-1",
      action: "accept",
      promptText: "hello",
    });
    expect(
      sidebarBrowserPendingDialogSchema.parse({
        type: "prompt",
        message: "Enter name",
        defaultValue: "Ada",
        openedAt: 1735130000500,
      }),
    ).toMatchObject({ type: "prompt", defaultValue: "Ada" });

    const observation = {
      rev: "r4",
      previousRev: "r3",
      settled: true,
      hasErrors: true,
      modalScoped: true,
      pendingDialog: {
        type: "confirm",
        message: "Save anyway?",
        defaultValue: "",
        openedAt: 1735130001000,
      },
      failedRequests: [
        {
          seq: 12,
          actionSeq: 2,
          method: "POST",
          url: "http://localhost:3000/api/save",
          resourceType: "fetch",
          status: 503,
          ok: false,
          bodyPreview: '{"error":"db down"}',
          durationMs: 201,
          timestamp: 1735130001000,
          kind: "httpError",
        },
      ],
      pendingRequests: [],
      pageErrors: [],
      consoleErrors: ["save failed"],
      snapshot: {
        mode: "delta",
        text: '+ text "Save failed"',
        truncated: false,
        file: "/tmp/snap-r4.txt",
        modalScoped: true,
      },
    };
    expect(sidebarBrowserActionObservationSchema.parse(observation)).toEqual(observation);

    const { snapshot: _omittedSnapshot, ...observationWithoutSnapshot } = observation;
    expect(sidebarBrowserActionObservationSchema.parse(observationWithoutSnapshot)).toEqual(
      observationWithoutSnapshot,
    );

    const request = {
      requestId: "req-1",
      callerThreadId: "thread-1",
      agentLabel: "Claude",
      originHostId: "remote-peer:peer-a",
      command: "screenshot",
      params: { tabKey: "collab:tab-1", fullPage: true },
    };
    expect(sidebarBrowserBridgeRequestSchema.parse(request)).toEqual(request);

    const okResponse = {
      ok: true,
      value: { tabKey: "collab:tab-1", width: 1280, height: 800 },
      inlineFile: {
        name: "screenshot.png",
        encoding: "base64",
        content: "iVBORw0KGgo=",
        mediaType: "image/png",
      },
    };
    expect(sidebarBrowserBridgeResponseSchema.parse(okResponse)).toEqual(okResponse);

    const errResponse = {
      ok: false,
      error: {
        code: "USER_TOOK_OVER",
        message: "User took over the tab",
      },
    };
    expect(sidebarBrowserBridgeResponseSchema.parse(errResponse)).toEqual(errResponse);
  });
});

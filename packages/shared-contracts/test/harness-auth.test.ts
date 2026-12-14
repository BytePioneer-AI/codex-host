import { describe, expect, it } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  CONSOLE_HOST_METHODS,
  HARNESS_AUTH_METHOD,
  HARNESS_AUTH_MUTATION_TIMEOUT_MS,
  harnessAuthAccountSchema,
  harnessAuthActiveLoginSchema,
  harnessAuthModeSchema,
  harnessAuthParamsSchema,
  harnessAuthPrimitiveSchema,
  harnessAuthStatusSchema,
  harnessInstallationRequestTimeoutMs,
  isConsoleHostMethod,
} from "../src/index.js";

describe("harness-auth shared contracts", () => {
  it("registers codexhost/harness/auth on client-channel and console allowlists", () => {
    expect(HARNESS_AUTH_METHOD).toBe("codexhost/harness/auth");
    expect(HARNESS_AUTH_MUTATION_TIMEOUT_MS).toBe(180_000);
    expect(CLIENT_CHANNEL_METHODS).toContain(HARNESS_AUTH_METHOD);
    expect(CONSOLE_HOST_METHODS).toContain(HARNESS_AUTH_METHOD);
    expect(isConsoleHostMethod(HARNESS_AUTH_METHOD)).toBe(true);
    expect(CLIENT_CHANNEL_METHODS).not.toContain("codexhost/harness/hermes/solstice");
    expect(CONSOLE_HOST_METHODS).not.toContain("codexhost/harness/hermes/solstice");
    expect(isConsoleHostMethod("codexhost/harness/hermes/solstice")).toBe(false);
  });

  it("parses all five interaction primitives and three account modes", () => {
    expect(harnessAuthPrimitiveSchema.options).toEqual([
      "device-code",
      "browser-oauth",
      "qr-image",
      "secret-form",
      "external-app-handoff",
    ]);
    expect(harnessAuthModeSchema.options).toEqual(["coexistence", "single-slot", "external-app"]);
  });

  it("validates discriminated auth RPC params and rejects unknown fields", () => {
    expect(
      harnessAuthParamsSchema.parse({ harnessId: "kimi-code", action: "status", refresh: true }),
    ).toEqual({ harnessId: "kimi-code", action: "status", refresh: true });

    expect(
      harnessAuthParamsSchema.parse({
        harnessId: "grok",
        action: "loginStart",
        methodId: "api-key",
        options: { region: "global" },
        secrets: { apiKey: "xai-test" },
        addAsNewSlot: true,
      }),
    ).toMatchObject({ action: "loginStart", addAsNewSlot: true });

    expect(
      harnessAuthParamsSchema.parse({
        harnessId: "claude-code",
        action: "loginSubmit",
        loginId: "login-1",
        input: "  http://127.0.0.1:4321/callback?code=abc  ",
      }),
    ).toMatchObject({
      action: "loginSubmit",
      input: "http://127.0.0.1:4321/callback?code=abc",
    });

    expect(
      harnessAuthParamsSchema.safeParse({
        harnessId: "kimi-code",
        action: "status",
        command: "evil",
      }).success,
    ).toBe(false);

    expect(
      harnessAuthParamsSchema.safeParse({
        harnessId: "kimi-code",
        action: "loginSubmit",
        loginId: "login-1",
        input: "   ",
      }).success,
    ).toBe(false);
  });

  it("strips secret fields from account metadata and validates QR / URI schemes", () => {
    const parsedAccount = harnessAuthAccountSchema.parse({
      id: "slot-1",
      label: "Work",
      email: "dev@example.com",
      authKind: "oauth",
      active: true,
      token: "must-be-stripped",
      apiKey: "sk-must-be-stripped",
    });
    expect(parsedAccount).toEqual({
      id: "slot-1",
      label: "Work",
      email: "dev@example.com",
      authKind: "oauth",
      active: true,
    });

    expect(
      harnessAuthActiveLoginSchema.safeParse({
        loginId: "l1",
        methodId: "oauth",
        primitive: "browser-oauth",
        state: "waiting",
        verificationUri: "javascript:alert(1)",
      }).success,
    ).toBe(false);

    expect(
      harnessAuthActiveLoginSchema.safeParse({
        loginId: "l2",
        methodId: "qr",
        primitive: "qr-image",
        state: "waiting",
        qrDataUrl: "data:image/svg+xml;base64,PHN2Zz4=",
      }).success,
    ).toBe(false);

    const status = harnessAuthStatusSchema.parse({
      harnessId: "doubao",
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "qr",
          label: "QR Login",
          primitive: "qr-image",
          remoteSupported: true,
        },
      ],
      activeLogin: {
        loginId: "l3",
        methodId: "qr",
        primitive: "qr-image",
        state: "waiting",
        qrDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
    });
    expect(status.activeLogin?.qrDataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("applies mutation timeout only to mutating auth actions", () => {
    for (const params of [
      { harnessId: "kimi-code", action: "loginStart", methodId: "device" },
      { harnessId: "kimi-code", action: "loginSubmit", loginId: "l1", input: "1234" },
      { harnessId: "kimi-code", action: "switchAccount", accountId: "slot-2" },
      { harnessId: "kimi-code", action: "logout" },
    ]) {
      expect(harnessInstallationRequestTimeoutMs(HARNESS_AUTH_METHOD, params)).toBe(
        HARNESS_AUTH_MUTATION_TIMEOUT_MS,
      );
    }

    for (const params of [
      { harnessId: "kimi-code", action: "status" },
      { harnessId: "kimi-code", action: "loginStatus", loginId: "l1" },
      { harnessId: "kimi-code", action: "loginCancel", loginId: "l1" },
      { harnessId: "kimi-code", action: "unknown" },
    ]) {
      expect(harnessInstallationRequestTimeoutMs(HARNESS_AUTH_METHOD, params)).toBeUndefined();
    }
  });
});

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

  it("supports optional localizations on auth methods, fields, options, and active logins", () => {
    const localizedStatus = harnessAuthStatusSchema.parse({
      harnessId: "kimi-code",
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: "api-key",
          label: "API Key",
          description: "Sign in with an API key",
          primitive: "secret-form",
          localizations: {
            "zh-CN": { label: "API 密钥", description: "使用 API 密钥登录" },
          },
          fields: [
            {
              id: "region",
              label: "Region",
              type: "select",
              localizations: { "zh-CN": { label: "区域" } },
              options: [
                {
                  value: "cn",
                  label: "China Mainland",
                  description: "Low-latency domestic endpoint",
                  localizations: {
                    "zh-CN": { label: "中国大陆", description: "低延迟国内接入点" },
                  },
                },
              ],
            },
            {
              id: "key",
              label: "Secret Key",
              type: "secret",
              placeholder: "Paste key",
              localizations: { "zh-CN": { label: "密钥" } },
              placeholderLocalizations: { en: "Paste key", "zh-CN": "粘贴密钥" },
              required: true,
            },
          ],
        },
      ],
      activeLogin: {
        loginId: "login-i18n",
        methodId: "api-key",
        primitive: "device-code",
        state: "waiting",
        instructions: "Open the link and enter the code.",
        instructionsLocalizations: {
          en: "Open the link and enter the code.",
          "zh-CN": "打开链接并输入验证码。",
        },
      },
    });

    expect(localizedStatus.methods[0]?.localizations?.["zh-CN"]?.label).toBe("API 密钥");
    expect(localizedStatus.methods[0]?.fields?.[0]?.options?.[0]?.localizations?.["zh-CN"]).toEqual(
      {
        label: "中国大陆",
        description: "低延迟国内接入点",
      },
    );
    expect(localizedStatus.methods[0]?.fields?.[1]?.placeholderLocalizations?.["zh-CN"]).toBe(
      "粘贴密钥",
    );
    expect(localizedStatus.activeLogin?.instructionsLocalizations?.["zh-CN"]).toBe(
      "打开链接并输入验证码。",
    );

    // Rejects invalid localized text (missing English fallback, oversized placeholder, unknown localization field).
    expect(
      harnessAuthActiveLoginSchema.safeParse({
        loginId: "l-bad",
        methodId: "device",
        primitive: "device-code",
        state: "waiting",
        instructionsLocalizations: { "zh-CN": "缺少英文回退" },
      }).success,
    ).toBe(false);

    expect(
      harnessAuthStatusSchema.safeParse({
        harnessId: "kimi-code",
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [
          {
            id: "api-key",
            label: "API Key",
            primitive: "secret-form",
            fields: [
              {
                id: "key",
                label: "Key",
                type: "secret",
                placeholderLocalizations: { en: "x".repeat(257) },
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      harnessAuthStatusSchema.safeParse({
        harnessId: "kimi-code",
        mode: "single-slot",
        authenticated: false,
        accounts: [],
        methods: [
          {
            id: "api-key",
            label: "API Key",
            primitive: "secret-form",
            localizations: { "zh-CN": { dangerous: true } },
          },
        ],
      }).success,
    ).toBe(false);
  });
});

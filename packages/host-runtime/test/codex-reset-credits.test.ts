import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  CODEX_RESET_CREDITS_ERROR_CODES,
} from "@codexhost/shared-contracts";
import {
  CODEX_RESET_CREDITS_FALLBACK_URL,
  CODEX_RESET_CREDITS_RPC_METHOD,
  CodexResetCreditsError,
  consumeCodexResetCredit,
} from "../src/account/codex-reset-credits.js";
import { SingleNativeCodexAccount } from "../src/account/codex-account-control.js";
import {
  OfficialRuntimeScope,
  createOwnedConnectionBackend,
} from "../src/codex-runtime/official-runtime-scope.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/official-app-server-connection.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

function encodeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function writeCodexAuthFile(
  dir: string,
  options: {
    accessToken?: string;
    refreshToken?: string;
    accountId?: string;
    email?: string | null;
  } = {},
): { accessToken: string; refreshToken: string; accountId: string } {
  const accountId = options.accountId ?? "acct-test-123";
  const accessToken =
    options.accessToken ??
    encodeJwt({
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      exp: Math.floor(Date.now() / 1000) + 3600,
      sub: "user-sub-1",
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    });
  const refreshToken = options.refreshToken ?? "rt-super-secret-refresh-token";
  const idToken =
    options.email === null
      ? encodeJwt({ sub: "user-sub-1" })
      : encodeJwt({ email: options.email ?? "user@example.com" });
  writeFileSync(
    path.join(dir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: accessToken,
        refresh_token: refreshToken,
        id_token: idToken,
        account_id: accountId,
      },
    }),
  );
  return { accessToken, refreshToken, accountId };
}

describe("consumeCodexResetCredit", () => {
  it.each(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"] as const)(
    "returns %s via the official app-server RPC without hitting HTTP fallback",
    async (outcome) => {
      const requestOfficial = vi.fn(async (): Promise<JsonObject> => ({
        id: "req-1",
        result: { outcome },
      }));
      const fetchImpl = vi.fn();
      const result = await consumeCodexResetCredit({
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        requestOfficial,
        environment: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toEqual({ outcome, via: "official-rpc" });
      expect(requestOfficial).toHaveBeenCalledWith(CODEX_RESET_CREDITS_RPC_METHOD, {
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["reset", "reset"],
    ["nothing_to_reset", "nothingToReset"],
    ["no_credit", "noCredit"],
    ["already_redeemed", "alreadyRedeemed"],
  ] as const)(
    "falls back to ChatGPT HTTP endpoint on -32601 and maps %s to %s",
    async (httpCode, expectedOutcome) => {
      const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-home-"));
      try {
        const { accessToken, accountId } = writeCodexAuthFile(codexHome);
        const requestOfficial = vi.fn(async (): Promise<JsonObject> => ({
          id: "req-2",
          error: { code: -32601, message: "Method not found" },
        }));
        const fetchImpl = vi.fn(
          async () =>
            new Response(JSON.stringify({ code: httpCode }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
        const result = await consumeCodexResetCredit({
          idempotencyKey: "22222222-2222-4222-8222-222222222222",
          requestOfficial,
          environment: { CODEX_HOME: codexHome },
          fetchImpl: fetchImpl as unknown as typeof fetch,
        });
        expect(result).toEqual({ outcome: expectedOutcome, via: "http-fallback" });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(CODEX_RESET_CREDITS_FALLBACK_URL);
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("manual");
        expect(init.body).toBe(
          JSON.stringify({ redeem_request_id: "22222222-2222-4222-8222-222222222222" }),
        );
        expect(init.headers).toMatchObject({
          Authorization: `Bearer ${accessToken}`,
          "ChatGPT-Account-Id": accountId,
          "Content-Type": "application/json",
        });
      } finally {
        rmSync(codexHome, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [401, CODEX_RESET_CREDITS_ERROR_CODES.AUTH_EXPIRED],
    [403, CODEX_RESET_CREDITS_ERROR_CODES.FORBIDDEN],
    [429, CODEX_RESET_CREDITS_ERROR_CODES.RATE_LIMITED],
    [500, CODEX_RESET_CREDITS_ERROR_CODES.NETWORK],
  ] as const)(
    "sanitizes HTTP %i errors without leaking tokens or raw response bodies",
    async (status, expectedCode) => {
      const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-err-"));
      try {
        const { accessToken, refreshToken } = writeCodexAuthFile(codexHome);
        const fetchImpl = vi.fn(
          async () =>
            new Response(`raw-secret-body Authorization: Bearer ${accessToken} ${refreshToken}`, {
              status,
            }),
        );
        const err = await consumeCodexResetCredit({
          idempotencyKey: "33333333-3333-4333-8333-333333333333",
          requestOfficial: async () => ({ id: "req-3", error: { code: -32601, message: "No" } }),
          environment: { CODEX_HOME: codexHome },
          fetchImpl: fetchImpl as unknown as typeof fetch,
        }).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(CodexResetCreditsError);
        const typed = err as CodexResetCreditsError;
        expect(typed.code).toBe(expectedCode);
        expect(typed.message).not.toContain(accessToken);
        expect(typed.message).not.toContain(refreshToken);
        expect(typed.message).not.toContain("raw-secret-body");
      } finally {
        rmSync(codexHome, { recursive: true, force: true });
      }
    },
  );

  it("maps fallback HTTP timeout to sanitized TIMEOUT error without leaking credentials", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-timeout-"));
    try {
      const { accessToken } = writeCodexAuthFile(codexHome);
      const fetchImpl = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException(`Aborted with Bearer ${accessToken}`, "AbortError"));
            });
          }),
      );
      const err = await consumeCodexResetCredit({
        idempotencyKey: "44444444-4444-4444-8444-444444444444",
        requestOfficial: async () => ({ id: "req-4", error: { code: -32601, message: "No" } }),
        environment: { CODEX_HOME: codexHome },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 25,
      }).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(CodexResetCreditsError);
      const typed = err as CodexResetCreditsError;
      expect(typed.code).toBe(CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT);
      expect(typed.message).not.toContain(accessToken);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("does not fall back to HTTP when official RPC fails with a non--32601 error", async () => {
    const fetchImpl = vi.fn();
    const err = await consumeCodexResetCredit({
      idempotencyKey: "55555555-5555-4555-8555-555555555555",
      requestOfficial: async () => ({
        id: "req-5",
        error: { code: -32000, message: "Upstream 429 rate limited Bearer secret-xyz" },
      }),
      environment: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((error: unknown) => error);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(CodexResetCreditsError);
    const typed = err as CodexResetCreditsError;
    expect(typed.code).toBe(CODEX_RESET_CREDITS_ERROR_CODES.RATE_LIMITED);
    expect(typed.message).not.toContain("secret-xyz");
  });

  it("falls back to HTTP when older codex returns -32600 unknown variant for consume", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-32600-"));
    try {
      writeCodexAuthFile(codexHome);
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "reset" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      const result = await consumeCodexResetCredit({
        idempotencyKey: "22222222-2222-4222-8222-222222222223",
        requestOfficial: async () => ({
          id: "req-32600",
          error: {
            code: -32600,
            message:
              "Invalid request: unknown variant `account/rateLimitResetCredit/consume`, expected one of ...",
          },
        }),
        environment: { CODEX_HOME: codexHome },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toEqual({ outcome: "reset", via: "http-fallback" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("does not fall back to HTTP on unrelated -32600 errors", async () => {
    const fetchImpl = vi.fn();
    const err = await consumeCodexResetCredit({
      idempotencyKey: "22222222-2222-4222-8222-222222222224",
      requestOfficial: async () => ({
        id: "req-32600-other",
        error: { code: -32600, message: "Invalid request: malformed params" },
      }),
      environment: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((error: unknown) => error);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(CodexResetCreditsError);
    expect((err as CodexResetCreditsError).code).toBe(CODEX_RESET_CREDITS_ERROR_CODES.NETWORK);
  });

  it("maps 'rate limit reset credit request timed out' to TIMEOUT instead of RATE_LIMITED", async () => {
    const err = await consumeCodexResetCredit({
      idempotencyKey: "55555555-5555-4555-8555-555555555556",
      requestOfficial: async () => ({
        id: "req-timeout-phrase",
        error: { code: -32000, message: "rate limit reset credit request timed out" },
      }),
      environment: {},
    }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(CodexResetCreditsError);
    expect((err as CodexResetCreditsError).code).toBe(CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT);
  });

  it("reports CREDENTIALS_UNAVAILABLE when fallback auth.json is absent", async () => {
    const emptyHome = mkdtempSync(path.join(tmpdir(), "codex-reset-empty-"));
    try {
      const err = await consumeCodexResetCredit({
        idempotencyKey: "66666666-6666-4666-8666-666666666666",
        requestOfficial: async () => ({ id: "req-6", error: { code: -32601, message: "No" } }),
        environment: { CODEX_HOME: emptyHome },
      }).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(CodexResetCreditsError);
      expect((err as CodexResetCreditsError).code).toBe(
        CODEX_RESET_CREDITS_ERROR_CODES.CREDENTIALS_UNAVAILABLE,
      );
      expect((err as CodexResetCreditsError).message).not.toContain(emptyHome);
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("maps fallback HTTP body-read stall after headers to TIMEOUT", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-body-timeout-"));
    try {
      writeCodexAuthFile(codexHome);
      const cancel = vi.fn(async () => undefined);
      const fetchImpl = vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            body: { cancel },
            json: () => new Promise(() => undefined),
          }) as unknown as Response,
      );
      const err = await consumeCodexResetCredit({
        idempotencyKey: "44444444-4444-4444-8444-444444444445",
        requestOfficial: async () => ({
          id: "req-body-timeout",
          error: { code: -32601, message: "No" },
        }),
        environment: { CODEX_HOME: codexHome },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        timeoutMs: 25,
      }).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(CodexResetCreditsError);
      expect((err as CodexResetCreditsError).code).toBe(CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("rejects prototype-chain response codes like 'toString' with typed NETWORK error", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-proto-"));
    try {
      writeCodexAuthFile(codexHome);
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "toString" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      const err = await consumeCodexResetCredit({
        idempotencyKey: "44444444-4444-4444-8444-444444444446",
        requestOfficial: async () => ({ id: "req-proto", error: { code: -32601, message: "No" } }),
        environment: { CODEX_HOME: codexHome },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(CodexResetCreditsError);
      expect((err as CodexResetCreditsError).code).toBe(CODEX_RESET_CREDITS_ERROR_CODES.NETWORK);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "different accountId",
      file: { accountId: "acct-stale", email: "user@example.com" },
      expectedAccount: { accountId: "acct-active", email: "user@example.com" },
    },
    {
      label: "different email",
      file: { accountId: "acct-active", email: "stale@example.com" },
      expectedAccount: { accountId: "acct-active", email: "active@example.com" },
    },
    {
      label: "placeholder 'current' accountId with different email",
      file: { accountId: "acct-stale", email: "stale@example.com" },
      expectedAccount: { accountId: "current", email: "active@example.com" },
    },
    {
      label: "missing id_token email when active email is known",
      file: { accountId: "acct-active", email: null },
      expectedAccount: { accountId: "acct-active", email: "active@example.com" },
    },
    {
      label: "signed-out active account (null)",
      file: { accountId: "acct-stale", email: "stale@example.com" },
      expectedAccount: null,
    },
    {
      label: "unverifiable placeholder 'current' with no email",
      file: { accountId: "acct-stale", email: "stale@example.com" },
      expectedAccount: { accountId: "current" },
    },
  ])(
    "rejects HTTP fallback with ACCOUNT_MISMATCH without calling fetchImpl on $label",
    async ({ file, expectedAccount }) => {
      const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-mismatch-"));
      try {
        writeCodexAuthFile(codexHome, file);
        const fetchImpl = vi.fn();
        const err = await consumeCodexResetCredit({
          idempotencyKey: "66666666-6666-4666-8666-666666666667",
          requestOfficial: async () => ({
            id: "req-mismatch",
            error: { code: -32601, message: "No" },
          }),
          environment: { CODEX_HOME: codexHome },
          expectedAccount,
          fetchImpl: fetchImpl as unknown as typeof fetch,
        }).catch((error: unknown) => error);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(err).toBeInstanceOf(CodexResetCreditsError);
        expect((err as CodexResetCreditsError).code).toBe(
          CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH,
        );
      } finally {
        rmSync(codexHome, { recursive: true, force: true });
      }
    },
  );

  it("matches case-insensitive email when active accountId is placeholder 'current'", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-reset-email-case-"));
    try {
      writeCodexAuthFile(codexHome, { accountId: "acct-real-1", email: "user@example.com" });
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "reset" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      const result = await consumeCodexResetCredit({
        idempotencyKey: "66666666-6666-4666-8666-666666666668",
        requestOfficial: async () => ({
          id: "req-email-case",
          error: { code: -32601, message: "No" },
        }),
        environment: { CODEX_HOME: codexHome },
        expectedAccount: { accountId: "current", email: "User@Example.COM" },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(result).toEqual({ outcome: "reset", via: "http-fallback" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

describe("AppServerHost codexhost/codex/reset-credits/consume", () => {
  const accountControlFor = (accountId: string) =>
    new SingleNativeCodexAccount(() => ({
      version: 2,
      currentAccountId: accountId,
      phase: "ready",
      revision: 1,
      accounts: [{ accountId, label: "user@example.com", email: "user@example.com" }],
    }));

  it("forces a fresh account/rateLimits/read after consume and returns the updated snapshot", async () => {
    const fixture = createFixture({ accountControl: accountControlFor("account-a") });
    let rateLimitsReadCount = 0;
    let consumed = false;
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method === "account/rateLimits/read") {
          rateLimitsReadCount += 1;
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: message.id,
              result: {
                rateLimits: {
                  primary: { usedPercent: consumed ? 0 : 95, windowDurationMins: 300 },
                  secondary: { usedPercent: consumed ? 0 : 60, windowDurationMins: 10_080 },
                },
                rateLimitResetCredits: {
                  availableCount: consumed ? 1 : 2,
                  credits: consumed
                    ? [{ id: "c2", status: "available", expiresAt: 2_000_000_000 }]
                    : [
                        { id: "c1", status: "available", expiresAt: 1_900_000_000 },
                        { id: "c2", status: "available", expiresAt: 2_000_000_000 },
                      ],
                },
              },
            })}\n`,
          );
        } else if (message.method === CODEX_RESET_CREDITS_RPC_METHOD) {
          consumed = true;
          fixture.official.stdout.write(
            `${JSON.stringify({ id: message.id, result: { outcome: "reset" } })}\n`,
          );
        }
      }
    });
    try {
      await fixture.ready;
      // Prime the 15s cache first so we verify consume bypasses cache via forced refresh.
      writeRequest(fixture.desktopInput, {
        id: 101,
        method: "codexhost/account/usage/inspect",
        params: { accountId: "account-a" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 101)),
      ).resolves.toMatchObject({
        id: 101,
        result: {
          accountCredits: { usedPercent: 95, resetCredits: { availableCount: 2 } },
        },
      });
      expect(rateLimitsReadCount).toBe(1);

      writeRequest(fixture.desktopInput, {
        id: 102,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "77777777-7777-4777-8777-777777777777",
          accountId: "account-a",
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 102)),
      ).resolves.toMatchObject({
        id: 102,
        result: {
          outcome: "reset",
          accountId: "account-a",
          freshness: "live",
          accountCredits: {
            usedPercent: 0,
            periodType: "five_hour",
            resetCredits: { availableCount: 1 },
          },
        },
      });
      expect(rateLimitsReadCount).toBe(2);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("rejects empty idempotencyKey with -32602 and guards concurrent requests per account", async () => {
    const fixture = createFixture({ accountControl: accountControlFor("account-a") });
    let pendingConsumeId: string | number | undefined;
    let consumeCalls = 0;
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method === CODEX_RESET_CREDITS_RPC_METHOD) {
          consumeCalls += 1;
          pendingConsumeId = message.id as string | number;
        } else if (message.method === "account/rateLimits/read") {
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: message.id,
              result: {
                rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300 } },
                rateLimitResetCredits: { availableCount: 0, credits: [] },
              },
            })}\n`,
          );
        }
      }
    });
    try {
      await fixture.ready;
      writeRequest(fixture.desktopInput, {
        id: 201,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: { idempotencyKey: "   " },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 201)),
      ).resolves.toMatchObject({
        id: 201,
        error: { code: -32602 },
      });

      writeRequest(fixture.desktopInput, {
        id: 202,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: { idempotencyKey: "88888888-8888-4888-8888-888888888888" },
      });
      await vi.waitFor(() => expect(pendingConsumeId).toBeDefined());

      writeRequest(fixture.desktopInput, {
        id: 203,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: { idempotencyKey: "99999999-9999-4999-8999-999999999999" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 203)),
      ).resolves.toMatchObject({
        id: 203,
        error: { code: CODEX_RESET_CREDITS_ERROR_CODES.CONCURRENT },
      });
      expect(consumeCalls).toBe(1);

      fixture.official.stdout.write(
        `${JSON.stringify({ id: pendingConsumeId, result: { outcome: "reset" } })}\n`,
      );
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 202)),
      ).resolves.toMatchObject({
        id: 202,
        result: { outcome: "reset" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("falls back to HTTP on -32601 inside AppServerHost and refreshes quota", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-host-fallback-"));
    writeCodexAuthFile(codexHome, { accountId: "account-a" });
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ code: "reset" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const fixture = createFixture({
      accountControl: accountControlFor("account-a"),
      environment: { ...process.env, CODEX_HOME: codexHome },
      codexResetCreditsFetch: fetchImpl as unknown as typeof fetch,
    });
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method === CODEX_RESET_CREDITS_RPC_METHOD) {
          fixture.official.stdout.write(
            `${JSON.stringify({ id: message.id, error: { code: -32601, message: "Unknown" } })}\n`,
          );
        } else if (message.method === "account/rateLimits/read") {
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: message.id,
              result: {
                rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300 } },
                rateLimitResetCredits: { availableCount: 0, credits: [] },
              },
            })}\n`,
          );
        }
      }
    });
    try {
      await fixture.ready;
      writeRequest(fixture.desktopInput, {
        id: 301,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: { idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 301)),
      ).resolves.toMatchObject({
        id: 301,
        result: {
          outcome: "reset",
          accountCredits: { usedPercent: 0, periodType: "five_hour" },
        },
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      await stopFixture(fixture);
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("rejects mismatched accountId with dedicated ACCOUNT_MISMATCH (-32048) error code", async () => {
    const fixture = createFixture({ accountControl: accountControlFor("account-a") });
    try {
      await fixture.ready;
      writeRequest(fixture.desktopInput, {
        id: 302,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          accountId: "account-b",
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 302)),
      ).resolves.toMatchObject({
        id: 302,
        error: { code: CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH },
      });
      expect(CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH).toBe(-32048);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("initializes a cold deferred official runtime on demand when running as externalOnly shared Host", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-host-extonly-"));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const closed = Promise.withResolvers<OfficialAppServerExit>();
    let startedCount = 0;
    const seenMethods: string[] = [];
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (typeof message.method !== "string") continue;
        seenMethods.push(message.method);
        if (message.method === "initialize") {
          stdout.write(
            `${JSON.stringify({
              id: message.id,
              result: { userAgent: "fake-codex", codexHome, platformFamily: "unix" },
            })}\n`,
          );
        } else if (message.method === CODEX_RESET_CREDITS_RPC_METHOD) {
          stdout.write(`${JSON.stringify({ id: message.id, result: { outcome: "reset" } })}\n`);
        } else if (message.method === "account/rateLimits/read") {
          stdout.write(
            `${JSON.stringify({
              id: message.id,
              result: {
                rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300 } },
                rateLimitResetCredits: { availableCount: 1, credits: [] },
              },
            })}\n`,
          );
        }
      }
    });
    const connection: OfficialAppServerConnection = {
      stdin,
      stdout,
      stderr,
      closed: closed.promise,
      close() {
        closed.resolve({ code: 0, signal: null });
      },
      async stopProcess() {
        closed.resolve({ code: 0, signal: null });
        return { code: 0, signal: null };
      },
    };
    const diagnosticOutput = new PassThrough();
    diagnosticOutput.resume();
    // Cold scope: start() is intentionally NOT called before the request arrives.
    const officialRuntimeScope = new OfficialRuntimeScope({
      permanentHome: codexHome,
      diagnosticOutput,
      createBackend: () => {
        startedCount += 1;
        return createOwnedConnectionBackend(async () => connection);
      },
    });
    const fixture = createFixture({
      externalOnly: true,
      officialRuntimeScope,
      accountControl: accountControlFor("account-a"),
    });
    try {
      expect(officialRuntimeScope.gate.phase).toBe("unavailable");
      writeRequest(fixture.desktopInput, {
        id: 401,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          accountId: "account-a",
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 401)),
      ).resolves.toMatchObject({
        id: 401,
        result: {
          outcome: "reset",
          accountId: "account-a",
          freshness: "live",
          accountCredits: {
            usedPercent: 0,
            periodType: "five_hour",
            resetCredits: { availableCount: 1 },
          },
        },
      });
      expect(startedCount).toBe(1);
      expect(seenMethods).toContain("initialize");
      expect(seenMethods).toContain(CODEX_RESET_CREDITS_RPC_METHOD);
      expect(seenMethods).toContain("account/rateLimits/read");
    } finally {
      await stopFixture(fixture);
      await officialRuntimeScope.close();
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("rejects AppServerHost HTTP fallback with ACCOUNT_MISMATCH when auth.json belongs to another account", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-host-stale-auth-"));
    writeCodexAuthFile(codexHome, { accountId: "acct-stale-disk", email: "stale@example.com" });
    const fetchImpl = vi.fn();
    const accountControl = new SingleNativeCodexAccount(
      () => ({
        version: 2,
        currentAccountId: "current",
        phase: "ready",
        revision: 1,
        accounts: [
          { accountId: "current", label: "active@example.com", email: "active@example.com" },
        ],
      }),
      async () => ({
        version: 2,
        currentAccountId: "current",
        phase: "ready",
        revision: 2,
        accounts: [
          { accountId: "current", label: "active@example.com", email: "active@example.com" },
        ],
      }),
    );
    const fixture = createFixture({
      accountControl,
      environment: { ...process.env, CODEX_HOME: codexHome },
      codexResetCreditsFetch: fetchImpl as unknown as typeof fetch,
    });
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method === CODEX_RESET_CREDITS_RPC_METHOD) {
          fixture.official.stdout.write(
            `${JSON.stringify({ id: message.id, error: { code: -32601, message: "Unknown" } })}\n`,
          );
        }
      }
    });
    try {
      await fixture.ready;
      writeRequest(fixture.desktopInput, {
        id: 402,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          accountId: "current",
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 402)),
      ).resolves.toMatchObject({
        id: 402,
        error: { code: CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("shares the per-account in-flight redemption lock across AppServerHost instances on one OfficialRuntimeScope", async () => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "codex-host-shared-lock-"));
    const backendClosed = Promise.withResolvers<OfficialAppServerExit>();
    const connections = new Set<OfficialAppServerConnection>();
    let pendingConsume: { id: string | number; stdout: PassThrough } | undefined;
    let consumeCalls = 0;
    const diagnosticOutput = new PassThrough();
    diagnosticOutput.resume();
    const officialRuntimeScope = new OfficialRuntimeScope({
      permanentHome: codexHome,
      diagnosticOutput,
      createBackend: (): OwnedOfficialBackend => ({
        closed: backendClosed.promise,
        async start() {},
        async connect() {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const closed = Promise.withResolvers<OfficialAppServerExit>();
          stdin.on("data", (chunk: Buffer) => {
            for (const line of chunk.toString("utf8").split("\n")) {
              if (!line) continue;
              const message = JSON.parse(line) as JsonObject;
              if (message.method === "initialize") {
                stdout.write(
                  `${JSON.stringify({
                    id: message.id,
                    result: { userAgent: "fake-codex", codexHome, platformFamily: "unix" },
                  })}\n`,
                );
              } else if (message.method === CODEX_RESET_CREDITS_RPC_METHOD) {
                consumeCalls += 1;
                pendingConsume = { id: message.id as string | number, stdout };
              } else if (message.method === "account/rateLimits/read") {
                stdout.write(
                  `${JSON.stringify({
                    id: message.id,
                    result: {
                      rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300 } },
                      rateLimitResetCredits: { availableCount: 1, credits: [] },
                    },
                  })}\n`,
                );
              }
            }
          });
          const connection: OfficialAppServerConnection = {
            stdin,
            stdout,
            stderr,
            closed: closed.promise,
            close() {
              stdin.end();
              stdout.end();
              stderr.end();
              closed.resolve({ code: 0, signal: null });
              connections.delete(connection);
            },
          };
          connections.add(connection);
          return connection;
        },
        async stop() {
          for (const connection of [...connections]) connection.close();
          backendClosed.resolve({ code: 0, signal: null });
        },
      }),
    });
    const accountControl = accountControlFor("account-a");
    const webHost = createFixture({
      externalOnly: true,
      officialRuntimeScope,
      accountControl,
    });
    const desktopHost = createFixture({
      officialRuntimeScope,
      accountControl,
    });
    try {
      await desktopHost.ready;
      writeRequest(webHost.desktopInput, {
        id: 501,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          accountId: "account-a",
        },
      });
      await vi.waitFor(() => expect(pendingConsume).toBeDefined());

      // Concurrent click from the Desktop AppServerHost must be rejected by the shared lock.
      writeRequest(desktopHost.desktopInput, {
        id: 502,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "ffffffff-ffff-4fff-8fff-ffffffffffff",
          accountId: "account-a",
        },
      });
      await expect(
        desktopHost.collector.waitFor((message) => requestId(message, 502)),
      ).resolves.toMatchObject({
        id: 502,
        error: { code: CODEX_RESET_CREDITS_ERROR_CODES.CONCURRENT },
      });
      expect(consumeCalls).toBe(1);

      pendingConsume!.stdout.write(
        `${JSON.stringify({ id: pendingConsume!.id, result: { outcome: "reset" } })}\n`,
      );
      await expect(
        webHost.collector.waitFor((message) => requestId(message, 501)),
      ).resolves.toMatchObject({
        id: 501,
        result: { outcome: "reset", accountId: "account-a", freshness: "live" },
      });

      // After release, the Desktop Host can acquire the shared lock.
      pendingConsume = undefined;
      writeRequest(desktopHost.desktopInput, {
        id: 503,
        method: CODEX_RESET_CREDITS_CONSUME_METHOD,
        params: {
          idempotencyKey: "12345678-1234-4123-8123-1234567890ab",
          accountId: "account-a",
        },
      });
      await vi.waitFor(() => expect(pendingConsume).toBeDefined());
      pendingConsume!.stdout.write(
        `${JSON.stringify({ id: pendingConsume!.id, result: { outcome: "nothingToReset" } })}\n`,
      );
      await expect(
        desktopHost.collector.waitFor((message) => requestId(message, 503)),
      ).resolves.toMatchObject({
        id: 503,
        result: { outcome: "nothingToReset", accountId: "account-a", freshness: "live" },
      });
      expect(consumeCalls).toBe(2);
    } finally {
      await stopFixture(webHost);
      await stopFixture(desktopHost);
      await officialRuntimeScope.close();
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

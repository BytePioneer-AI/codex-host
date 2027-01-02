import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";

import { GROK_BOT_PKCE_METHOD_ID, GrokBotAdapter } from "@codexhost/adapter-grok-bot";
import {
  MUSE_BROWSER_METHOD_ID,
  MUSE_COOKIE_METHOD_ID,
  MuseAppAdapter,
} from "@codexhost/adapter-muse-app";
import { OpenCodeAdapter } from "@codexhost/adapter-opencode";
import { PiAdapter } from "@codexhost/adapter-pi";
import { authErrorFields, SanitizedAuthError } from "@codexhost/harness-adapter";
import {
  HARNESS_AUTH_METHOD,
  harnessIdSchema,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  AuthErrorReporter,
  sanitizeAuthErrorMessage,
  sanitizeAuthErrorText,
} from "../src/account/auth-error-sanitize.js";
import { formatHostDiagnostic } from "../src/host-diagnostic.js";
import { createFixture, stopFixture } from "./app-server-host-fixture.js";

const hint = "Settings → General → Network Proxy";

it.each([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "UND_ERR_PRX_TLS",
])("recognizes a nested %s even without a fetch wrapper", (code) => {
  const cause = Object.assign(new Error("connection failed"), { code });
  const message = sanitizeAuthErrorText(new Error("Verification failed", { cause }));
  expect(message).toContain(code);
  expect(message).toContain(hint);
  expect(message).toContain("设置 → 通用设置 → 网络代理");
  expect(sanitizeAuthErrorText(message)).toBe(message);
});

it("bounds cyclic aggregate causes, keeps distinct endpoints and redacts every level", () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED"), {
    code: "ECONNREFUSED",
    syscall: "connect",
    errno: -111,
    address: "::1",
    port: 8080,
  });
  const cause = new AggregateError([
    refused,
    refused,
    { code: "ENOTFOUND", hostname: "api.example" },
  ]);
  const error = new TypeError("fetch failed", { cause });
  cause.errors.push(
    error,
    new Error(
      "raw sentinel-input\nCookie: sid=sentinel-one; foo=sentinel-two\nAuthorization: Bearer sentinel-three",
    ),
  );
  const message = sanitizeAuthErrorMessage(error, {
    harnessId: "pi",
    action: "loginSubmit",
    loginId: "id",
    input: "sentinel-input",
  });
  expect(message.match(/ECONNREFUSED/gu)).toHaveLength(1);
  for (const value of ["::1", "8080", "-111", "ENOTFOUND", "api.example", hint]) {
    expect(message).toContain(value);
  }
  expect(message).not.toContain("sentinel");
  expect(sanitizeAuthErrorText(new Error("HTTP 403: complete 2FA"))).toBe("HTTP 403: complete 2FA");
});

it("redacts token paths, proxy userinfo, cookie fields and unlabelled submitted values", () => {
  const message = sanitizeAuthErrorText(
    [
      "Failed to fetch https://sentinel-user:sentinel-password@auth.example/token/sentinel-path?opaque=sentinel-query",
      "via sentinel-user:sentinel-password@proxy.example:8000",
      'credentials {"sessionToken":"sentinel-token","cookieHeader":"a=sentinel-a; b=sentinel-b"}',
      "Set-Cookie: sid=sentinel-id; Path=/",
      "anonymous sentinel-value",
    ].join("\n"),
    { extraSecrets: ["sentinel-value"] },
  );
  expect(message).toContain("auth.example");
  expect(message).not.toContain("sentinel");
});

it("keeps the cause and hint when a verbose wrapper would exceed the display budget", () => {
  const error = new Error("x".repeat(5000), { cause: new Error("connect ETIMEDOUT") });
  const message = sanitizeAuthErrorText(error);
  expect(message.length).toBeLessThanOrEqual(512);
  expect(message).toContain("ETIMEDOUT");
  expect(message).toContain(hint);
});

function readFailures(fixture: ReturnType<typeof createFixture>) {
  const text: string = fixture.diagnosticOutput.read()?.toString() ?? "";
  expect(text).not.toContain("sentinel");
  return text
    .split("\n")
    .filter((line: string) => line.includes("Harness auth failed: "))
    .map((line: string) => JSON.parse(line.split("Harness auth failed: ")[1]!));
}

it("writes a structured Host diagnostic with the redacted effective proxy and no submitted secrets", async () => {
  const fixture = createFixture({
    environment: {
      HTTPS_PROXY:
        "http://sentinel-user:sentinel-pass@proxy.example:7890/sentinel-path?key=sentinel-param",
    },
  });
  try {
    await fixture.ready;
    Object.assign(fixture.adapter, {
      auth: {
        handle: async () => {
          const cause = Object.assign(new Error("Proxy protocol mismatch sentinel-form"), {
            code: "EPROTO",
            hostname: "auth.example",
            port: 443,
            syscall: "connect",
            url: "https://sentinel-me:sentinel-url@auth.example/api/check?opaque=sentinel-param#sentinel-hash",
            headers: { authorization: "sentinel-header" },
            cause: new Error(
              "x".repeat(5000) +
                '{"Cookie":"a=sentinel-a; b=sentinel-b","Authorization":"Basic sentinel-auth"}',
            ),
          });
          throw new TypeError("fetch failed", { cause });
        },
      },
    });
    const reply = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
      harnessId: "pi",
      action: "loginStart",
      methodId: "key",
      secrets: { apiKey: "sentinel-form" },
    });
    expect(reply).toMatchObject({ error: { message: expect.stringContaining("EPROTO") } });
    expect(JSON.stringify(reply)).not.toContain("sentinel");
    const entries = readFailures(fixture);
    expect(entries).toMatchObject([
      {
        harnessId: "pi",
        action: "loginStart",
        methodId: "key",
        target: "https://auth.example/api/check",
        effectiveProxySource: "env",
        effectiveProxyUrl: "http://proxy.example:7890",
      },
    ]);
    const chain = JSON.stringify(entries[0].chain);
    for (const detail of ["fetch failed", "EPROTO", "Proxy protocol mismatch", "connect", "443"]) {
      expect(chain).toContain(detail);
    }
  } finally {
    await stopFixture(fixture);
  }
});

it.each([
  ["muse-app", MUSE_BROWSER_METHOD_ID, "/api/auth/check"],
  ["grok-bot", GROK_BOT_PKCE_METHOD_ID, "/auth/poll"],
] as const)(
  "reports a persistent %s network failure once, before the login timeout",
  async (harnessId, methodId, path) => {
    const origin = "https://login.example";
    let closed = false;
    let verifier: string | null = null;
    const addresses = Array.from({ length: 12 }, (_, i) => `192.0.2.${i + 1}`);
    const failFetch = async (url: string) => {
      verifier = new URL(url).searchParams.get("verifier");
      const cause = Object.assign(
        new Error(`connect timed out ${verifier ?? "sentinel-session"} ${url}`),
        {
          code: "UND_ERR_CONNECT_TIMEOUT",
          cause: new AggregateError(
            addresses.map((address) => ({
              code: "ECONNREFUSED",
              address,
              port: 443,
              syscall: "connect",
            })),
          ),
        },
      );
      throw new TypeError("fetch failed", { cause });
    };
    const adapter =
      harnessId === "muse-app"
        ? new MuseAppAdapter({
            baseUrl: origin,
            localBrowserDiscovery: false,
            browserPollIntervalMs: 10,
            launchBrowserSession: async () => ({
              cookies: async () => ({ hatch_sess: "sentinel-session" }),
              close: async () => {
                closed = true;
              },
            }),
            fetch: failFetch,
          })
        : new GrokBotAdapter({
            apiBaseUrl: origin,
            desktopAppDataDir: "/nonexistent/fixture",
            authOptions: { pollInitialDelayMs: 5, pollMaxDelayMs: 10 },
            fetchImpl: (url) => failFetch(String(url)),
          });
    const fixture = createFixture({ additionalAdapters: new Map([[harnessId, adapter]]) });
    try {
      await fixture.ready;
      const started = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
        harnessId,
        action: "loginStart",
        methodId,
        addAsNewSlot: true,
      });
      if ("error" in started) throw new Error(started.error.message);
      const loginId = (started.result as HarnessAuthStatus).activeLogin!.loginId;
      const poll = { harnessId, action: "loginStatus" as const, loginId };
      await vi.waitFor(
        async () => {
          const status = await adapter.auth.handle(poll);
          expect(status.activeLogin?.state).toBe("failed");
          expect(status.activeLogin?.error).toContain("UND_ERR_CONNECT_TIMEOUT");
          expect(status.activeLogin?.error).toContain(hint);
        },
        { timeout: 3500 },
      );
      if (harnessId === "muse-app") expect(closed).toBe(true);
      const reply = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, poll);
      if ("error" in reply) throw new Error(reply.error.message);
      expect(reply.result).toMatchObject({
        authenticated: false,
        activeLogin: { state: "failed", error: expect.stringContaining(hint) },
      });
      await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, poll);
      const logs = readFailures(fixture);
      expect(logs).toMatchObject([
        {
          harnessId,
          action: "loginStatus",
          methodId,
          target: origin + path,
          effectiveProxySource: "direct",
        },
      ]);
      expect(JSON.stringify(logs[0].chain)).toContain("UND_ERR_CONNECT_TIMEOUT");
      for (const address of addresses) {
        expect(logs[0].chain).toContain(
          `code=ECONNREFUSED syscall=connect address=${address} port=443`,
        );
      }
      expect(reply.result).not.toHaveProperty("authDiagnostic");
      expect((reply.result as HarnessAuthStatus).activeLogin!.error!.length).toBeLessThanOrEqual(
        512,
      );
      const output = JSON.stringify([(reply.result as HarnessAuthStatus).activeLogin?.error, logs]);
      expect(output).not.toMatch(/sentinel|verifier=|uuid=/u);
      if (verifier) expect(output).not.toContain(verifier);
    } finally {
      await stopFixture(fixture);
    }
  },
);

it("keeps OAuth IDs and string delimiters in the formatted diagnostic JSON", () => {
  const logs: string[] = [];
  const reporter = new AuthErrorReporter({
    environment: {},
    diagnose: (line) => logs.push(formatHostDiagnostic(line)),
  });
  const raw = JSON.stringify({ error: 'providerApiKey="SYNTHETIC_SECRET"' });
  reporter.failure(new Error("auth=sentinel-auth", { cause: new Error(raw) }), {
    harnessId: harnessIdSchema.parse("pi"),
    action: "loginStart",
    methodId: "oauth:anthropic",
  });
  expect(logs[0]).not.toContain("SYNTHETIC_SECRET");
  expect(JSON.parse(logs[0]!.split("Harness auth failed: ")[1]!)).toMatchObject({
    methodId: "oauth:anthropic",
    chain: ["auth=[redacted]", JSON.stringify({ error: 'providerApiKey="[redacted]"' })],
  });
});

it.each([
  ["HTTP 403", { status: 403 }],
  ["UND_ERR_RESPONSE", { code: "UND_ERR_RESPONSE" }],
] as const)("retains %s from the truncated middle of a forwarded cause", (marker, metadata) => {
  const cause = Object.assign(
    new Error("a".repeat(600) + ` ${marker} ` + "b".repeat(3000)),
    metadata,
  );
  const failure = new SanitizedAuthError(
    new TypeError("fetch failed " + "q".repeat(3000), { cause }),
  );
  const logs: string[] = [];
  const reporter = new AuthErrorReporter({
    environment: {},
    diagnose: (line) => logs.push(formatHostDiagnostic(line)),
  });
  const harnessId = harnessIdSchema.parse("pi");
  const fields = JSON.parse(JSON.stringify(authErrorFields(failure)));
  const status = reporter.status(
    { harnessId, mode: "coexistence", authenticated: false, methods: [], accounts: [], ...fields },
    { harnessId, action: "status" },
  );
  expect(failure.message).not.toContain(hint);
  expect(status.error).not.toContain(hint);
  expect(JSON.parse(logs[0]!.split("Harness auth failed: ")[1]!).chain).toContainEqual(
    expect.stringContaining(marker),
  );
});

it("deduplicates sanitized status errors per harness until recovery", () => {
  const logs: string[] = [];
  const reporter = new AuthErrorReporter({
    environment: {},
    diagnose: (message) => logs.push(message),
  });
  function poll(id: string, error?: string) {
    const harnessId = harnessIdSchema.parse(id);
    reporter.status(
      { harnessId, mode: "coexistence", authenticated: false, methods: [], accounts: [], error },
      { harnessId, action: "status" },
    );
  }
  poll("pi", "failure token=sentinel-one");
  poll("opencode", "failure token=sentinel-two");
  poll("pi", "failure token=sentinel-two");
  poll("pi", "changed");
  poll("pi", "changed");
  poll("pi");
  poll("pi", "changed");
  expect(logs).toHaveLength(4);
  expect(logs.join(" ")).not.toContain("sentinel");
});

it("reports a waiting login's top-level status error once until it clears", () => {
  const logs: string[] = [];
  const reporter = new AuthErrorReporter({ environment: {}, diagnose: (line) => logs.push(line) });
  const harnessId = harnessIdSchema.parse("pi");
  const activeLogin = {
    loginId: "pending",
    state: "waiting",
    primitive: "browser-oauth",
    methodId: "oauth:anthropic",
  } as const;
  for (const [index, error] of ["unavailable", "unavailable", undefined, "unavailable"].entries()) {
    const result = reporter.status(
      {
        harnessId,
        mode: "coexistence",
        authenticated: false,
        methods: [],
        accounts: [],
        activeLogin,
        error,
      },
      index % 2 === 0
        ? { harnessId, action: "status" }
        : { harnessId, action: "loginStatus", loginId: activeLogin.loginId },
    );
    expect(result.error).toBe(error);
  }
  expect(logs).toHaveLength(2);
});

it("logs all addresses of a rejected Muse cookie verification without nested cookie values", async () => {
  const addresses = Array.from({ length: 10 }, (_, i) => `198.51.100.${i + 1}`);
  const adapter = new MuseAppAdapter({
    localBrowserDiscovery: false,
    fetch: async () => {
      throw new TypeError("fetch failed", {
        cause: new AggregateError([
          new Error("hatch_sess=sentinel-one hatch_gw=sentinel-two hatch_vml=sentinel-three"),
          new Error('{"hatch_sess":"sentinel-four"}'),
          new Error('["cookie","custom=sentinel-five"]'),
          new Error('{"value":"sentinel-six","name":"custom"} ["hatch_gw","sentinel-seven"]'),
          ...addresses.map((address) => ({
            code: "ECONNREFUSED",
            address,
            port: 443,
            syscall: "connect",
          })),
        ]),
      });
    },
  });
  const fixture = createFixture({ additionalAdapters: new Map([["muse-app", adapter]]) });
  try {
    await fixture.ready;
    const reply = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
      harnessId: "muse-app",
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sentinel-different" },
    });
    if (!("error" in reply)) throw new Error("expected verification failure");
    expect(reply.error.message.length).toBeLessThanOrEqual(512);
    expect(reply.error.message).not.toContain("sentinel");
    const [log] = readFailures(fixture);
    expect(log.target).toBe("https://muse.ai/api/auth/check");
    for (const address of addresses)
      expect(log.chain).toContain(`code=ECONNREFUSED syscall=connect address=${address} port=443`);
  } finally {
    await stopFixture(fixture);
  }
});

function piWithDelayedRejection(root: string) {
  const command = path.join(root, "cli.js");
  writeFileSync(command, "");
  const core = path.join(root, "dist/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
  );
  writeFileSync(
    path.join(core, "auth-storage.js"),
    "export class FileAuthStorageBackend {} export const AuthStorage = {fromStorage: x => x};",
  );
  writeFileSync(
    path.join(core, "model-runtime.js"),
    `export const ModelRuntime = { create: () => ({
    getProviders: () => [],
    async login(id, type, interaction) {
      const code = await interaction.prompt({ type:"manual_code", message:"Enter code" });
      await new Promise(resolve => setTimeout(resolve, 1700));
      throw new Error("Rejected " + code);
    }
  }) };`,
  );
  return new PiAdapter({ command, environment: { PI_CODING_AGENT_DIR: root } });
}

function openCodeWithRejectedForm(root: string) {
  const windows = process.platform === "win32";
  const command = path.join(root, windows ? "cli.cmd" : "cli");
  writeFileSync(
    command,
    windows ? "@echo opencode v2.0.0\r\n" : "#!/bin/sh\necho opencode v2.0.0\n",
    { mode: 0o700 },
  );
  let submitted: string;
  const client = {
    plugin: {
      list: async () => ({
        data: ["agent", "policy", "provider"].map((name) => ({
          id: "opencode.config." + name,
          state: { status: "active" },
        })),
      }),
    },
    integration: {
      list: async () => ({ data: [] }),
      oauth: {
        connect: async ({ answer }: { answer: { tenant: string } }) => {
          submitted = answer.tenant;
          return { data: { attemptID: "attempt", mode: "auto" } };
        },
        status: async () => ({ data: { status: "failed", message: `Rejected ${submitted}` } }),
      },
    },
  };
  return new OpenCodeAdapter(
    { command },
    {
      createConnection: vi.fn(),
      createTransport: vi.fn(),
      randomUUID: vi.fn(),
      createV2AuthConnection: () => ({
        close: async () => undefined,
        client: vi.fn().mockResolvedValue(client),
      }),
    },
  );
}

it.each([
  ["pi", "oauth:anthropic", piWithDelayedRejection],
  ["opencode", "oauth:anthropic:browser", openCodeWithRejectedForm],
] as const)(
  "redacts earlier %s OAuth inputs in loginStatus RPC and Host logs",
  async (id, methodId, createAdapter) => {
    const root = mkdtempSync(path.join(tmpdir(), "oauth-test-"));
    const harnessId = harnessIdSchema.parse(id);
    const adapter = createAdapter(root);
    const fixture = createFixture({
      mappingStoreDirectory: root,
      additionalAdapters: new Map([[id, adapter]]),
    });
    try {
      await fixture.ready;
      const started = await adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId,
        secrets: { tenant: "sentinel-form" },
      });
      expect(started.activeLogin?.state).toBe("waiting");
      const loginId = started.activeLogin!.loginId;
      if (harnessId === "pi") {
        const submitted = await adapter.auth.handle({
          harnessId,
          action: "loginSubmit",
          loginId,
          input: "sentinel-code",
        });
        expect(submitted.activeLogin?.state).toBe("waiting");
      }
      const reply = await vi.waitUntil(async () => {
        const response = await fixture.host.handleConsoleRequest(HARNESS_AUTH_METHOD, {
          harnessId,
          action: "loginStatus",
          loginId,
        });
        if (
          "error" in response ||
          (response.result as HarnessAuthStatus).activeLogin?.state !== "waiting"
        )
          return response;
      });
      expect(JSON.stringify(reply)).not.toContain("sentinel");
      expect(reply).toMatchObject({
        result: { activeLogin: { state: "failed", error: "Rejected [redacted]" } },
      });
      expect(readFailures(fixture)).toMatchObject([
        { methodId, action: "loginStatus", chain: ["Rejected [redacted]"] },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  },
);

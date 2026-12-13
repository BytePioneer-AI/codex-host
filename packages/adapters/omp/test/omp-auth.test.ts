import { describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import { OmpAdapter, type OmpTurnTransport } from "../src/omp-adapter.js";
import {
  OmpAuthController,
  defaultRunCommand,
  parseSanitizedOmpExport,
  type OmpAuthCommandInput,
} from "../src/omp-auth.js";

describe("OMP auth sanitization & stdin import", () => {
  it("strips all secret fields when projecting omp auth export JSON", () => {
    const exported = JSON.stringify({
      version: 1,
      credentials: [
        {
          provider: "anthropic",
          credential: { type: "api_key", key: "sk-ant-super-secret-value" },
        },
        {
          provider: "openai",
          credential: {
            type: "oauth",
            access: "eyJhbGciOiJSUzI1NiJ9.secret",
            refresh: "rt_super_secret",
            email: "dev@example.com",
          },
        },
      ],
    });
    const accounts = parseSanitizedOmpExport(exported);
    expect(accounts).toEqual([
      {
        id: "omp:anthropic",
        label: "anthropic",
        provider: "anthropic",
        authKind: "api-key",
        active: true,
        switchable: false,
        removable: false,
      },
      {
        id: "omp:openai",
        label: "openai (dev@example.com)",
        email: "dev@example.com",
        provider: "openai",
        authKind: "oauth",
        active: true,
        switchable: false,
        removable: false,
      },
    ]);
    const serialized = JSON.stringify(accounts);
    expect(serialized).not.toContain("sk-ant-super-secret-value");
    expect(serialized).not.toContain("eyJhbGciOiJSUzI1NiJ9");
    expect(serialized).not.toContain("rt_super_secret");
  });

  it("imports API keys strictly over stdin JSON pipe, never in argv, and invalidates inspection cache", async () => {
    const calls: OmpAuthCommandInput[] = [];
    const stored: Array<{ provider: string; credential: { type: string; key: string } }> = [];
    let inspectCalls = 0;

    const fakeTransport: OmpTurnTransport = {
      state: {
        sessionId: "omp-1",
        sessionFile: "/tmp/omp-1.jsonl",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
        thinkingLevel: null,
        contextUsage: null,
        availableThinkingLevels: null,
      },
      speedAvailable: false,
      start: async () => undefined,
      getAvailableModels: async () => [
        { provider: "anthropic", id: "claude-sonnet-4-5", reasoning: true },
      ],
      getAvailableThinkingLevels: async () => null,
      getEntries: async () => ({ entries: [], leafId: null }),
      getSubagentMessages: async () => ({
        sessionFile: "/tmp/sub.jsonl",
        fromByte: 0,
        nextByte: 0,
        reset: false,
        entries: [],
      }),
      getSessionUsage: async () => null,
      fork: async () => fakeTransport.state,
      verifySessionCwd: async () => undefined,
      selectModel: async () => fakeTransport.state,
      selectSpeed: async () => fakeTransport.state,
      selectThinkingOption: async () => fakeTransport.state,
      compact: async () => ({ summary: "", tokensBefore: 0 }),
      runTurn: async () => ({
        status: "completed",
        sessionFile: "/tmp/omp-1.jsonl",
        entryId: null,
        usage: null,
      }),
      steer: async () => undefined,
      respondToInteraction: async () => undefined,
      abort: async () => undefined,
      close: async () => undefined,
    };

    const adapter = new OmpAdapter(
      {
        environment: { PATH: "" },
        authDependencies: {
          resolveCommand: () => "/usr/local/bin/omp",
          runCommand: async (input) => {
            calls.push(input);
            if (input.args[0] === "auth" && input.args[1] === "import" && input.args[2] === "-") {
              const payload = JSON.parse(input.stdin ?? "{}") as {
                version: number;
                credentials: Array<{ provider: string; credential: { type: string; key: string } }>;
              };
              stored.push(...payload.credentials);
              return { exitCode: 0, stdout: "Imported 1 credential(s).\n", stderr: "" };
            }
            if (input.args[0] === "auth" && input.args[1] === "export") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ version: 1, credentials: stored }),
                stderr: "",
              };
            }
            return { exitCode: 1, stdout: "", stderr: "unexpected" };
          },
        },
      },
      {
        createTransport: () => {
          inspectCalls += 1;
          return fakeTransport;
        },
        listModels: async () => ({ kind: "unanswered" }),
      },
    );

    try {
      // Warm inspection cache.
      const firstInspect = await adapter.inspect({ cwd: process.cwd() });
      expect(firstInspect.status).toBe("ready");
      expect(inspectCalls).toBe(1);
      await adapter.inspect({ cwd: process.cwd() });
      expect(inspectCalls).toBe(1);

      // Import custom provider API key via stdin.
      const secretKey = "sk-deepseek-secret-never-in-argv";
      const status = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "omp",
          action: "loginStart",
          methodId: "omp-api-key",
          options: { provider: "custom", customProvider: "deepseek" },
          secrets: { apiKey: secretKey },
        }),
      );

      expect(status.mode).toBe("coexistence");
      expect(status.authenticated).toBe(true);
      expect(status.accounts).toEqual([
        {
          id: "omp:deepseek",
          label: "deepseek",
          provider: "deepseek",
          authKind: "api-key",
          active: true,
          switchable: false,
          removable: false,
        },
      ]);
      expect(JSON.stringify(status)).not.toContain(secretKey);

      const importCall = calls.find((c) => c.args[1] === "import");
      expect(importCall?.args).toEqual(["auth", "import", "-"]);
      expect(importCall?.args.join(" ")).not.toContain(secretKey);
      expect(JSON.parse(importCall?.stdin ?? "{}")).toEqual({
        version: 1,
        credentials: [
          {
            provider: "deepseek",
            credential: { type: "api_key", key: secretKey },
          },
        ],
      });

      // Cache must have been cleared by the auth import.
      await adapter.inspect({ cwd: process.cwd() });
      expect(inspectCalls).toBe(2);

      await expect(
        adapter.auth.handle({
          harnessId: "omp",
          action: "switchAccount",
          accountId: "omp:deepseek",
        }),
      ).rejects.toThrow(/concurrent Provider credentials/i);
    } finally {
      vi.restoreAllMocks();
      await adapter.close();
    }
  });

  it("redacts secrets if omp auth import fails", async () => {
    const secret = "sk-ant-never-leak-in-error";
    const adapter = new OmpAdapter({
      environment: { PATH: "" },
      authDependencies: {
        resolveCommand: () => "/usr/local/bin/omp",
        runCommand: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: `Failed to parse key ${secret}`,
        }),
      },
    });
    try {
      await expect(
        adapter.auth.handle({
          harnessId: "omp",
          action: "loginStart",
          methodId: "omp-api-key",
          options: { provider: "anthropic" },
          secrets: { apiKey: secret },
        }),
      ).rejects.not.toThrow(secret);
    } finally {
      await adapter.close();
    }
  });

  it("caps exported accounts at 64, clamps field lengths, escalates command timeout to SIGKILL, and kills in-flight children on dispose()", async () => {
    const credentials = Array.from({ length: 80 }, (_, index) => ({
      provider: `${"p".repeat(180)}-${index}`,
      credential: {
        type: "oauth",
        email: `${"u".repeat(340)}@example.com`,
      },
    }));
    const accounts = parseSanitizedOmpExport(JSON.stringify({ version: 1, credentials }));
    expect(accounts).toHaveLength(64);
    for (const account of accounts) {
      expect(account.id.length).toBeLessThanOrEqual(256);
      expect(account.label.length).toBeLessThanOrEqual(320);
      expect((account.provider ?? "").length).toBeLessThanOrEqual(128);
      expect((account.email ?? "").length).toBeLessThanOrEqual(320);
    }
    expect(() =>
      harnessAuthStatusSchema.parse({
        harnessId: "omp",
        mode: "coexistence",
        authenticated: true,
        activeAccountId: accounts[0]!.id,
        accounts,
        methods: [],
      }),
    ).not.toThrow();

    // defaultRunCommand escalates SIGTERM -> SIGKILL for a child that ignores SIGTERM.
    const ignoreTermScript = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
    await expect(
      defaultRunCommand({
        command: process.execPath,
        args: ["-e", ignoreTermScript],
        environment: process.env,
        timeoutMs: 60,
        killGraceMs: 40,
      }),
    ).rejects.toThrow(/timed out/i);

    // dispose() aborts and terminates in-flight child spawned by OmpAuthController.
    const auth = new OmpAuthController({
      environment: process.env,
      onAuthChanged: () => undefined,
      dependencies: {
        resolveCommand: () => process.execPath,
        runCommand: (input) =>
          defaultRunCommand({
            ...input,
            args: ["-e", "setInterval(() => {}, 1000);"],
            timeoutMs: 30_000,
            killGraceMs: 40,
          }),
      },
    });
    const statusPromise = auth.handle({ harnessId: "omp", action: "status" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    auth.dispose();
    const resolved = await statusPromise;
    expect(resolved.authenticated).toBe(false);
  });
});

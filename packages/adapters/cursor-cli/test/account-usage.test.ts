import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { fetchCursorAccount, projectCursorAccountUsage } from "../src/account-usage.js";
import { readCursorAccessToken, type CommandResult } from "../src/cursor-credentials.js";

describe("Cursor account usage", () => {
  it("projects native Auto and API percentages without deriving spend", () => {
    expect(
      projectCursorAccountUsage(
        {
          billingCycleEnd: Date.parse("2026-10-01T00:00:00.000Z"),
          planUsage: { autoPercentUsed: 20, apiPercentUsed: 35 },
        },
        { email: "cursor@example.com" },
        { planInfo: { planName: "Pro" } },
      ),
    ).toEqual({
      email: "cursor@example.com",
      plan: "Pro",
      credits: {
        usedPercent: 20,
        label: "Auto · monthly",
        scope: { id: "auto", label: "Auto" },
        periodType: "monthly",
        resetsAt: "2026-10-01T00:00:00.000Z",
        productUsage: [
          {
            product: "API · monthly",
            periodType: "monthly",
            scope: { id: "api", label: "API" },
            usagePercent: 35,
            resetsAt: "2026-10-01T00:00:00.000Z",
          },
        ],
      },
    });
    expect(projectCursorAccountUsage({ planUsage: { spend: 5, limit: 10 } }, {}, {})).toBeNull();
  });

  it("queries only the native Cursor dashboard with the supplied OAuth token", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ Authorization: "Bearer native-token" });
      return new Response(
        JSON.stringify(
          url.endsWith("GetCurrentPeriodUsage")
            ? { planUsage: { autoPercentUsed: 12 } }
            : url.endsWith("GetMe")
              ? { email: "cursor@example.com" }
              : { planInfo: { planName: "Business" } },
        ),
        { status: 200 },
      );
    });
    await expect(
      fetchCursorAccount({
        environment: {},
        readAccessToken: async () => "native-token",
        fetch: fetch as typeof globalThis.fetch,
      }),
    ).resolves.toMatchObject({
      email: "cursor@example.com",
      plan: "Business",
      credits: { usedPercent: 12, periodType: "monthly" },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toMatch(/^https:\/\/api2\.cursor\.sh\/aiserver\.v1\.DashboardService\//u);
      expect(init?.headers).toMatchObject({
        Authorization: "Bearer native-token",
      });
    }
  });

  it("does not query the dashboard for an API key or in-memory credential", async () => {
    const fetch = vi.fn();
    await expect(
      fetchCursorAccount({
        environment: { CURSOR_API_KEY: "key_test" },
        fetch: fetch as typeof globalThis.fetch,
      }),
    ).resolves.toBeNull();
    await expect(
      fetchCursorAccount({
        environment: { AGENT_CLI_CREDENTIAL_STORE: "memory" },
        fetch: fetch as typeof globalThis.fetch,
      }),
    ).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Cursor CLI credential store", () => {
  const appData = "C:\\CursorAuth";
  const authPath = path.win32.join(appData, "Cursor", "auth.json");
  const dpapiPath = path.win32.join(appData, "Cursor", "auth.dpapi");
  const powershell = path.win32.join(
    "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const secret = (accessToken: string) =>
    `F${Buffer.from(JSON.stringify({ accessToken }), "utf8").toString("base64")}`;

  function files(contents: Record<string, string>) {
    return async (filePath: string) => {
      const text = contents[filePath];
      if (text === undefined) {
        const error = new Error("missing") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return text;
    };
  }

  it("reads a Windows DPAPI secret when auth.json only points at the OS store", async () => {
    const run = vi.fn(async (): Promise<CommandResult> => ({
      exitCode: 0,
      stdout: secret("dpapi-token"),
      stderr: "",
    }));
    await expect(
      readCursorAccessToken(
        { APPDATA: appData, SystemRoot: "C:\\Windows" },
        {
          platform: "win32",
          run,
          readText: files({
            [authPath]: JSON.stringify({ storedIn: "os-secret-store" }),
            [dpapiPath]: JSON.stringify({ version: 1, dpapi: "QQ==" }),
          }),
        },
      ),
    ).resolves.toBe("dpapi-token");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toBe(powershell);
    expect(JSON.parse(String(run.mock.calls[0]?.[2]))).toMatchObject({
      op: "unprotect",
      data: "QQ==",
    });
  });

  it("reads Windows Credential Manager when the CLI selects that store", async () => {
    const run = vi.fn(async (): Promise<CommandResult> => ({
      exitCode: 0,
      stdout: secret("vault-token"),
      stderr: "",
    }));
    await expect(
      readCursorAccessToken(
        {
          APPDATA: appData,
          SystemRoot: "C:\\Windows",
          CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER: "1",
        },
        {
          platform: "win32",
          run,
          readText: files({
            [authPath]: JSON.stringify({ storedIn: "os-secret-store" }),
          }),
        },
      ),
    ).resolves.toBe("vault-token");
    expect(JSON.parse(String(run.mock.calls[0]?.[2]))).toEqual({
      op: "read",
      resource: "cursor-credentials",
      user: "cursor-user",
    });
  });

  it("keeps a plaintext access token without opening the secret store", async () => {
    const run = vi.fn();
    await expect(
      readCursorAccessToken(
        { APPDATA: appData },
        {
          platform: "win32",
          run,
          readText: files({
            [authPath]: JSON.stringify({ accessToken: "plain-token", storedIn: "os-secret-store" }),
          }),
        },
      ),
    ).resolves.toBe("plain-token");
    expect(run).not.toHaveBeenCalled();
  });

  it("reads the Linux secret service item for the default store", async () => {
    const run = vi.fn(async (): Promise<CommandResult> => ({
      exitCode: 0,
      stdout: `${JSON.stringify({ accessToken: "linux-token" })}\n`,
      stderr: "",
    }));
    await expect(
      readCursorAccessToken(
        {
          XDG_CONFIG_HOME: "/cursor-config",
          DISPLAY: ":0",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
        },
        {
          platform: "linux",
          run,
          readText: files({
            "/cursor-config/cursor/auth.json": JSON.stringify({ storedIn: "os-secret-store" }),
          }),
        },
      ),
    ).resolves.toBe("linux-token");
    expect(run.mock.calls[0]?.[1]).toEqual([
      "lookup",
      "service",
      "cursor-credentials",
      "account",
      "cursor-user",
    ]);
  });

  it("reads the macOS keychain item used by the CLI", async () => {
    const run = vi.fn(async (): Promise<CommandResult> => ({
      exitCode: 0,
      stdout: "mac-token\n",
      stderr: "",
    }));
    await expect(
      readCursorAccessToken({}, { platform: "darwin", run, readText: files({}) }),
    ).resolves.toBe("mac-token");
    expect(run.mock.calls[0]?.slice(0, 2)).toEqual([
      "/usr/bin/security",
      ["find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w"],
    ]);
  });

  it("returns nothing when the secret store has no OAuth access token", async () => {
    const run = vi.fn(async (): Promise<CommandResult> => ({
      exitCode: 3,
      stdout: "",
      stderr: "refused",
    }));
    await expect(
      readCursorAccessToken(
        { APPDATA: appData, SystemRoot: "C:\\Windows" },
        {
          platform: "win32",
          run,
          readText: files({
            [authPath]: JSON.stringify({ storedIn: "os-secret-store" }),
            [dpapiPath]: JSON.stringify({ version: 1, dpapi: "QQ==" }),
          }),
        },
      ),
    ).resolves.toBeUndefined();
    await expect(
      readCursorAccessToken(
        { APPDATA: appData },
        {
          platform: "win32",
          run: vi.fn(),
          readText: files({
            [authPath]: JSON.stringify({ storedIn: "os-secret-store", signedOut: true }),
          }),
        },
      ),
    ).resolves.toBeUndefined();
  });
});

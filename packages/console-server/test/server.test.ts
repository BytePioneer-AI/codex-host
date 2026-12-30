import { createServer, request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HOST_EXTENSIONS_RPC as EXT } from "@codexhost/shared-contracts";
import { extensionZip } from "../../../tests/fixtures/desktop-extension-zip.js";
import type { ConsoleHarnesses } from "../src/harnesses.js";
import { HostUnavailableError, type ConsoleHostClient } from "../src/host-client.js";
import type { InspectDocument } from "../src/installation.js";
import { consolePaths } from "../src/paths.js";
import { startConsoleServer, type RunningConsoleServer } from "../src/server.js";
import { ConsoleUpdateError, type ConsoleUpdates } from "../src/updates.js";

let directory: string;
let running: RunningConsoleServer | undefined;

function inspectDocument(running: boolean): InspectDocument {
  return {
    schemaVersion: 1,
    launcherVersion: "1.0.0",
    launcherExecutable: "/opt/codexhost/bin/codexhost",
    desktop: {
      platform: "macos",
      version: "26.924.20706",
      build: "11431",
      installRoot: "/Applications/ChatGPT.app",
      processIds: [],
    },
    desktopError: null,
    runtime: { descriptorPath: "/state/desktop-runtime-v1.json", running, launcherPid: null },
  };
}

function fakeUpdates(): ConsoleUpdates {
  return {
    check: vi.fn(async () => ({
      currentVersion: "1.0.0",
      installation: "npm" as const,
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: null,
    })),
    start: vi.fn(async (target) => {
      if (target.codexhostRunning) throw new ConsoleUpdateError("codex-running", "running");
      return {
        status: {
          version: "1.1.0",
          installation: "npm" as const,
          phase: "prepared" as const,
          updatedAt: 1,
          error: null,
        },
      };
    }),
    status: vi.fn(async () => ({ status: null })),
  };
}

function fakeHarnesses(): ConsoleHarnesses {
  const harness = {
    id: "pi",
    name: "Pi",
    version: "1.0.0",
    enabled: true,
    launchCommand: true,
    links: null,
    icon: null,
    launchPath: null as string | null,
    launchPathError: null as string | null,
  };
  return {
    list: vi.fn(async () => [harness]),
    setLaunchPath: vi.fn(async (_id: string, value: string | null) => ({
      ...harness,
      launchPath: value,
    })),
  };
}

async function start(
  options: {
    codexRunning?: boolean;
    inspectOverrides?: Partial<InspectDocument>;
    launch?: () => void;
    defaultLaunch?: boolean;
    launcherExecutable?: string;
    host?: ConsoleHostClient;
    environment?: NodeJS.ProcessEnv;
    service?: (command: string, args: string[], environment: NodeJS.ProcessEnv) => Promise<void>;
  } = {},
) {
  const updates = fakeUpdates();
  const onExit = vi.fn();
  running = await startConsoleServer({
    port: 0,
    version: "1.0.0",
    installation: {
      appDirectory: "/opt/codexhost/app",
      distribution: null,
      launcherExecutable: options.launcherExecutable ?? "/opt/codexhost/bin/codexhost",
    },
    paths: consolePaths({ CODEXHOST_DATA_DIR: directory }),
    updates,
    harnesses: fakeHarnesses(),
    pageScript: "window.consoleLoaded = true;\n",
    host: options.host ?? {
      status: vi.fn(async () => ({ hostAvailable: false })),
      request: vi.fn(async () => {
        throw new HostUnavailableError();
      }),
    },
    ...(options.environment ? { environment: options.environment } : {}),
    inspect: async () => ({
      ...inspectDocument(options.codexRunning ?? false),
      ...options.inspectOverrides,
    }),
    ...(options.defaultLaunch ? {} : { launch: options.launch ?? vi.fn() }),
    service: options.service ?? vi.fn(async () => {}),
    onExit,
  });
  const base = `http://127.0.0.1:${running.port}`;
  return { updates, onExit, base, port: running.port };
}

const CHANGE = { "x-codexhost-console": "1" };

it("lists unified extensions offline, ignores Pi extensions and diagnoses broken configuration", async () => {
  for (const id of ["pi-codex-fast", "pi-subagent-observer"])
    await mkdir(path.join(directory, "extensions", id), { recursive: true, mode: 0o700 });
  const { base } = await start();
  const list = async () => (await fetch(`${base}/api/extensions`)).json();
  const fresh = await list();
  expect(fresh.extensions).toEqual([]);
  expect(fresh.diagnostics).toEqual([]);
  expect(fresh.configuration).toEqual({ revision: 0, enabled: [] });

  const root = path.join(directory, "host-extensions");
  await mkdir(root, { mode: 0o700 });
  expect((await list()).diagnostics).toEqual([]);
  await writeFile(path.join(root, "enabled.json"), "{!");
  expect(await list()).toMatchObject({
    configuration: fresh.configuration,
    diagnostics: [expect.stringMatching(/^Invalid extension configuration:/u)],
  });
});

it("proxies catalog.v2 and bounded ZIP uploads to the shared Host, with the Console write guard", async () => {
  const now = new Date().toISOString();
  const catalogUrl = "https://example.com/catalog.v2.json";
  const installed = {
    id: "sample",
    replaced: false,
    activationId: "e3472f62-d37b-46e4-9a56-b421680b920c",
    digest: "a".repeat(64),
    installedAt: now,
    manifest: {
      manifestVersion: 2,
      id: "sample",
      version: "1",
      name: { en: "Sample", "zh-CN": "示例" },
      description: { en: "Sample", "zh-CN": "示例" },
      web: { apiVersion: 1, entry: "web.mjs" },
    },
  };
  const request = vi.fn(async (method: string) => ({
    result:
      method === EXT.catalog
        ? {
            schemaVersion: 2,
            catalogUrl,
            generatedAt: now,
            fetchedAt: now,
            cached: false,
            extensions: [],
          }
        : method === EXT.uninstall
          ? { id: "sample", removed: true }
          : installed,
  }));
  const { base } = await start({
    host: { status: async () => ({ hostAvailable: true }), request },
  });
  const endpoint = `${base}/api/extensions`;
  expect(await (await fetch(`${endpoint}/catalog?forceRefresh=true`)).json()).toMatchObject({
    schemaVersion: 2,
    catalogUrl,
    extensions: [],
  });
  expect(request).toHaveBeenCalledWith(EXT.catalog, { forceRefresh: true });
  const upload = (size: number) => ({
    source: {
      type: "zip",
      base64: extensionZip({
        extras: [{ name: "assets/art.png", data: Buffer.alloc(size) }],
      }).toString("base64"),
    },
  });
  const post = (action: string, body: unknown, headers: Record<string, string> = CHANGE) =>
    fetch(`${endpoint}/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
  expect((await post("install", upload(0), {})).status).toBe(403);
  expect(
    (
      await post("install", {
        source: { type: "zip", localZipPath: path.join(directory, "arc.zip") },
      })
    ).status,
  ).toBe(400);
  const blob = upload(6 * 1024 * 1024);
  const response = await post("install", blob);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(installed);
  expect(request).toHaveBeenLastCalledWith(EXT.install, blob);
  expect((await post("uninstall", upload(17 * 1024))).status).toBe(400);
  expect(await (await post("uninstall", { id: "sample" })).json()).toEqual({
    id: "sample",
    removed: true,
  });
});

it("routes recovery through the owner and refuses to write extension state while it is offline", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === EXT.recover)
      return { result: { state: "saved", configuration: { revision: 3, enabled: [] } } };
    if (method === EXT.enable) return { result: { state: "revision-conflict", revision: 3 } };
    throw new HostUnavailableError();
  });
  const { base } = await start({
    host: { status: async () => ({ hostAvailable: true }), request },
  });
  const send = (action: string, body: unknown) =>
    fetch(`${base}/api/extensions/${action}`, {
      method: "POST",
      headers: CHANGE,
      body: JSON.stringify(body),
    });
  expect(await (await send("disable-all-and-reload", {})).json()).toMatchObject({
    state: "saved",
    configuration: { enabled: [], revision: 3 },
  });
  const conflict = await send("enable", { id: "sample", expectedRevision: 1 });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ revision: 3 });
  expect((await send("disable", { id: "sample", expectedRevision: 3 })).status).toBe(503);
  expect(await (await fetch(`${base}/api/extensions`)).json()).toMatchObject({
    configuration: { enabled: [], revision: 0 },
  });
});

function rawRequest(
  port: number,
  host: string,
  requestPath = "/api/health",
  body?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: body === undefined ? "GET" : "POST",
        headers: { host, ...CHANGE },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

function rawGet(port: number, requestPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path: requestPath, headers: { host: `127.0.0.1:${port}` } },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-console-server-"));
});

afterEach(async () => {
  await running?.close();
  running = undefined;
  await rm(directory, { recursive: true, force: true });
});

describe("console server", () => {
  it("identifies itself and rejects foreign Host headers", async () => {
    const { base, port } = await start();
    const health = (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({
      service: "codexhost-console",
      appDirectory: "/opt/codexhost/app",
    });
    expect(await rawRequest(port, `attacker.example:${port}`)).toBe(421);
  });

  it("rejects a malformed request target as a bad request", async () => {
    const { port } = await start();
    await expect(rawGet(port, "//%%")).resolves.toEqual({
      status: 400,
      body: `${JSON.stringify({ error: "Bad Request" })}\n`,
    });
    await expect(rawGet(port, "/%%")).resolves.toMatchObject({ status: 404 });
    await expect(rawGet(port, "/api/health")).resolves.toMatchObject({ status: 200 });
  });

  it("serves the overview without a login", async () => {
    const { base } = await start();
    const overview = (await (await fetch(`${base}/api/overview`)).json()) as {
      summary: { state: string };
      inspect: InspectDocument;
      issueUrl: string;
    };
    expect(Object.keys(overview).sort()).toEqual(
      [
        "console",
        "inspect",
        "startup",
        "controller",
        "launchAvailable",
        "summary",
        "issueUrl",
        "hostAvailable",
      ].sort(),
    );
    expect(overview).toHaveProperty("console", { version: "1.0.0", distribution: null });
    expect(overview.summary.state).toBe("stopped");
    expect(overview.inspect.desktop?.version).toBe("26.924.20706");
    expect(overview.issueUrl).toMatch(
      /^https:\/\/github\.com\/BytePioneer-AI\/codex-host\/issues\/new\?/u,
    );
    expect(decodeURIComponent(overview.issueUrl)).toContain("26.924.20706");
  });

  it("reports a live Launcher startup, then failure without leaving a stale starting state", async () => {
    const { base } = await start();
    const file = consolePaths({ CODEXHOST_DATA_DIR: directory }).startupRecordFile;
    await mkdir(path.dirname(file), { recursive: true });
    const record = {
      id: "active-launch",
      pid: process.pid,
      launcherVersion: "1.0.0",
      startedAtMs: Date.now(),
      finishedAtMs: null,
      outcome: "starting",
      error: null,
      stages: [],
      desktop: null,
    };
    const save = (changes: object) =>
      writeFile(file, JSON.stringify({ schemaVersion: 1, records: [{ ...record, ...changes }] }));
    const summary = async () => {
      const result = (await (await fetch(`${base}/api/overview`)).json()) as {
        summary: { state: string };
      };
      return result.summary.state;
    };
    await save({});
    expect(await summary()).toBe("starting");
    await save({ pid: -1 });
    expect(await summary()).toBe("startup-failed");
    await save({ outcome: "failed", finishedAtMs: Date.now(), error: "startup timeout" });
    expect(await summary()).toBe("startup-failed");
  });

  it("does not expose the unused Host availability route", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/api/host`)).status).toBe(404);
  });

  it("accepts changes only from the console page", async () => {
    const launch = vi.fn();
    const { base } = await start({ launch });
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/api/launch`, { method: "POST", headers });

    expect((await post({ origin: base })).status).toBe(403);
    expect((await post({ origin: "http://evil.example", ...CHANGE })).status).toBe(403);
    expect(launch).not.toHaveBeenCalled();
    expect((await post({ origin: base, ...CHANGE })).status).toBe(202);
    expect(launch).toHaveBeenCalledWith("/opt/codexhost/bin/codexhost", ["launch"]);
  });

  it("survives a launcher that cannot be executed", async () => {
    const missing = path.join(directory, "missing-launcher");
    const { base } = await start({ defaultLaunch: true, launcherExecutable: missing });
    const response = await fetch(`${base}/api/launch`, {
      method: "POST",
      headers: { origin: base, ...CHANGE },
    });
    expect(response.status).toBe(202);
    // The failed spawn reports ENOENT on a later tick; give it time to surface.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await fetch(`${base}/api/launch`, { method: "OPTIONS" })).status).toBeGreaterThan(0);
  });

  it("refuses an update while codexhost is running", async () => {
    const { base } = await start({ codexRunning: true });
    const response = await fetch(`${base}/api/update/start`, {
      method: "POST",
      headers: { origin: base, ...CHANGE },
    });
    expect(response.status).toBe(409);
  });

  it("targets web and desktop shell rather than official Codex Desktop on standalone console updates", async () => {
    const { base, updates } = await start({
      inspectOverrides: { desktopShell: { available: true, running: false } },
    });
    const response = await fetch(`${base}/api/update/start`, {
      method: "POST",
      headers: { origin: base, ...CHANGE },
    });
    expect(response.status).toBe(200);
    expect(updates.start).toHaveBeenCalledWith(
      expect.objectContaining({
        restartTarget: "web",
        restartDesktopShell: true,
      }),
    );
  });

  it("serves the page bundle under a strict CSP", async () => {
    const { base } = await start();
    const page = await fetch(`${base}/`);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await page.text()).toContain('<script src="/app.js"></script>');
    expect(await (await fetch(`${base}/app.js`)).text()).toBe("window.consoleLoaded = true;\n");
  });

  it("shuts down for a local tool but not for another website", async () => {
    const { base, onExit } = await start();
    expect(
      (
        await fetch(`${base}/api/shutdown`, {
          method: "POST",
          headers: { origin: "http://evil.example", ...CHANGE },
        })
      ).status,
    ).toBe(403);
    await fetch(`${base}/api/shutdown`, { method: "POST", headers: CHANGE });
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  });

  it("exports a redacted diagnostics report as a download", async () => {
    const { base } = await start();
    const logs = consolePaths({ CODEXHOST_DATA_DIR: directory }).logsDirectory;
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(logs, "host-runtime-12.log"), "Runtime diagnostic\n");
    const response = await fetch(`${base}/api/diagnostics/export`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="codexhost-diagnostics-/u,
    );
    const report = (await response.json()) as {
      schemaVersion: number;
      desktop: { version: string };
      logs: { name: string; tail: string }[];
    };
    expect(report.logs).toEqual([
      expect.objectContaining({ name: "host-runtime-12.log", tail: "Runtime diagnostic\n" }),
    ]);
    expect(report.schemaVersion).toBe(1);
    expect(report.desktop.version).toBe("26.924.20706");
  });

  it("lists Harnesses and saves a launch path with a JSON body", async () => {
    const { base } = await start();
    const list = (await (await fetch(`${base}/api/harnesses`)).json()) as {
      harnesses: { id: string }[];
    };
    expect(list.harnesses.map((harness) => harness.id)).toEqual(["pi"]);
    const headers = { origin: base, ...CHANGE };
    const saved = await fetch(`${base}/api/harnesses/launch-path`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ id: "pi", path: "/opt/pi" }),
    });
    expect(((await saved.json()) as { harness: { launchPath: string } }).harness.launchPath).toBe(
      "/opt/pi",
    );
    const invalid = await fetch(`${base}/api/harnesses/launch-path`, {
      method: "POST",
      headers,
      body: "not json",
    });
    expect(invalid.status).toBe(400);
  });

  it("opens Web through Launcher and reports stop completion before exiting", async () => {
    let base = "";
    const service = vi.fn(
      async (_command: string, args: string[], environment: NodeJS.ProcessEnv) => {
        expect(environment.CODEXHOST_DATA_DIR).toBe(directory);
        expect(environment.CODEXHOST_CONSOLE_PORT).toBe(new URL(base).port);
        if (args[0] === "stop") {
          const shutdown = await fetch(`${base}/api/shutdown`, { method: "POST", headers: CHANGE });
          expect(shutdown.ok).toBe(true);
          expect(onExit).not.toHaveBeenCalled();
          const health = await (await fetch(`${base}/api/health`)).json();
          expect(health.service).toBe("codexhost-console-stopping");
        }
      },
    );
    const started = await start({ service });
    base = started.base;
    const { onExit } = started;
    for (const action of ["web/open", "stop"]) {
      const blocked = await fetch(`${base}/api/${action}`, { method: "POST" });
      expect(blocked.status).toBe(403);
      expect(service).not.toHaveBeenCalled();
    }
    expect((await fetch(`${base}/api/web/open`, { method: "POST", headers: CHANGE })).ok).toBe(
      true,
    );
    expect(service.mock.calls[0]?.[1][0]).toBe("web");
    expect(service.mock.calls[0]?.[1]).not.toContain("--connect-devices");
    await fetch(`${base}/api/web/open`, {
      method: "POST",
      headers: { ...CHANGE, "content-type": "application/json" },
      body: JSON.stringify({ connectDevices: true }),
    });
    expect(service.mock.calls[1]?.[1]).toContain("--connect-devices");
    const stopped = await fetch(`${base}/api/stop`, { method: "POST", headers: CHANGE });
    expect(await stopped.json()).toEqual({ stopped: true });
    expect(service.mock.calls[2]?.[1][0]).toBe("stop");
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  });

  it("does not claim a partial or failed stop succeeded", async () => {
    let base = "";
    const started = await start({
      service: async () => {
        await fetch(`${base}/api/shutdown`, { method: "POST", headers: CHANGE });
        throw new Error("Host: fixture failure");
      },
    });
    base = started.base;
    const { onExit } = started;
    const stopped = await fetch(`${base}/api/stop`, { method: "POST", headers: CHANGE });
    expect(stopped.status).toBe(500);
    expect(await stopped.json()).toEqual({ error: "Host: fixture failure" });
    expect(onExit).not.toHaveBeenCalled();
    expect(await (await fetch(`${base}/api/health`)).json()).toHaveProperty(
      "service",
      "codexhost-console",
    );
  });

  it("guards token reads and every connection write, and only forwards the allowlist", async () => {
    const calls: string[] = [];
    const upstream = createServer((request, response) => {
      expect(request.headers.authorization).toBe("Bearer fixture-local-only");
      calls.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ result: { ok: true, value: { fixture: true } } }));
    });
    await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
    try {
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("missing address");
      await writeFile(
        path.join(directory, "web-service-ready.json"),
        JSON.stringify({
          pid: process.pid,
          web_pid: process.pid,
          loginUrl: `http://127.0.0.1:${address.port}/?token=fixture-local-only`,
        }),
      );
      const { base, port } = await start();
      for (const method of [
        "accessTokenGet",
        "accessTokenRegenerate",
        "lanSet",
        "autostartSet",
        "tailscaleServeSet",
      ]) {
        const before = calls.length;
        for (const headers of [
          {},
          { ...CHANGE, origin: "https://attacker.example" },
          { ...CHANGE, "x-forwarded-for": "198.51.100.4" },
          { ...CHANGE, forwarded: "for=198.51.100.4" },
          { ...CHANGE, "sec-fetch-site": "cross-site" },
        ]) {
          const response = await fetch(`${base}/api/web/request`, {
            method: "POST",
            headers,
            body: JSON.stringify({ method: `codexhost/${method}`, params: { enabled: true } }),
          });
          expect([403, 421], JSON.stringify(headers)).toContain(response.status);
        }
        expect(calls).toHaveLength(before);
        const response = await fetch(`${base}/api/web/request`, {
          method: "POST",
          headers: { ...CHANGE, origin: base },
          body: JSON.stringify({ method: `codexhost/${method}`, params: { enabled: true } }),
        });
        expect(await response.json()).toEqual({ fixture: true });
      }
      expect(
        await rawRequest(
          port,
          "attacker.example",
          "/api/web/request",
          JSON.stringify({ method: "codexhost/accessTokenGet" }),
        ),
      ).toBe(421);
      expect(calls).toHaveLength(5);
      const invalid = await fetch(`${base}/api/web/request`, {
        method: "POST",
        headers: CHANGE,
        body: JSON.stringify({ method: "thread/start" }),
      });
      expect(invalid.status).toBe(400);
      expect((await fetch(`${base}/api/web/request`)).status).toBe(404);
      expect(calls).toHaveLength(5);
      await rm(path.join(directory, "web-service-ready.json"));
      const missing = await fetch(`${base}/api/web/request`, {
        method: "POST",
        headers: CHANGE,
        body: JSON.stringify({ method: "codexhost/accessTokenGet" }),
      });
      expect(missing.status).toBe(500);
      expect(await missing.text()).toContain("Web 未运行");
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
    }
  });

  it("forwards only console Host methods and reports a missing Host", async () => {
    const request = vi.fn(async () => ({ result: { accounts: [] } }));
    const { base } = await start({
      host: { status: vi.fn(async () => ({ hostAvailable: true })), request },
    });
    const post = (value: unknown) =>
      fetch(`${base}/api/host/request`, {
        method: "POST",
        headers: { origin: base, ...CHANGE },
        body: JSON.stringify(value),
      });
    const forwarded = await post({ method: "codexhost/account/list", params: {} });
    expect(await forwarded.json()).toEqual({ result: { accounts: [] } });
    expect(request).toHaveBeenCalledWith("codexhost/account/list", {});
    expect((await post({ method: "thread/start", params: {} })).status).toBe(400);
    expect(request).toHaveBeenCalledOnce();
  });

  it("exposes remote settings only through guarded console requests", async () => {
    const request = vi.fn(async () => ({ result: null }));
    const { base } = await start({
      host: { status: async () => ({ hostAvailable: true }), request },
    });
    for (const method of [
      "codexhost/console/remote-connections",
      "codexhost/remote/ssh-setup",
      "codexhost/runtime/status",
    ]) {
      const body = JSON.stringify({ method, params: {} });
      const blocked = await fetch(`${base}/api/host/request`, {
        method: "POST",
        headers: { origin: "https://example.com", ...CHANGE },
        body,
      });
      expect(blocked.status).toBe(403);
      const response = await fetch(`${base}/api/host/request`, {
        method: "POST",
        headers: { origin: base, ...CHANGE },
        body,
      });
      expect(response.status).toBe(200);
      expect(request).toHaveBeenLastCalledWith(method, {});
    }
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("returns 503 when no Host channel is running", async () => {
    const { base } = await start({
      host: {
        status: vi.fn(async () => ({ hostAvailable: false })),
        request: vi.fn(async () => {
          throw new HostUnavailableError();
        }),
      },
    });
    const response = await fetch(`${base}/api/host/request`, {
      method: "POST",
      headers: { origin: base, ...CHANGE },
      body: JSON.stringify({ method: "codexhost/account/list" }),
    });
    expect(response.status).toBe(503);
  });

  it.each([true, false])(
    "updates through the Host with Desktop running: %s",
    async (codexRunning) => {
      const request = vi.fn(async () => ({ result: { status: { phase: "prepared" } } }));
      const { base, updates } = await start({
        codexRunning,
        host: { status: vi.fn(async () => ({ hostAvailable: true })), request },
      });
      const response = await fetch(`${base}/api/update/start`, {
        method: "POST",
        headers: { origin: base, ...CHANGE },
      });
      expect(response.status).toBe(200);
      expect(request).toHaveBeenCalledWith("codexhost/update/start", { restartTarget: "web" });
      expect(updates.start).not.toHaveBeenCalled();
    },
  );
});

it("proxies Host display notifications and aborts upstream on browser disconnect", async () => {
  let upstreamSignal: AbortSignal | undefined;
  let hostOnline = false;
  const { base } = await start({
    host: {
      status: async () => ({ hostAvailable: hostOnline }),
      request: async () => ({ result: {} }),
      displayEvents: async (signal) => {
        if (!hostOnline) throw new HostUnavailableError();
        upstreamSignal = signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('data: {"type":"display-settings-changed"}\n\n'),
              );
              signal.addEventListener("abort", () => controller.close());
            },
          }),
        );
      },
    },
  });
  expect(await (await fetch(`${base}/api/host/display-capabilities`)).json()).toEqual({
    events: true,
  });
  // EventSource will permanently stop retrying if a restart gap returns an untyped 200.
  const gap = await fetch(`${base}/api/host/display-events`);
  expect(gap.headers.get("content-type")).toBe("text/event-stream");
  expect(await gap.text()).toBe("");
  hostOnline = true;
  const controller = new AbortController();
  const response = await fetch(`${base}/api/host/display-events`, { signal: controller.signal });
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  if (!response.body) throw new Error("Missing event stream");
  const reader = response.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    "display-settings-changed",
  );
  controller.abort();
  await vi.waitFor(() => expect(upstreamSignal?.aborted).toBe(true));
});

it("explicitly reports missing Console event transport for legacy fallback", async () => {
  const { base } = await start();
  expect(await (await fetch(`${base}/api/host/display-capabilities`)).json()).toEqual({
    events: false,
  });
});

it("rejects update preferences mutations with 400 on invalid payloads and 503 when Host is offline", async () => {
  const offline = await start();
  expect((await fetch(`${offline.base}/api/update/preferences`)).status).toBe(503);
  const invalid = await fetch(`${offline.base}/api/update/preferences`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ backgroundStagingEnabled: "no" }),
  });
  expect(invalid.status).toBe(400);
  const unavailable = await fetch(`${offline.base}/api/update/preferences`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ backgroundStagingEnabled: false }),
  });
  expect(unavailable.status).toBe(503);
});

it("proxies update background staging preferences to the running Host", async () => {
  const request = vi.fn(async () => ({ result: { backgroundStagingEnabled: false } }));
  const online = await start({ host: { status: async () => ({ hostAvailable: true }), request } });
  const proxied = await fetch(`${online.base}/api/update/preferences`, {
    method: "POST",
    headers: { origin: online.base, ...CHANGE },
    body: JSON.stringify({ backgroundStagingEnabled: false }),
  });
  expect(proxied.status).toBe(200);
  expect(request).toHaveBeenCalledWith("codexhost/update/preferences/set", {
    backgroundStagingEnabled: false,
  });
});

it("validates and proxies restart-when-idle and cancel-restart-when-idle routes", async () => {
  const offline = await start();
  const invalidRestart = await fetch(`${offline.base}/api/update/restart-when-idle`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ url: "https://x" }),
  });
  expect(invalidRestart.status).toBe(400);

  const invalidCancel = await fetch(`${offline.base}/api/update/cancel-restart-when-idle`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ extra: true }),
  });
  expect(invalidCancel.status).toBe(400);

  const invalidStart = await fetch(`${offline.base}/api/update/start`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ url: "https://x" }),
  });
  expect(invalidStart.status).toBe(400);

  const offlineRestart = await fetch(`${offline.base}/api/update/restart-when-idle`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ autoResume: false }),
  });
  expect(offlineRestart.status).toBe(503);

  const offlineCancel = await fetch(`${offline.base}/api/update/cancel-restart-when-idle`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({}),
  });
  expect(offlineCancel.status).toBe(503);

  await running?.close();
  running = undefined;

  const request = vi.fn(async (method: string) => {
    if (method === "codexhost/update/restartWhenIdle") {
      return {
        result: {
          restartWhenIdle: {
            waitingCount: 2,
            autoResume: false,
            requestedAt: "2026-12-28T08:00:00.000Z",
          },
        },
      };
    }
    if (method === "codexhost/update/status") {
      return {
        result: {
          status: null,
          runningTaskCount: 1,
          runningTasks: [
            {
              threadId: "thread-secret",
              title: "Private prompt preview",
              harnessId: "codex",
              startedAtMs: 1,
              waitable: true,
              kind: "turn",
            },
          ],
          restartWhenIdle: null,
        },
      };
    }
    return { result: { cancelled: true, restartWhenIdle: null } };
  });
  const online = await start({ host: { status: async () => ({ hostAvailable: true }), request } });

  const statusRes = await fetch(`${online.base}/api/update/status`);
  expect(statusRes.status).toBe(200);
  await expect(statusRes.json()).resolves.toEqual({
    status: null,
    runningTaskCount: 1,
    restartWhenIdle: null,
  });

  const rpcStatusRes = await fetch(`${online.base}/api/host/request`, {
    method: "POST",
    headers: { origin: online.base, ...CHANGE },
    body: JSON.stringify({ method: "codexhost/update/status", params: {} }),
  });
  expect(rpcStatusRes.status).toBe(200);
  await expect(rpcStatusRes.json()).resolves.toEqual({
    result: {
      status: null,
      runningTaskCount: 1,
      restartWhenIdle: null,
    },
  });

  const rpcCheckRequest = vi.fn(async (method: string) => {
    if (method === "codexhost/update/check") {
      return {
        result: {
          updateAvailable: true,
          runningTaskCount: 1,
          runningTasks: [
            {
              threadId: "thread-secret-check",
              title: "Private check preview",
              harnessId: "codex",
              startedAtMs: 2,
              waitable: true,
              kind: "turn",
            },
          ],
        },
      };
    }
    return { error: { code: -32090, message: "unavailable" } };
  });
  await running?.close();
  running = undefined;
  const onlineCheck = await start({
    host: { status: async () => ({ hostAvailable: true }), request: rpcCheckRequest },
  });
  const rpcCheckRes = await fetch(`${onlineCheck.base}/api/host/request`, {
    method: "POST",
    headers: { origin: onlineCheck.base, ...CHANGE },
    body: JSON.stringify({ method: "codexhost/update/check", params: {} }),
  });
  expect(rpcCheckRes.status).toBe(200);
  await expect(rpcCheckRes.json()).resolves.toEqual({
    result: {
      updateAvailable: true,
      runningTaskCount: 1,
    },
  });
  const rpcErrRes = await fetch(`${onlineCheck.base}/api/host/request`, {
    method: "POST",
    headers: { origin: onlineCheck.base, ...CHANGE },
    body: JSON.stringify({ method: "codexhost/update/status", params: {} }),
  });
  expect(rpcErrRes.status).toBe(200);
  await expect(rpcErrRes.json()).resolves.toEqual({
    error: { code: -32090, message: "unavailable" },
  });

  await running?.close();
  running = undefined;
  const onlineActions = await start({
    host: { status: async () => ({ hostAvailable: true }), request },
  });
  const restartActionRes = await fetch(`${onlineActions.base}/api/update/restart-when-idle`, {
    method: "POST",
    headers: { origin: onlineActions.base, ...CHANGE },
    body: JSON.stringify({ autoResume: false }),
  });
  expect(restartActionRes.status).toBe(200);
  expect(request).toHaveBeenCalledWith("codexhost/update/restartWhenIdle", {
    autoResume: false,
    restartTarget: "web",
  });

  const cancelRes = await fetch(`${onlineActions.base}/api/update/cancel-restart-when-idle`, {
    method: "POST",
    headers: { origin: onlineActions.base, ...CHANGE },
    body: JSON.stringify({}),
  });
  expect(cancelRes.status).toBe(200);
  expect(request).toHaveBeenCalledWith("codexhost/update/cancelRestartWhenIdle", {});
});

it("validates and proxies update recovery get and dismiss routes", async () => {
  const offline = await start();
  const invalidDismiss = await fetch(`${offline.base}/api/update/recovery/dismiss`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({ extra: true }),
  });
  expect(invalidDismiss.status).toBe(400);

  const offlineGet = await fetch(`${offline.base}/api/update/recovery`);
  expect(offlineGet.status).toBe(503);

  const offlineDismiss = await fetch(`${offline.base}/api/update/recovery/dismiss`, {
    method: "POST",
    headers: { origin: offline.base, ...CHANGE },
    body: JSON.stringify({}),
  });
  expect(offlineDismiss.status).toBe(503);

  await running?.close();
  running = undefined;

  const recoveryPayload = {
    recovery: {
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      createdAtMs: 1_700_000_000_000,
      autoResume: true,
      dismissed: false,
      threads: [
        {
          threadId: "t-1",
          harnessId: "codex",
          title: "Build",
          turnId: "turn-1",
          parentThreadId: null,
          wasWaitingForInteraction: false,
          status: "resumed",
        },
      ],
    },
  };
  const request = vi.fn(async (method: string) => {
    if (method === "codexhost/update/recovery/get") return { result: recoveryPayload };
    if (method === "codexhost/update/recovery/dismiss") return { result: { dismissed: true } };
    return { result: {} };
  });
  const online = await start({ host: { status: async () => ({ hostAvailable: true }), request } });

  const getRes = await fetch(`${online.base}/api/update/recovery`);
  expect(getRes.status).toBe(200);
  await expect(getRes.json()).resolves.toEqual(recoveryPayload);
  expect(request).toHaveBeenCalledWith("codexhost/update/recovery/get", {});

  const dismissRes = await fetch(`${online.base}/api/update/recovery/dismiss`, {
    method: "POST",
    headers: { origin: online.base, ...CHANGE },
    body: JSON.stringify({}),
  });
  expect(dismissRes.status).toBe(200);
  await expect(dismissRes.json()).resolves.toEqual({ dismissed: true });
  expect(request).toHaveBeenCalledWith("codexhost/update/recovery/dismiss", {});
});

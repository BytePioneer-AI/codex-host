import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WEB_CONNECT_DEVICES_ALLOWED_METHODS,
  WEB_CONNECT_DEVICES_METHOD,
} from "@codexhost/shared-contracts";
import {
  forwardWebConnectDevicesRequest,
  handleWebConnectDevicesRequest,
  timeoutMsForMethod,
} from "../src/web-connect-devices.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "codexhost-web-connect-devices-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("web-connect-devices local forwarding", () => {
  it("rejects non-whitelisted Web methods before reading credentials or sending HTTP requests", async () => {
    const dataDir = await makeTempDataDir();
    for (const badMethod of [
      "codexhost/import",
      "codexhost/uiExtensions/list",
      "codexhost/remote-peers/createDir",
      "codexhost/remote-peers/createWorkspace",
      "../auth/status",
      "session/handoff",
    ]) {
      const reply = await handleWebConnectDevicesRequest(
        { method: badMethod, args: {} },
        { CODEXHOST_DATA_DIR: dataDir },
      );
      expect("error" in reply).toBe(true);
      if ("error" in reply) {
        expect(reply.error.code).toBe(-32602);
      }
    }
  });

  it("rejects forwarding on remote SSH-managed Hosts", async () => {
    const dataDir = await makeTempDataDir();
    const reply = await handleWebConnectDevicesRequest(
      { method: "codexhost/accessTokenGet", args: {} },
      { CODEXHOST_DATA_DIR: dataDir, CODEXHOST_REMOTE_SSH_MANAGED: "1" },
    );
    expect("error" in reply).toBe(true);
    if ("error" in reply) {
      expect(reply.error.code).toBe(-32090);
    }
  });

  it("returns webNotRunning when ready file is missing, non-loopback, dead PID, or redirects", async () => {
    const dataDir = await makeTempDataDir();
    const secretToken = "fixture-secret-token-never-leak";
    const server = createServer((_request, response) => {
      response.writeHead(302, { location: "https://attacker.example/" }).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      // Missing ready file
      expect(
        await forwardWebConnectDevicesRequest(dataDir, "codexhost/accessTokenGet", {}),
      ).toEqual({ status: "webNotRunning", reason: "not-running" });

      const writeReady = async (loginUrl: string, pid = process.pid, webPid = process.pid) =>
        writeFile(
          path.join(dataDir, "web-service-ready.json"),
          JSON.stringify({ pid, web_pid: webPid, loginUrl }),
        );

      // Disallowed URLs (non-loopback, credentials, non-root path, missing token, https)
      for (const badUrl of [
        `https://attacker.example/?token=${secretToken}`,
        `https://127.0.0.1:4400/?token=${secretToken}`,
        `http://user@127.0.0.1:4400/?token=${secretToken}`,
        `http://127.0.0.1:4400/not-root?token=${secretToken}`,
        "http://127.0.0.1:4400/",
        `http://localhost:4400/?token=${secretToken}`,
      ]) {
        await writeReady(badUrl);
        const result = await forwardWebConnectDevicesRequest(
          dataDir,
          "codexhost/accessTokenGet",
          {},
        );
        expect(result).toEqual({ status: "webNotRunning", reason: "not-running" });
        expect(JSON.stringify(result)).not.toContain(secretToken);
      }

      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing address");

      // Dead supervisor PID or dead web_pid
      await writeReady(`http://127.0.0.1:${address.port}/?token=${secretToken}`, -1, process.pid);
      expect(
        await forwardWebConnectDevicesRequest(dataDir, "codexhost/accessTokenGet", {}),
      ).toEqual({ status: "webNotRunning", reason: "not-running" });

      await writeReady(`http://127.0.0.1:${address.port}/?token=${secretToken}`, process.pid, -1);
      expect(
        await forwardWebConnectDevicesRequest(dataDir, "codexhost/accessTokenGet", {}),
      ).toEqual({ status: "webNotRunning", reason: "not-running" });

      // Redirects are blocked and never leak the bearer token
      await writeReady(`http://127.0.0.1:${address.port}/?token=${secretToken}`);
      const redirected = await forwardWebConnectDevicesRequest(
        dataDir,
        "codexhost/accessTokenGet",
        {},
      );
      expect(redirected).toEqual({ status: "webNotRunning", reason: "unreachable" });
      expect(JSON.stringify(redirected)).not.toContain(secretToken);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("forwards allowlisted RPCs with bearer auth, preserves RPC error codes, and scrubs leaked tokens", async () => {
    const dataDir = await makeTempDataDir();
    const secretToken = "super-secret-local-token-xyz";
    const received: Array<{ path: string; auth: string | undefined; body: unknown }> = [];

    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          method: string;
          payload: { args: Record<string, unknown> };
        };
        received.push({
          path: request.url ?? "",
          auth: request.headers.authorization,
          body,
        });
        if (body.method === "codexhost/accessTokenGet") {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              result: { ok: true, value: { secret: "pair-token", networkUrls: [] } },
            }),
          );
          return;
        }
        if (body.method === "codexhost/relaySet") {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              result: {
                ok: false,
                error: {
                  code: "auth/disabled",
                  message: `Relay error echoing ${secretToken}`,
                },
              },
            }),
          );
          return;
        }
        if (body.method === "codexhost/autostartSet") {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              result: { ok: true },
            }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            result: { ok: true, value: { peers: [] } },
          }),
        );
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing address");
      await writeFile(
        path.join(dataDir, "web-service-ready.json"),
        JSON.stringify({
          pid: process.pid,
          web_pid: process.pid,
          loginUrl: `http://127.0.0.1:${address.port}/?token=${secretToken}`,
        }),
      );

      const okReply = await handleWebConnectDevicesRequest(
        { method: "codexhost/accessTokenGet", args: {} },
        { CODEXHOST_DATA_DIR: dataDir },
      );
      expect(okReply).toEqual({
        result: {
          status: "ok",
          value: { secret: "pair-token", networkUrls: [] },
        },
      });

      const errReply = await handleWebConnectDevicesRequest(
        { method: "codexhost/relaySet", args: { enabled: true } },
        { CODEXHOST_DATA_DIR: dataDir },
      );
      expect(errReply).toEqual({
        result: {
          status: "rpcError",
          error: {
            code: "auth/disabled",
            message: "Relay error echoing [redacted]",
          },
        },
      });
      expect(JSON.stringify(errReply)).not.toContain(secretToken);

      const peersReply = await handleWebConnectDevicesRequest(
        { method: "codexhost/remote-peers/list", args: {} },
        { CODEXHOST_DATA_DIR: dataDir },
      );
      expect(peersReply).toEqual({
        result: { status: "ok", value: { peers: [] } },
      });

      const emptyValueReply = await handleWebConnectDevicesRequest(
        { method: "codexhost/autostartSet", args: { enabled: true } },
        { CODEXHOST_DATA_DIR: dataDir },
      );
      expect(emptyValueReply).toEqual({
        result: { status: "ok", value: null },
      });

      expect(received).toHaveLength(4);
      expect(received[0]).toMatchObject({
        path: "/api/codexhost/accessTokenGet",
        auth: `Bearer ${secretToken}`,
      });
      expect(received[1]).toMatchObject({
        path: "/api/codexhost/relaySet",
        auth: `Bearer ${secretToken}`,
      });
      expect(received[2]).toMatchObject({
        path: "/api/codexhost/remote-peers/list",
        auth: `Bearer ${secretToken}`,
      });
      expect(received[3]).toMatchObject({
        path: "/api/codexhost/autostartSet",
        auth: `Bearer ${secretToken}`,
      });
      expect(WEB_CONNECT_DEVICES_METHOD).toBe("codexhost/web/connect-devices/request");
      expect(WEB_CONNECT_DEVICES_ALLOWED_METHODS).toContain("codexhost/accessTokenGet");
      expect(WEB_CONNECT_DEVICES_ALLOWED_METHODS).toContain("codexhost/remote-peers/list");
      expect(WEB_CONNECT_DEVICES_ALLOWED_METHODS).toContain("codexhost/remote-peers/getEditable");
      expect(timeoutMsForMethod("codexhost/accessTokenGet")).toBe(15_000);
      expect(timeoutMsForMethod("codexhost/remote-peers/getEditable")).toBe(15_000);
      expect(timeoutMsForMethod("codexhost/remote-peers/syncMesh")).toBe(120_000);
      expect(timeoutMsForMethod("codexhost/remote-peers/update")).toBeGreaterThan(150_000);
      expect(timeoutMsForMethod("codexhost/remote-peers/ssh/test")).toBeGreaterThan(150_000);
      expect(timeoutMsForMethod("codexhost/remote-peers/ssh/add")).toBeGreaterThan(150_000);
      expect(timeoutMsForMethod("codexhost/remote-peers/ssh/install")).toBeGreaterThan(300_000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

import { execFile } from "node:child_process";
import type * as childProcess from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonObjectSchema } from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  execFile: vi.fn(),
}));

import {
  createDesktopMcpBridge,
  MAX_MCP_STDIO_BUFFER_BYTES,
  MAX_QUEUED_SERVER_BYTES,
  MAX_QUEUED_SERVER_MESSAGES,
} from "../src/desktop-mcp-bridge.js";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const cleanup: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    _args: string[],
    options: unknown,
    callback?: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const done = typeof options === "function" ? options : callback;
    done?.(null, "", "");
  }) as typeof execFile);
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.mocked(execFile).mockReset();
  if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
});

async function startBridgeWithScript(scriptSource: string) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-mcp-cleanup-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const serverScript = path.join(root, "mcp-server.mjs");
  await writeFile(serverScript, scriptSource, "utf8");

  const bridge = await createDesktopMcpBridge({
    nodeReplPath: process.execPath,
    runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
    environment: {
      ...process.env,
      HOME: root,
      BROWSER_USE_ACCESS_PIPE_PATH: "synthetic-desktop-pipe",
    },
  });
  if (!bridge) throw new Error("Failed to create bridge");
  cleanup.push(() => bridge.close());

  const chunks: Buffer[] = [];
  const collect = (chunk: Buffer) => chunks.push(chunk);
  bridge.input.on("data", collect);
  await new Promise<void>((resolve, reject) => {
    bridge.input.write(
      JSON.stringify({
        id: 1,
        method: "thread/start",
        params: {
          cwd: root,
          config: {
            "mcp_servers.node_repl": {
              command: process.execPath,
              args: [serverScript],
              env: { NODE_REPL_TRUSTED_SERVICES: '{"browser":"fixture"}' },
              env_vars: ["BROWSER_USE_ACCESS_PIPE_PATH"],
            },
          },
        },
      }) + "\n",
      (error) => (error ? reject(error) : resolve()),
    );
  });
  bridge.input.off("data", collect);
  const rewritten = JSON.parse(Buffer.concat(chunks).toString()) as {
    params: { config: Record<string, JsonObject> };
  };
  const config = jsonObjectSchema.parse(rewritten.params.config["mcp_servers.node_repl"]);
  const endpoint = String((config.args as string[])[2]);
  const auth = String((config.args as string[])[3]);
  return { bridge, endpoint, auth };
}

describe("desktop-mcp-bridge Windows cleanup & buffer bounds", () => {
  it("caps stdio maxBufferSize and server outbound queue constants", () => {
    expect(MAX_MCP_STDIO_BUFFER_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_MCP_STDIO_BUFFER_BYTES).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(MAX_QUEUED_SERVER_MESSAGES).toBe(256);
    expect(MAX_QUEUED_SERVER_BYTES).toBe(4 * 1024 * 1024);
  });

  it("kills the wrapper process tree with taskkill /T /F on Windows before transport close", async () => {
    const { bridge, endpoint, auth } = await startBridgeWithScript(`
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              serverInfo: { name: "fixture", version: "1" },
            },
          }) + "\\n");
        }
      });
    `);

    const initResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
    expect(initResponse.status).toBe(200);
    await initResponse.text();

    const taskkillCalls: Array<{ command: string; args: string[] }> = [];
    vi.mocked(execFile).mockImplementation(((
      command: string,
      args: string[],
      options: { windowsHide?: boolean },
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      expect(options.windowsHide).toBe(true);
      taskkillCalls.push({ command, args });
      callback(null, "", "");
    }) as typeof execFile);

    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    await bridge.close();

    expect(taskkillCalls).toHaveLength(1);
    expect(taskkillCalls[0]!.command).toMatch(/taskkill\.exe$/iu);
    expect(taskkillCalls[0]!.args).toEqual(["/PID", expect.stringMatching(/^\d+$/u), "/T", "/F"]);
  });

  it("closes a session whose MCP server floods queued notifications without a standalone SSE stream", async () => {
    const { endpoint, auth } = await startBridgeWithScript(`
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              serverInfo: { name: "flooder", version: "1" },
            },
          }) + "\\n");
          setTimeout(() => {
            for (let i = 0; i < 300; i += 1) {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/message",
                params: { data: "spam-" + i },
              }) + "\\n");
            }
          }, 20);
        }
      });
    `);

    const initResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: auth,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await initResponse.text();

    // Let the flood run while no standalone SSE stream or pending request is active.
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Once the server exceeds MAX_QUEUED_SERVER_MESSAGES without a standalone SSE stream,
    // the session closes itself and subsequent requests receive 404.
    await vi.waitFor(
      async () => {
        const probe = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: auth,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Session-Id": sessionId!,
          },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
          signal: AbortSignal.timeout(500),
        });
        expect(probe.status).toBe(404);
      },
      { timeout: 5_000 },
    );
  });
});

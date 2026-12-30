import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PEER_COMPUTER_SETTINGS_FILE } from "@codexhost/shared-contracts";
import { driverLaunch, isPermissionsPending } from "../src/peer-computer-driver.ts";
import { PeerComputerService, servePeerComputer } from "../src/peer-computer-http.ts";

async function withService(
  settings: Record<string, unknown> | undefined,
  run: (post: (body: unknown, method?: string) => Promise<[number, unknown]>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "codexhost-peer-computer-"));
  if (settings) await writeFile(join(dir, PEER_COMPUTER_SETTINGS_FILE), JSON.stringify(settings));
  const service = new PeerComputerService(dir);
  const server = createServer((req, res) => void servePeerComputer(req, res, service));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/api/peer/v1/computer`;
  try {
    await run(async (body, method = "POST") => {
      const response = await fetch(url, {
        method,
        ...(method === "POST"
          ? { body: typeof body === "string" ? body : JSON.stringify(body) }
          : {}),
      });
      return [response.status, await response.json()];
    });
  } finally {
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

test("a computer without the owner opt-in reports its state but refuses control", async () => {
  await withService(undefined, async (post) => {
    assert.deepEqual(await post({ operation: "status", hopCount: 1 }), [
      200,
      { ok: true, value: { enabled: false, driverVersion: null, platform: process.platform } },
    ]);
    for (const request of [
      { operation: "tools", hopCount: 1 },
      { operation: "call", hopCount: 1, tool: "list_windows", arguments: {} },
    ]) {
      const [status, body] = await post(request);
      assert.equal(status, 200);
      assert.deepEqual((body as { error: { code: string } }).error.code, "disabled");
    }
  });
});

test("malformed, oversized and relayed requests never reach the driver", async () => {
  await withService({ version: 1, enabled: true, updatedAt: 0 }, async (post) => {
    const cases: Array<[unknown, string | undefined, number]> = [
      [undefined, "GET", 405],
      ["{", undefined, 400],
      [{ operation: "call", hopCount: 1 }, undefined, 400],
      [{ operation: "tools", hopCount: 1, tool: "click" }, undefined, 400],
      [{ operation: "tools", hopCount: 2 }, undefined, 403],
      ["x".repeat(256 * 1024 + 1), undefined, 413],
    ];
    for (const [body, method, expected] of cases) {
      const [status, reply] = await post(body, method);
      assert.equal(status, expected, JSON.stringify(body)?.slice(0, 60));
      assert.equal((reply as { error: { code: string } }).error.code, "invalidRequest");
    }
  });
});

test("an enabled computer with a missing driver reports driverMissing", async () => {
  await withService(
    {
      version: 1,
      enabled: true,
      updatedAt: 0,
      driverPath: join(tmpdir(), "codexhost-missing-cua-driver"),
    },
    async (post) => {
      const [status, body] = await post({ operation: "tools", hopCount: 1 });
      assert.equal(status, 200);
      assert.equal((body as { error: { code: string } }).error.code, "driverMissing");
    },
  );
});

test("macOS relays to CuaDriver.app while other platforms own the runtime", () => {
  const help = "Options:\n  --direct  Own the runtime\n  --legacy-mcp";
  assert.deepEqual(driverLaunch("darwin", help), {
    args: ["mcp", "--legacy-mcp"],
    embedded: false,
  });
  for (const platform of ["win32", "linux"] as const) {
    assert.deepEqual(driverLaunch(platform, help), {
      args: ["mcp", "--legacy-mcp", "--direct"],
      embedded: true,
    });
  }
  assert.deepEqual(driverLaunch("win32", "--legacy-mcp"), {
    args: ["mcp", "--legacy-mcp"],
    embedded: false,
  });
  const text = (value: string) => [{ type: "text", text: value }];
  assert.equal(isPermissionsPending({ isError: true, content: text("permissions_pending") }), true);
  assert.equal(isPermissionsPending({ content: text("permissions_pending") }), false);
  assert.equal(
    isPermissionsPending({ isError: true, content: text("direct_capture_consent_required") }),
    false,
  );
});

import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { HOST_EXTENSIONS_RPC } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  consoleHostDescriptorDirectory,
  startConsoleControlServer,
  type ConsoleHostDescriptor,
} from "../src/console-control-server.js";

let dataDirectory: string;

beforeEach(async () => {
  dataDirectory = await mkdtemp(path.join(os.tmpdir(), "codexhost-console-control-"));
});

afterEach(async () => {
  await rm(dataDirectory, { recursive: true, force: true });
});

describe("Host console channel", () => {
  it("publishes a private descriptor and forwards authorized requests", async () => {
    const target = {
      handleConsoleRequest: vi.fn(async (method: string) => ({ result: { method } })),
    };
    const environment = {
      CODEXHOST_DATA_DIR: dataDirectory,
      CODEXHOST_HOST_RUNTIME_PATH: path.join(dataDirectory, "app", "host-runtime.mjs"),
    };
    const server = await startConsoleControlServer({
      target,
      environment,
      pid: 4242,
      nativeCodexHomeScope: "shared",
    });
    try {
      expect(server.descriptorPath).toBe(
        path.join(consoleHostDescriptorDirectory(environment), "host-4242.json"),
      );
      const descriptor = JSON.parse(
        await readFile(server.descriptorPath, "utf8"),
      ) as ConsoleHostDescriptor;
      expect(descriptor).toMatchObject({
        schemaVersion: 1,
        pid: 4242,
        nativeCodexHomeScope: "shared",
        runtimePath: environment.CODEXHOST_HOST_RUNTIME_PATH,
      });
      if (process.platform !== "win32") {
        expect((await stat(server.descriptorPath)).mode & 0o777).toBe(0o600);
      }
      const url = `http://127.0.0.1:${descriptor.port}/rpc`;
      const body = JSON.stringify({ method: "codexhost/account/list", params: {} });

      expect((await fetch(url, { method: "POST", body })).status).toBe(401);
      expect(
        (
          await fetch(url, {
            method: "POST",
            headers: { authorization: `Bearer ${"0".repeat(64)}` },
            body,
          })
        ).status,
      ).toBe(401);
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${descriptor.token}` },
        body,
      });
      expect(await response.json()).toEqual({ result: { method: "codexhost/account/list" } });
      expect(target.handleConsoleRequest).toHaveBeenCalledWith("codexhost/account/list", {});

      const upload = `http://127.0.0.1:${descriptor.port}/extensions/rpc`;
      const headers = { authorization: `Bearer ${descriptor.token}` };
      const params = { source: { type: "zip", base64: "AAAA".repeat(300_000) } };
      const uploadBody = JSON.stringify({ method: HOST_EXTENSIONS_RPC.install, params });
      expect((await fetch(upload, { method: "POST", body: uploadBody })).status).toBe(401);
      expect((await fetch(upload, { method: "POST", body, headers })).status).toBe(400);
      expect(
        await (await fetch(upload, { method: "POST", body: uploadBody, headers })).json(),
      ).toEqual({
        result: { method: HOST_EXTENSIONS_RPC.install },
      });
      expect(target.handleConsoleRequest).toHaveBeenLastCalledWith(
        HOST_EXTENSIONS_RPC.install,
        params,
      );
    } finally {
      await server.close();
    }
    await expect(stat(server.descriptorPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("streams authenticated display and Harness inspection invalidations", async () => {
  const { ClientChannelEvents } = await import("../src/client-channel-events.js");
  const events = new ClientChannelEvents();
  const server = await startConsoleControlServer({
    environment: { CODEXHOST_DATA_DIR: dataDirectory },
    target: { clientEvents: events, handleConsoleRequest: async () => ({ result: {} }) },
  });
  const controller = new AbortController();
  try {
    const descriptor = JSON.parse(
      await readFile(server.descriptorPath, "utf8"),
    ) as ConsoleHostDescriptor;
    const url = `http://127.0.0.1:${descriptor.port}/display-events`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${descriptor.token}` },
      signal: controller.signal,
    });
    if (!response.body) throw new Error("Missing event stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain('"type":"hello"');
    events.displaySettingsChanged();
    expect(decoder.decode((await reader.read()).value)).toContain(
      '"type":"display-settings-changed"',
    );
    events.harnessInspectionChanged("pi");
    const inspection = decoder.decode((await reader.read()).value);
    expect(inspection).toContain("event: harness-inspection-changed\n");
    expect(inspection).toContain('"harnessId":"pi"');
    controller.abort();
  } finally {
    controller.abort();
    await server.close();
  }
});

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ ids: new Set<number>(), types: [] as string[], next: 0 }));
vi.mock("electron", () => ({
  powerSaveBlocker: {
    start: (type: string) => {
      held.types.push(type);
      held.ids.add(++held.next);
      return held.next;
    },
    stop: (id: number) => held.ids.delete(id),
  },
}));

import {
  KEEP_AWAKE_POLL_MS,
  KeepAwakeController,
  SHELL_ACTIVE_WORK_PATH,
} from "../../src/main/core/keep-awake.js";
import { SHELL_KEEP_AWAKE_FILE } from "../../src/shared/contracts.js";

describe("KeepAwakeController", () => {
  let dataDir: string;
  let server: http.Server;
  let login: string;
  let reply: { status: number; body: string };
  let requests = 0;
  let controller: KeepAwakeController | undefined;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhost-keep-awake-"));
    reply = { status: 200, body: '{"active":true}' };
    requests = 0;
    held.ids.clear();
    held.types.length = 0;
    server = http.createServer((request, response) => {
      requests += 1;
      const authorized =
        request.url === SHELL_ACTIVE_WORK_PATH && request.headers.authorization === "Bearer secret";
      response.writeHead(authorized ? reply.status : 403).end(reply.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    login = `http://127.0.0.1:${(server.address() as AddressInfo).port}/?token=secret`;
  });

  afterEach(async () => {
    controller?.dispose();
    controller = undefined;
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const start = () => (controller = KeepAwakeController.start(dataDir, () => login));
  const nextPoll = async () => {
    const before = requests;
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(KEEP_AWAKE_POLL_MS);
      expect(requests).toBeGreaterThan(before);
    });
  };

  it("blocks only idle sleep while a task runs and releases when it ends or the service fails", async () => {
    start();
    await vi.waitFor(() => expect(held.ids.size).toBe(1));
    expect(held.types).toEqual(["prevent-app-suspension"]);

    await nextPoll();
    expect(held.ids.size).toBe(1);

    reply = { status: 200, body: '{"active":false}' };
    await nextPoll();
    await vi.waitFor(() => expect(held.ids.size).toBe(0));

    reply = { status: 200, body: '{"active":true}' };
    await nextPoll();
    await vi.waitFor(() => expect(held.ids.size).toBe(1));

    reply = { status: 503, body: "" };
    await nextPoll();
    await vi.waitFor(() => expect(held.ids.size).toBe(0));
  });

  it("releases at once when turned off and remembers the choice", async () => {
    expect(start().getEnabled()).toBe(true);
    await vi.waitFor(() => expect(held.ids.size).toBe(1));

    expect(controller!.setEnabled(false)).toBe(false);
    expect(held.ids.size).toBe(0);
    controller!.dispose();

    const settled = requests;
    expect(start().getEnabled()).toBe(false);
    await vi.advanceTimersByTimeAsync(KEEP_AWAKE_POLL_MS * 2);
    expect(requests).toBe(settled);

    controller!.setEnabled(true);
    await vi.waitFor(() => expect(held.ids.size).toBe(1));
    controller!.dispose();
    expect(held.ids.size).toBe(0);
  });

  it("falls back to on when the saved setting is corrupt", () => {
    fs.writeFileSync(path.join(dataDir, SHELL_KEEP_AWAKE_FILE), "{broken");
    expect(start().getEnabled()).toBe(true);
  });
});

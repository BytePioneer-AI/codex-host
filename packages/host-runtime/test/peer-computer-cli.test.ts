import childProcess from "node:child_process";
import { promisify } from "node:util";
import { readdir } from "node:fs/promises";
import { generateKeyPairSync, createHash } from "node:crypto";
import { realpath, mkdir, writeFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { Readable } from "node:stream";
import { peerDelegationBridgeDirectory } from "../src/remote-peer-delegation.js";
import * as images from "../src/peer-computer-images.js";
import { cleanupComputerImages } from "../src/peer-computer-images.js";
import { runComputerCli, saveImageContent } from "../src/peer-computer-cli.js";

describe("computer CLI output", () => {
  it("writes screenshots to local files and keeps only their path in the result", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "image-fixture-"));
    const original = childProcess.execFile;
    const env = { CODEXHOST_LAUNCHER_EXECUTABLE: process.execPath };
    const protect = vi.fn(async (file: string, args: string[]) => {
      expect(file).toBe(process.execPath);
      expect(args.slice(0, 3)).toEqual(["internal", "computer-files", "private-dir"]);
      expect(await readdir(args[3]!)).toEqual([]);
    });
    if (process.platform === "win32")
      childProcess.execFile = Object.assign(
        () => {
          throw new Error("Expected async launcher");
        },
        { [promisify.custom]: protect },
      ) as unknown as typeof original;
    try {
      const pixels = Buffer.from("not really a png");
      const saved = (await saveImageContent(
        {
          content: [
            { type: "text", text: "window state" },
            { type: "image", data: pixels.toString("base64"), mimeType: "image/png" },
          ],
          structuredContent: { windows: 1 },
        },
        "remote-peer:abc/../x",
        base,
        env,
      )) as { content: Array<Record<string, unknown>>; structuredContent: unknown };

      expect(saved.structuredContent).toEqual({ windows: 1 });
      expect(saved.content[0]).toEqual({ type: "text", text: "window state" });
      const image = saved.content[1] as { path: string };
      expect(saved.content[1]).toMatchObject({
        type: "image",
        mimeType: "image/png",
        bytes: pixels.byteLength,
      });
      expect(saved.content[1]).not.toHaveProperty("data");
      expect(image.path).toMatch(
        /[\\/]codexhost-computer-[\w-]+[\\/]remote-peer_abc____x-\d+-0\.png$/u,
      );
      expect(await readFile(image.path)).toEqual(pixels);
      if (process.platform !== "win32") {
        expect((await stat(image.path)).mode & 0o077).toBe(0);
        expect((await stat(path.dirname(image.path))).mode & 0o077).toBe(0);
      }
      const other = path.join(base, "codexhost-computer-abcdef");
      await mkdir(other);
      await cleanupComputerImages(base, Date.now() + 86401000);
      await expect(stat(image.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(other)).isDirectory()).toBe(true);
      if (process.platform === "win32") {
        expect(protect).toHaveBeenCalledOnce();
        protect.mockRejectedValueOnce(new Error("ACL denied"));
        await expect(
          saveImageContent({ content: [{ type: "image", data: "YWJj" }] }, "peer", base, env),
        ).rejects.toThrow("ACL denied");
      }
      await expect(
        saveImageContent(
          { content: [{ type: "image", data: "YWJj" }] },
          "a".repeat(300),
          base,
          env,
        ),
      ).rejects.toThrow();
      expect(await readdir(base)).toEqual(["codexhost-computer-abcdef"]);
    } finally {
      childProcess.execFile = original;
      await rm(base, { recursive: true, force: true });
    }
  });

  it("targets the configured Web directory and rejects ambiguous local flags", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "computer-owner-"));
    const environment = { CODEXHOST_DATA_DIR: root, CODEXHOST_WEB_DATA: path.join(root, "custom") };
    const dir = peerDelegationBridgeDirectory(environment);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "bridge-4101.json"),
      JSON.stringify({
        version: 1,
        pid: process.pid,
        instanceId: "test",
        startedAt: 1,
        endpoint: "http://127.0.0.1:4101",
        token: "a".repeat(64),
      }),
      { mode: 0o600 },
    );
    const makeKey = () =>
      generateKeyPairSync("ed25519")
        .publicKey.export({ type: "spki", format: "der" })
        .toString("base64");
    const publicKey = makeKey();
    const keys: Record<string, string> = { test: makeKey(), second: makeKey() };
    const confirm = (id: string) =>
      createHash("sha256").update(Buffer.from(keys[id]!, "base64")).digest("hex");
    const run = (command: string, ...args: string[]) =>
      runComputerCli({
        command,
        arguments: args,
        environment,
        fetchImpl: async (_, init) => {
          const id = JSON.parse(String(init?.body)).hostId.split(":")[1];
          return Response.json({
            directory: environment.CODEXHOST_WEB_DATA,
            nodeId: "owner",
            publicKey,
            workspaceRoots: [root],
            peer: { nodeId: id, label: id, publicKey: keys[id] },
          });
        },
      });
    try {
      await expect(run("enable", "--host", "remote-peer:x")).rejects.toThrow();
      await expect(run("disable", "--data", root, "--data", root)).rejects.toThrow();
      await mkdir(environment.CODEXHOST_WEB_DATA, { recursive: true });
      await writeFile(
        path.join(environment.CODEXHOST_WEB_DATA, "peer-computer-use-v1.json"),
        JSON.stringify({ version: 1, enabled: true }),
      );
      expect(JSON.parse(await run("local-status"))).toMatchObject({
        enabled: false,
        pendingReauthorization: true,
      });
      await expect(run("enable", "--gui", "--peer", "remote-peer:test")).rejects.toThrow(
        confirm("test"),
      );
      expect(
        path.dirname(
          JSON.parse(
            await run(
              "enable",
              "--gui",
              "--peer",
              "remote-peer:test",
              "--confirm-fingerprint",
              confirm("test"),
            ),
          ).settingsFile,
        ),
      ).toBe(environment.CODEXHOST_WEB_DATA);
      expect(JSON.parse(await run("local-status", "--data", root)).enabled).toBe(false);
      expect(JSON.parse(await run("local-status")).enabled).toBe(true);
      const next = JSON.parse(
        await run(
          "enable",
          "--full",
          "--peer",
          "remote-peer:second",
          "--confirm-fingerprint",
          confirm("second"),
          "--allow-root",
          dir,
        ),
      );
      expect(next.peers.test.capabilities.terminal).toBe(false);
      expect(next.peers.second.capabilities.clipboard).toBe(false);
      expect(next.peers.second.allowedRoots).toEqual([await realpath(dir)]);
      expect(next.warning).toContain("OS user");
      const snapshot = JSON.parse(await run("enable", "--files", "--peer", "remote-peer:second"));
      expect(snapshot.peers.second.grantId).not.toBe(next.peers.second.grantId);
      expect(snapshot.peers.test.grantId).toBe(next.peers.test.grantId);
      expect(snapshot.peers.second.allowedRoots).toEqual([await realpath(root)]);
      const combined = JSON.parse(
        await run(
          "enable",
          "--files",
          "--peer",
          "remote-peer:second",
          "--allow-root",
          dir,
          "--include-workspaces",
        ),
      );
      expect(combined.peers.second.allowedRoots).toEqual([
        await realpath(dir),
        await realpath(root),
      ]);
      await run("revoke", "--peer", "remote-peer:test");
      await expect(run("revoke", "--peer", "remote-peer:test")).rejects.toThrow(/No authorization/);
      expect(Object.keys(JSON.parse(await run("local-status")).peers)).toEqual(["second"]);
      await run("disable");
      expect(JSON.parse(await run("local-status")).enabled).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it("routes stdin to the unique owner and never sends a call for ambiguous targets", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "computer-bridge-"));
  const environment = {
    CODEXHOST_DATA_DIR: root,
    CODEXHOST_LAUNCHER_EXECUTABLE: path.join(root, "native launcher.exe"),
  };
  const dir = peerDelegationBridgeDirectory(environment);
  try {
    await mkdir(dir, { recursive: true });
    for (const port of [4101, 4102]) {
      await writeFile(
        path.join(dir, `bridge-${port}.json`),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          instanceId: String(port),
          startedAt: port,
          endpoint: `http://127.0.0.1:${port}`,
          token: "a".repeat(64),
        }),
        { mode: 0o600 },
      );
    }
    const hostId = "remote-peer:desktop";
    const calls: string[] = [];
    let forwardedTimeout: number | undefined;
    let duplicate = false;
    const run = (
      command = "call",
      args = ["click", "--host", hostId, "--args-file", "-", "--timeout", "10"],
    ) =>
      runComputerCli({
        command,
        arguments: args,
        environment,
        stdin: Readable.from(['{"x":12}']),
        fetchImpl: async (url, init) => {
          const port = new URL(String(url)).port;
          const body = JSON.parse(String(init?.body));
          if (body.operation === "hosts") {
            await new Promise((resolve) => setTimeout(resolve, 25));
            return Response.json({
              ok: true,
              value: {
                hosts:
                  duplicate || port === "4101"
                    ? [
                        {
                          hostId,
                          displayName: "Desktop",
                          online: true,
                          state: "connected",
                          delegation: false,
                          projects: [],
                        },
                      ]
                    : [],
              },
            });
          }
          if (command !== "call") return Response.json({ ok: true, value: body });
          forwardedTimeout = body.timeoutMs;
          calls.push(port);
          return Response.json({
            ok: true,
            value: { content: [], structuredContent: body.arguments },
          });
        },
      });
    const save = vi.spyOn(images, "saveImageContent");
    try {
      expect(JSON.parse(await run())).toMatchObject({ structuredContent: { x: 12 } });
      expect(forwardedTimeout).toBeGreaterThan(0);
      expect(forwardedTimeout).toBeLessThanOrEqual(9_980);
      expect(save).toHaveBeenCalledWith(expect.anything(), hostId, undefined, environment);
    } finally {
      save.mockRestore();
    }
    for (const text of ["---\ntitle: x", "--help", "--data", "--recursive"]) {
      const args = ["write", "--host", hostId, "--path", "/file", "--text", text];
      expect(JSON.parse(await run("files", args))).toMatchObject({
        text,
        encoding: "utf8",
        recursive: false,
      });
    }
    const exec = await run("exec", ["--command", "--help", "--host", hostId]);
    expect(JSON.parse(exec)).toMatchObject({ command: "--help" });
    await expect(run("files", ["write", "--host", hostId, "--text"])).rejects.toThrow(
      "--text needs a value",
    );
    duplicate = true;
    await expect(run()).rejects.toThrow("Multiple local Web instances");
    expect(calls).toEqual(["4101"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import {
  chromeExtensionEndpointFilePath,
  chromeExtensionUnixSocketPath,
} from "./chrome-extension-native-host.ts";

export interface ChromeBridgeEndpointOptions {
  readonly dataDirectory: string;
  readonly mode?: "unix" | "tcp" | undefined;
  readonly socketPath?: string | undefined;
  readonly connectFilePath?: string | undefined;
}

async function prepareSocket(socketPath: string): Promise<void> {
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  const existing = await lstat(socketPath).catch(() => null);
  if (!existing?.isSocket()) return;
  const alive = await new Promise<boolean>((resolve) => {
    const probe = createConnection(socketPath);
    function finish(active: boolean) {
      probe.destroy();
      resolve(active);
    }
    probe.setTimeout(300, () => finish(true));
    probe.once("connect", () => finish(true));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
  });
  if (alive) {
    throw new Error(
      `Chrome extension IPC socket "${socketPath}" is already in use by another CodexHost instance.`,
    );
  }
  await unlink(socketPath).catch(() => undefined);
}

export async function listenChromeBridgeEndpoint(
  options: ChromeBridgeEndpointOptions,
  accept: (socket: Socket, secret: string | null) => void,
) {
  const mode = options.mode ?? (process.platform === "win32" ? "tcp" : "unix");
  const file = options.connectFilePath ?? chromeExtensionEndpointFilePath(options.dataDirectory);
  const socketPath = options.socketPath ?? chromeExtensionUnixSocketPath(options.dataDirectory);
  const host = "127.0.0.1";
  const secret = mode === "tcp" ? randomBytes(32).toString("hex") : null;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if (mode === "unix") await prepareSocket(socketPath);

  const server = createServer((socket) => accept(socket, secret));
  const temp = `${file}.${randomBytes(12).toString("hex")}.tmp`;
  let content: string;
  let address: string;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(mode === "unix" ? { path: socketPath } : { host, port: 0 }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const bound = server.address();
    if (!bound) throw new Error("Chrome bridge has no listening address");
    const base = { schemaVersion: 1, pid: process.pid };
    if (typeof bound === "string") {
      await chmod(socketPath, 0o600);
      address = socketPath;
      content = JSON.stringify({ ...base, transport: "unix", socketPath });
    } else {
      address = `${host}:${bound.port}`;
      content = JSON.stringify({ ...base, transport: "tcp", host, port: bound.port, secret });
    }
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    server.close();
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  server.on("error", () => {
    // Individual connections handle their own transport errors.
  });
  return {
    address,
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      const current = await readFile(file, "utf8").catch(() => null);
      if (current === content) await unlink(file).catch(() => undefined);
      await closed;
    },
  };
}

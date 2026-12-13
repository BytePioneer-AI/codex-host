import type { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { Writable } from "node:stream";

import {
  OfficialStartupError,
  appendOfficialStderrHint,
  classifyOfficialStderrHint,
  officialStartupReason,
} from "../official-process-lifecycle.js";
import { officialLoopbackListenerArguments } from "../remote-app-server.js";
import {
  createLoopbackOfficialAppServerListener,
  createRemoteOfficialAppServerListener,
} from "../remote-official-app-server.js";
import { createRemoteOfficialAppServerConnection } from "../remote-official-connection.js";
import type { OwnedOfficialBackend } from "./official-runtime-owner.js";

interface LaunchOptions {
  stockCodexPath: string;
  arguments: string[];
  environment: NodeJS.ProcessEnv;
}

const MAX_STARTUP_STDERR_BYTES = 8_192;

/** One private listener with independent native clients, not per-account listeners. */
export function createOwnedLoopbackBackend(input: {
  cwd?: string;
  stockCodexPath: string;
  arguments: readonly string[];
  environment: NodeJS.ProcessEnv;
  spawnOfficial?: typeof spawn;
}): OwnedOfficialBackend {
  const capabilityToken = randomBytes(32).toString("base64url");
  let startupStderr = "";
  let captureStartupStderr = true;
  const listener = createLoopbackOfficialAppServerListener({
    ...input,
    arguments: [
      ...officialLoopbackListenerArguments(input.arguments),
      "--ws-auth",
      "capability-token",
      "--ws-token-sha256",
      createHash("sha256").update(capabilityToken).digest("hex"),
    ],
    // Managed stderr may carry credential-bearing errors. Never forward raw bytes;
    // keep only a bounded startup buffer for allowlisted failure classification.
    diagnosticOutput: new Writable({
      write(chunk, _encoding, callback) {
        if (captureStartupStderr && startupStderr.length < MAX_STARTUP_STDERR_BYTES) {
          const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          startupStderr += text.slice(0, MAX_STARTUP_STDERR_BYTES - startupStderr.length);
        }
        callback();
      },
    }),
  });
  let endpoint: string | undefined;
  return {
    get processId() {
      return listener.processId;
    },
    closed: listener.closed,
    async start() {
      try {
        endpoint = await listener.listen();
      } catch (error) {
        const baseReason = officialStartupReason(error);
        const classified = appendOfficialStderrHint(
          baseReason,
          classifyOfficialStderrHint(startupStderr),
        );
        if (classified !== baseReason) {
          throw new OfficialStartupError(classified);
        }
        throw error;
      } finally {
        captureStartupStderr = false;
        startupStderr = "";
      }
    },
    async connect() {
      if (!endpoint) throw new Error("Official listener is not ready");
      return createRemoteOfficialAppServerConnection(endpoint, { capabilityToken });
    },
    async stop() {
      endpoint = undefined;
      await listener.close();
    },
  };
}

/** Unix transport is distinct from deployment policy; account management remains
 * gated on its separately verified native process/storage capabilities. */
export function createOwnedUnixBackend(
  input: LaunchOptions & {
    diagnosticOutput: Writable;
    socketPath: string;
    spawnOfficial?: typeof spawn;
    closeTimeoutMs?: number;
  },
): OwnedOfficialBackend {
  const listener = createRemoteOfficialAppServerListener(input);
  let ready = false;
  return {
    get processId() {
      return listener.processId;
    },
    closed: listener.closed,
    async start() {
      await listener.listen();
      ready = true;
    },
    async connect() {
      if (!ready) throw new Error("Official listener is not ready");
      return createRemoteOfficialAppServerConnection(input.socketPath);
    },
    async stop() {
      ready = false;
      await listener.close();
    },
  };
}

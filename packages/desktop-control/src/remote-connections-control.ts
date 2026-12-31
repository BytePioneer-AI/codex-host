import { createConnection } from "node:net";
import { rendererRemoteSession } from "./renderer-remote-sessions.js";
import { rendererRemoteDelivery } from "./renderer-remote-delivery.js";
import {
  DESKTOP_REMOTE_SESSION_HOST_ID,
  REMOTE_THREAD_REPLY_MAX_BYTES,
  REMOTE_THREAD_CONTROL_TIMEOUT_MS,
  remoteConnectionsReplySchema,
  remoteConnectionsRequestSchema,
  type RemoteConnectionsReply,
  type RemoteConnectionsRequest,
} from "@codexhost/shared-contracts";

const MAX_REPLY_BYTES = 1024 * 1024;

/** Fixed renderer API; user input is data, never executable JavaScript. */
export function remoteConnectionsExpression(input: RemoteConnectionsRequest): string {
  const request = remoteConnectionsRequestSchema.parse(input);
  if (request.action === "session")
    return `(async () => { try { return {result:await (${rendererRemoteSession.toString()})(window,${JSON.stringify(request.operation)},${rendererRemoteDelivery.toString()},${DESKTOP_REMOTE_SESSION_HOST_ID.toString()})}; } catch(error) {return {error:{code:typeof error?.code === "number" ? error.code : -32603,message:String(error?.message ?? error)}};} })()`;
  return `(async () => {
    try {
      const api = window.__codexhostRendererBindingProbeV1;
      if (!api?.remoteConnections) return {error:{code:-32090,message:"Remote connection management is unavailable. Restart Codex through codexhost"}};
      return {result:await api.remoteConnections(${JSON.stringify(request)})};
    } catch (error) {
      return {error:{code:typeof error?.code === "number" ? error.code : -32603,message:String(error?.message ?? error)}};
    }
  })()`;
}

/** The Host uses the Launcher's authenticated loopback Controller channel. */
export async function requestDesktopRemoteConnections(
  environment: NodeJS.ProcessEnv,
  input: unknown,
  timeoutMs?: number,
): Promise<RemoteConnectionsReply> {
  const request = remoteConnectionsRequestSchema.safeParse(input);
  if (!request.success)
    return { error: { code: -32602, message: "Invalid remote connection request" } };
  const readThread = request.data.action === "read-thread" || request.data.action === "session";
  const maxReplyBytes = readThread ? REMOTE_THREAD_REPLY_MAX_BYTES : MAX_REPLY_BYTES;
  const deadline = timeoutMs ?? (readThread ? REMOTE_THREAD_CONTROL_TIMEOUT_MS : 30_000);
  const port = Number(environment.CODEXHOST_CONTROL_PORT);
  const nonce = environment.CODEXHOST_CONTROL_NONCE;
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !nonce ||
    !/^[0-9a-f]{32}$/u.test(nonce)
  )
    return {
      error: {
        code: -32090,
        message: "Remote connection management is unavailable. Restart Codex through codexhost",
      },
    };
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const chunks: string[] = [];
    let replyBytes = 0;
    let settled = false;
    const finish = (reply: RemoteConnectionsReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const fail = (): void =>
      finish({
        error: {
          code: -32090,
          message: "Remote connection management is unavailable. Restart Codex through codexhost",
        },
      });
    const timer = setTimeout(
      () =>
        finish({
          error: {
            code: -32093,
            message: "Remote connection request timed out. Refresh before retrying",
          },
        }),
      deadline,
    );
    socket.setEncoding("utf8");
    socket.once("error", fail);
    socket.once("close", () => {
      if (!settled) fail();
    });
    socket.once("connect", () => socket.write(`REMOTE ${nonce} ${JSON.stringify(request.data)}\n`));
    socket.on("data", (chunk: string) => {
      if (settled) return;
      replyBytes += Buffer.byteLength(chunk, "utf8");
      if (replyBytes > maxReplyBytes) {
        finish({
          error: {
            code: -32094,
            message:
              "Controller reply exceeds the response byte limit; request fewer messages or a smaller result",
          },
        });
        return;
      }
      const end = chunk.indexOf("\n");
      chunks.push(end < 0 ? chunk : chunk.slice(0, end));
      if (end < 0) return;
      const body = chunks.join("");
      if (body === "rejected") {
        finish({
          error: {
            code: -32096,
            message:
              "Desktop Controller rejected the request. Check the connection configuration, update codexhost, and reopen CodexHost Desktop.",
          },
        });
        return;
      }
      try {
        finish(remoteConnectionsReplySchema.parse(JSON.parse(body)));
      } catch {
        fail();
      }
    });
  });
}

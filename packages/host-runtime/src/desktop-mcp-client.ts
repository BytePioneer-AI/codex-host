import { Agent, request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import type { Readable, Writable } from "node:stream";

export const MAX_MCP_REQUEST_BYTES = 16 * 1024 * 1024;
const TERMINATE_SESSION_TIMEOUT_MS = 2_000;
const SSE_RECONNECT_DEFAULT_MS = 1_000;
const SSE_RECONNECT_MAX_MS = 5_000;
const SSE_RECONNECT_MAX_ATTEMPTS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerValue(headers: IncomingMessage["headers"], name: string): string | undefined {
  const value = headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function createSseParser(
  onEvent: (event: { data: string; id?: string }) => void,
  onOverflow: () => void,
  onRetry?: (retryMs: number) => void,
  maxBytes = MAX_MCP_REQUEST_BYTES,
) {
  const decoder = new TextDecoder("utf-8");
  let remainder = "";
  let remainderBytes = 0;
  let dataLines: string[] = [];
  let dataBytes = 0;
  let eventId: string | undefined;
  let overflowed = false;

  const failOverflow = () => {
    overflowed = true;
    remainder = "";
    remainderBytes = 0;
    dataLines = [];
    dataBytes = 0;
    eventId = undefined;
    onOverflow();
  };

  const dispatch = () => {
    if (dataLines.length > 0) {
      onEvent({
        data: dataLines.join("\n"),
        ...(eventId !== undefined ? { id: eventId } : {}),
      });
    }
    dataLines = [];
    dataBytes = 0;
    eventId = undefined;
  };

  const processLine = (rawLine: string) => {
    if (overflowed) return;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      dataBytes += (dataLines.length > 0 ? 1 : 0) + Buffer.byteLength(value, "utf8");
      if (dataBytes > maxBytes) {
        failOverflow();
        return;
      }
      dataLines.push(value);
    } else if (field === "id" && !value.includes("\0")) {
      eventId = value;
    } else if (field === "retry" && /^\d+$/u.test(value)) {
      onRetry?.(Number(value));
    }
  };

  return {
    push(chunk: Buffer | Uint8Array): void {
      if (overflowed) return;
      const decoded = decoder.decode(chunk, { stream: true });
      remainder += decoded;
      remainderBytes += Buffer.byteLength(decoded, "utf8");
      let start = 0;
      let index: number;
      while ((index = remainder.indexOf("\n", start)) !== -1) {
        processLine(remainder.slice(start, index));
        if (overflowed) return;
        start = index + 1;
      }
      if (start > 0) {
        remainder = remainder.slice(start);
        remainderBytes = Buffer.byteLength(remainder, "utf8");
      }
      if (remainderBytes > maxBytes) {
        failOverflow();
      }
    },
    end(): void {
      // Flush the decoder only; per WHATWG SSE, incomplete events without a blank line are discarded.
      decoder.decode();
      remainder = "";
      remainderBytes = 0;
      dataLines = [];
      dataBytes = 0;
      eventId = undefined;
    },
  };
}

function writeLine(stream: Writable, line: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    if (stream.destroyed || stream.writableEnded) {
      reject(new Error("Desktop MCP output stream is closed"));
      return;
    }
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Desktop MCP output stream closed"));
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.off("error", onError);
      stream.off("close", onClose);
      stream.off("drain", onDrain);
      signal.removeEventListener("abort", onAbort);
    };
    stream.once("error", onError);
    stream.once("close", onClose);
    const ok = stream.write(`${line}\n`, "utf8");
    if (ok) {
      cleanup();
      resolve();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
      stream.once("drain", onDrain);
    }
  });
}

/**
 * Lightweight zero-dependency Streamable HTTP MCP stdio client used beneath
 * Codex CLI so each MCP child does not load the full Host Runtime bundle.
 */
export async function runDesktopMcpClient(
  arguments_: string[],
  streams: { input: Readable; output: Writable } = {
    input: process.stdin,
    output: process.stdout,
  },
  options: { terminateTimeoutMs?: number } = {},
): Promise<number> {
  const [rawUrl, authorization] = arguments_;
  if (!rawUrl || !authorization) throw new Error("Desktop MCP connection is unavailable");
  const targetUrl = new URL(rawUrl);
  if (
    targetUrl.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(targetUrl.hostname)
  )
    throw new Error("Desktop MCP client requires a loopback HTTP endpoint");

  const agent = new Agent({ keepAlive: true });
  const activeRequests = new Set<ClientRequest>();
  const activeResponses = new Set<IncomingMessage>();
  const shutdownController = new AbortController();
  const done = Promise.withResolvers<number>();
  let closed = false;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let lastEventId: string | undefined;
  let initializing: Promise<void> | undefined;
  let standaloneRequest: ClientRequest | undefined;
  let standaloneReconnectTimer: NodeJS.Timeout | undefined;
  let standaloneAttempts = 0;
  let standaloneRetryMs = SSE_RECONNECT_DEFAULT_MS;
  let pendingWrites = 0;
  let outputPaused = false;
  let outputChain = Promise.resolve();

  const finish = (code: number) => {
    if (closed) return;
    closed = true;
    done.resolve(code);
  };
  const fail = () => finish(1);

  const pauseResponses = () => {
    if (outputPaused) return;
    outputPaused = true;
    for (const res of activeResponses) res.pause();
  };
  const resumeResponses = () => {
    if (!outputPaused) return;
    outputPaused = false;
    for (const res of activeResponses) {
      if (!res.destroyed) res.resume();
    }
  };
  const trackResponse = (res: IncomingMessage) => {
    activeResponses.add(res);
    if (outputPaused) res.pause();
    const untrack = () => activeResponses.delete(res);
    res.once("end", untrack);
    res.once("close", untrack);
    res.once("error", untrack);
  };

  const emitPayload = (
    rawJson: string,
    isInitialize: boolean,
    onItem?: (item: unknown) => void,
  ): void => {
    const trimmed = rawJson.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      fail();
      return;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      onItem?.(item);
      if (isInitialize && isRecord(item) && isRecord(item.result)) {
        const version = item.result.protocolVersion;
        if (typeof version === "string" && version.length > 0) protocolVersion = version;
      }
      const serialized = JSON.stringify(item);
      pendingWrites += 1;
      if (pendingWrites > 1) pauseResponses();
      outputChain = outputChain
        .then(() => {
          if (shutdownController.signal.aborted) return undefined;
          const writing = writeLine(streams.output, serialized, shutdownController.signal);
          if (streams.output.writableNeedDrain) pauseResponses();
          return writing;
        })
        .catch(fail)
        .finally(() => {
          pendingWrites -= 1;
          if (pendingWrites === 0 && !closed) resumeResponses();
        });
    }
  };

  const baseHeaders = (): Record<string, string> => ({
    Authorization: authorization,
    ...(sessionId !== undefined ? { "Mcp-Session-Id": sessionId } : {}),
    ...(protocolVersion !== undefined ? { "MCP-Protocol-Version": protocolVersion } : {}),
  });

  const openStandaloneSse = (): void => {
    if (closed || !sessionId || standaloneRequest) return;
    clearTimeout(standaloneReconnectTimer);
    standaloneReconnectTimer = undefined;
    const req = httpRequest(
      targetUrl,
      {
        method: "GET",
        agent,
        headers: {
          ...baseHeaders(),
          Accept: "text/event-stream",
          ...(lastEventId !== undefined ? { "Last-Event-ID": lastEventId } : {}),
        },
      },
      (res) => {
        if (closed) {
          res.resume();
          return;
        }
        const status = res.statusCode ?? 0;
        if (status === 405) {
          res.resume();
          standaloneRequest = undefined;
          return;
        }
        if (status === 401 || status === 403 || status === 404) {
          res.resume();
          standaloneRequest = undefined;
          finish(1);
          return;
        }
        const contentType = (headerValue(res.headers, "content-type") ?? "").toLowerCase();
        if (status !== 200 || !contentType.includes("text/event-stream")) {
          res.resume();
          standaloneRequest = undefined;
          scheduleStandaloneReconnect();
          return;
        }
        standaloneAttempts = 0;
        trackResponse(res);
        const parser = createSseParser(
          (event) => {
            if (event.id !== undefined) lastEventId = event.id;
            emitPayload(event.data, false);
          },
          () => {
            fail();
            res.destroy();
          },
          (retryMs) => {
            standaloneRetryMs = retryMs;
          },
        );
        res.on("data", (chunk: Buffer) => {
          if (!closed) parser.push(chunk);
        });
        res.once("end", () => {
          parser.end();
          if (standaloneRequest === req) standaloneRequest = undefined;
          if (!closed) scheduleStandaloneReconnect();
        });
        res.once("close", () => {
          if (standaloneRequest === req) standaloneRequest = undefined;
          if (!closed) scheduleStandaloneReconnect();
        });
        res.once("error", () => {
          if (standaloneRequest === req) standaloneRequest = undefined;
          if (!closed) scheduleStandaloneReconnect();
        });
      },
    );
    standaloneRequest = req;
    req.on("error", () => {
      if (standaloneRequest === req) standaloneRequest = undefined;
      if (!closed) scheduleStandaloneReconnect();
    });
    req.end();
  };

  const scheduleStandaloneReconnect = (): void => {
    if (closed || !sessionId || standaloneRequest || standaloneReconnectTimer) return;
    if (standaloneAttempts >= SSE_RECONNECT_MAX_ATTEMPTS) {
      fail();
      return;
    }
    const delayMs = Math.min(standaloneRetryMs * 2 ** standaloneAttempts, SSE_RECONNECT_MAX_MS);
    standaloneAttempts += 1;
    standaloneReconnectTimer = setTimeout(() => {
      standaloneReconnectTimer = undefined;
      openStandaloneSse();
    }, delayMs);
    standaloneReconnectTimer.unref();
  };

  const postMessage = (
    body: Buffer,
    method: string | undefined,
    expectedResponseId: string | number | undefined,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (closed) {
        resolve();
        return;
      }
      const isInitialize = method === "initialize";
      const req = httpRequest(
        targetUrl,
        {
          method: "POST",
          agent,
          headers: {
            ...baseHeaders(),
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Content-Length": String(body.length),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const sid = headerValue(res.headers, "mcp-session-id");
          if (sid) sessionId = sid;
          if (status === 202) {
            res.resume();
            if (expectedResponseId !== undefined) {
              reject(new Error("Desktop MCP HTTP POST returned 202 for a request"));
              return;
            }
            res.once("end", () => {
              if (!closed && method === "notifications/initialized" && sessionId) {
                openStandaloneSse();
              }
              resolve();
            });
            res.once("close", () => {
              if (!res.complete) reject(new Error("Desktop MCP HTTP response closed prematurely"));
              else resolve();
            });
            res.once("error", reject);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            reject(new Error(`Desktop MCP HTTP POST failed with status ${status}`));
            return;
          }
          const matchesExpectedResponse = (item: unknown): boolean =>
            expectedResponseId !== undefined &&
            isRecord(item) &&
            item.id === expectedResponseId &&
            ("result" in item || "error" in item);
          const contentType = (headerValue(res.headers, "content-type") ?? "").toLowerCase();
          if (contentType.includes("text/event-stream")) {
            let sawResponse = false;
            trackResponse(res);
            const parser = createSseParser(
              (event) =>
                emitPayload(event.data, isInitialize, (item) => {
                  if (matchesExpectedResponse(item)) sawResponse = true;
                }),
              () => {
                fail();
                res.destroy();
                reject(new Error("Desktop MCP SSE buffer exceeded its limit"));
              },
            );
            res.on("data", (chunk: Buffer) => {
              if (!closed) parser.push(chunk);
            });
            res.once("end", () => {
              parser.end();
              if (!closed && expectedResponseId !== undefined && !sawResponse) {
                reject(new Error("Desktop MCP HTTP SSE stream ended before returning a response"));
              } else {
                resolve();
              }
            });
            res.once("close", () => {
              if (!res.complete) reject(new Error("Desktop MCP HTTP response closed prematurely"));
              else resolve();
            });
            res.once("error", reject);
            return;
          }
          if (contentType.includes("application/json")) {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let overflowed = false;
            res.on("data", (chunk: Buffer) => {
              if (closed || overflowed) return;
              totalBytes += chunk.length;
              if (totalBytes > MAX_MCP_REQUEST_BYTES) {
                overflowed = true;
                chunks.length = 0;
                fail();
                res.destroy();
                reject(new Error("Desktop MCP HTTP JSON response exceeded its limit"));
                return;
              }
              chunks.push(chunk);
            });
            res.once("end", () => {
              if (overflowed) return;
              let sawResponse = false;
              if (!closed) {
                emitPayload(
                  Buffer.concat(chunks, totalBytes).toString("utf8"),
                  isInitialize,
                  (item) => {
                    if (matchesExpectedResponse(item)) sawResponse = true;
                  },
                );
              }
              if (!closed && expectedResponseId !== undefined && !sawResponse) {
                reject(
                  new Error("Desktop MCP HTTP JSON response did not include a matching response"),
                );
              } else {
                resolve();
              }
            });
            res.once("close", () => {
              if (overflowed) return;
              if (!res.complete) reject(new Error("Desktop MCP HTTP response closed prematurely"));
              else resolve();
            });
            res.once("error", reject);
            return;
          }
          res.resume();
          reject(new Error(`Desktop MCP returned unexpected content type: ${contentType}`));
        },
      );
      activeRequests.add(req);
      const untrack = () => activeRequests.delete(req);
      req.once("close", untrack);
      req.once("error", (error) => {
        untrack();
        reject(error);
      });
      req.end(body);
    });

  const handleFrame = (frame: Buffer): void => {
    if (closed) return;
    const body = frame.at(-1) === 0x0d ? frame.subarray(0, -1) : frame;
    if (body.length > MAX_MCP_REQUEST_BYTES) {
      fail();
      return;
    }
    if (body.length === 0) {
      fail();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      fail();
      return;
    }
    if (!isRecord(parsed)) {
      fail();
      return;
    }
    const method = typeof parsed.method === "string" ? parsed.method : undefined;
    const expectedResponseId =
      method !== undefined && (typeof parsed.id === "string" || typeof parsed.id === "number")
        ? parsed.id
        : undefined;
    // Copy the slice so incoming chunk buffers are never retained or mutated across async I/O.
    const payload = Buffer.from(body);
    if (method === "initialize") {
      const init = postMessage(payload, method, expectedResponseId)
        .catch(fail)
        .finally(() => {
          if (initializing === init) initializing = undefined;
        });
      initializing = init;
      return;
    }
    const send = () => postMessage(payload, method, expectedResponseId).catch(fail);
    if (initializing) {
      void initializing.then(() => {
        if (!closed) return send();
      });
    } else {
      void send();
    }
  };

  let pendingChunks: Buffer[] = [];
  let pendingLength = 0;
  const maxLineBytes = MAX_MCP_REQUEST_BYTES + 1;

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let frameStart = 0;
    let newlineIndex = bytes.indexOf(0x0a);
    while (newlineIndex >= 0) {
      const tail = bytes.subarray(frameStart, newlineIndex);
      const frameLength = pendingLength + tail.length;
      if (frameLength > maxLineBytes) {
        fail();
        return;
      }
      const frame =
        pendingLength === 0 ? tail : Buffer.concat([...pendingChunks, tail], frameLength);
      pendingChunks = [];
      pendingLength = 0;
      handleFrame(frame);
      if (closed) return;
      frameStart = newlineIndex + 1;
      newlineIndex = bytes.indexOf(0x0a, frameStart);
    }
    if (frameStart < bytes.length) {
      const remainder = bytes.subarray(frameStart);
      pendingChunks.push(remainder);
      pendingLength += remainder.length;
      if (pendingLength > maxLineBytes) {
        fail();
      }
    }
  };

  const inputClosed = () => finish(pendingLength > 0 ? 1 : 0);
  const onSignal = () => finish(0);
  const listenSignals = streams.input === process.stdin;
  if (listenSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  streams.input.on("data", onData);
  streams.input.once("end", inputClosed);
  streams.input.once("close", inputClosed);
  streams.input.once("error", fail);
  streams.output.on("error", fail);
  if (streams.input.readableEnded || streams.input.destroyed) inputClosed();

  const terminateSession = async (timeoutMs: number): Promise<void> => {
    if (!sessionId) return;
    let timer: NodeJS.Timeout | undefined;
    let req: ClientRequest | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve) => {
          req = httpRequest(
            targetUrl,
            {
              method: "DELETE",
              agent,
              headers: baseHeaders(),
            },
            (res) => {
              res.resume();
              res.once("end", resolve);
              res.once("close", resolve);
            },
          );
          req.once("error", () => resolve());
          req.end();
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      req?.destroy();
    }
  };

  try {
    return await done.promise;
  } finally {
    closed = true;
    clearTimeout(standaloneReconnectTimer);
    standaloneReconnectTimer = undefined;
    streams.input.off("data", onData);
    streams.input.off("end", inputClosed);
    streams.input.off("close", inputClosed);
    streams.input.off("error", fail);
    if (listenSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    try {
      standaloneRequest?.destroy();
      standaloneRequest = undefined;
      for (const req of activeRequests) req.destroy();
      activeRequests.clear();
      for (const res of activeResponses) res.destroy();
      activeResponses.clear();
      await terminateSession(options.terminateTimeoutMs ?? TERMINATE_SESSION_TIMEOUT_MS);
    } finally {
      shutdownController.abort();
      agent.destroy();
      streams.input.destroy();
      await outputChain.catch(() => undefined);
      streams.output.off("error", fail);
    }
  }
}

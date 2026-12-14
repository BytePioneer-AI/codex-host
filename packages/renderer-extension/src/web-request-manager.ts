import {
  RendererRequestTransportError,
  type RendererRequestOptions,
} from "./renderer-request-sender.js";

function extractTimeoutMs(options: unknown): number | undefined {
  if (!options || typeof options !== "object" || options instanceof AbortSignal) return undefined;
  const timeoutMs = (options as Partial<RendererRequestOptions>).timeoutMs;
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined;
}

/** Host requests through the Web server's authenticated client channel. */
export function webRequestManager(): {
  sendRequest(method: string, params: unknown, options?: unknown): Promise<unknown>;
} {
  return {
    async sendRequest(method, params, options) {
      const callerSignal = options instanceof AbortSignal ? options : undefined;
      const timeoutMs = extractTimeoutMs(options);
      const timeoutController = timeoutMs !== undefined ? new AbortController() : undefined;
      let timedOut = false;
      const timer =
        timeoutController !== undefined && timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              timeoutController.abort();
            }, timeoutMs)
          : undefined;
      const signal =
        callerSignal && timeoutController
          ? AbortSignal.any([callerSignal, timeoutController.signal])
          : (callerSignal ?? timeoutController?.signal);
      const request: RequestInit = {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, params: params ?? {} }),
        ...(signal ? { signal } : {}),
      };
      try {
        let response: Response;
        try {
          response = await fetch("api/ch/v1/rpc", request);
        } catch (error) {
          if (timedOut) {
            throw new Error(`Request ${method} timed out after ${timeoutMs}ms`);
          }
          if (callerSignal?.aborted) throw error;
          throw new RendererRequestTransportError(error);
        }
        type RpcReply = {
          result?: unknown;
          error?: { code?: number; message?: string };
        };
        if (!response.ok) {
          let rawText = "";
          try {
            rawText = await response.text();
          } catch (error) {
            if (timedOut) {
              throw new Error(`Request ${method} timed out after ${timeoutMs}ms`);
            }
            if (callerSignal?.aborted) throw error;
            throw new RendererRequestTransportError(error);
          }
          let errorReply: RpcReply | null = null;
          try {
            errorReply = rawText ? (JSON.parse(rawText) as RpcReply) : null;
          } catch {
            errorReply = null;
          }
          const trimmed = rawText.trim();
          throw Object.assign(
            new Error(
              errorReply?.error?.message ??
                (trimmed ? `HTTP ${response.status}: ${trimmed}` : `HTTP ${response.status}`),
            ),
            { code: errorReply?.error?.code },
          );
        }
        let reply: RpcReply | null;
        try {
          reply = await response.json();
        } catch (error) {
          if (timedOut) {
            throw new Error(`Request ${method} timed out after ${timeoutMs}ms`);
          }
          if (callerSignal?.aborted) throw error;
          throw new RendererRequestTransportError(error);
        }
        if (!reply || reply.error) {
          throw Object.assign(new Error(reply?.error?.message ?? `HTTP ${response.status}`), {
            code: reply?.error?.code,
          });
        }
        return reply.result;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

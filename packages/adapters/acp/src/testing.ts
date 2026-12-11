import {
  AgentSideConnection,
  ndJsonStream,
  type Agent,
  type AnyMessage,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type MaybePromise,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { AcpByteStreams } from "./acp-process.js";

export function createInMemoryAcpStreamPair(): { client: AcpByteStreams; agent: AcpByteStreams } {
  const clientToAgent = new TransformStream<Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array>();
  return {
    client: { readable: agentToClient.readable, writable: clientToAgent.writable },
    agent: { readable: clientToAgent.readable, writable: agentToClient.writable },
  };
}

export interface FakeAcpPromptFrame {
  response: PromptResponse;
  /** Written with the prompt response as one byte chunk, in the supplied order. */
  updates?: readonly SessionNotification[];
}

export interface FakeAcpAgentScript extends Partial<
  Pick<
    Agent,
    "initialize" | "newSession" | "loadSession" | "cancel" | "extMethod" | "extNotification"
  >
> {
  prompt?: (
    request: PromptRequest,
    agent: FakeAcpAgent,
  ) => MaybePromise<PromptResponse | FakeAcpPromptFrame>;
}

export class FakeAcpAgent {
  readonly connection: AgentSideConnection;
  readonly #input = new AbortController();
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #encoder = new TextEncoder();

  constructor(endpoint: AcpByteStreams, script: FakeAcpAgentScript = {}) {
    this.#writer = endpoint.writable.getWriter();
    const prefix = new WeakMap<object, readonly SessionNotification[]>();
    const stream = ndJsonStream(endpoint.writable, endpoint.readable);
    this.connection = new AgentSideConnection(
      () => ({
        initialize:
          script.initialize ??
          (async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } })),
        newSession: script.newSession ?? (async () => ({ sessionId: "fake-session" })),
        loadSession: script.loadSession ?? (async () => ({})),
        cancel: script.cancel ?? (async () => {}),
        authenticate: async () => ({}),
        ...(script.extMethod ? { extMethod: script.extMethod } : {}),
        ...(script.extNotification ? { extNotification: script.extNotification } : {}),
        prompt: async (request) => {
          const result = (await script.prompt?.(request, this)) ?? { stopReason: "end_turn" };
          if (!("response" in result)) return result;
          const response = { ...result.response };
          if (result.updates) prefix.set(response, result.updates);
          return response;
        },
      }),
      {
        readable: stream.readable.pipeThrough(new TransformStream(), {
          signal: this.#input.signal,
        }),
        writable: new WritableStream<AnyMessage>({
          write: (message) => {
            if (
              "result" in message &&
              typeof message.result === "object" &&
              message.result !== null
            ) {
              const updates = prefix.get(message.result);
              if (updates) return this.sendFrame(...updates.map(asUpdate), message);
            }
            return this.sendFrame(message);
          },
        }),
      },
    );
  }

  sendFrame(...messages: AnyMessage[]): Promise<void> {
    return this.#writer.write(
      this.#encoder.encode(messages.map((message) => JSON.stringify(message) + "\n").join("")),
    );
  }

  banner(line: string): Promise<void> {
    return this.#writer.write(this.#encoder.encode(line + "\n"));
  }

  update(notification: SessionNotification): Promise<void> {
    return this.sendFrame(asUpdate(notification));
  }

  requestPermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return this.connection.requestPermission(request);
  }

  createElicitation(request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    return this.connection.unstable_createElicitation(request);
  }

  async disconnect(error?: Error): Promise<void> {
    this.#input.abort(error);
    if (error) await this.#writer.abort(error);
    else await this.#writer.close();
  }
}

function asUpdate(params: SessionNotification): AnyMessage {
  return { jsonrpc: "2.0", method: "session/update", params };
}

/**
 * Lightweight browser-side Remote descriptor for `@deepseek-ai/dsh-api-terminal-controller`.
 * Mounted lazily when the deferred terminal controller plugin activates.
 */

import type {
  InvocationParameterDescriptor,
  TypertCodec,
  TypertRemoteContribution,
  TypertSchema,
} from "@deepseek-ai/dsh-typert-protocol";

const CLIENT_JSON_SCHEMA: TypertSchema = {
  parse: (value: unknown) => value,
};

const createClientJsonSchema = (): TypertSchema => CLIENT_JSON_SCHEMA;

const CLIENT_JSON_CODEC: TypertCodec = {
  mode: "strict",
  typeSymbol: "client-json",
  create: createClientJsonSchema,
};

const AGENT_SCOPE = { context: "agent", wire: "agentId" } as const;
const AGENT_PARAM: InvocationParameterDescriptor = {
  name: "agent",
  wire: "agentId",
  source: "lookup",
  lookup: "agent",
  codec: CLIENT_JSON_CODEC,
};

function jsonParam(name: string): InvocationParameterDescriptor {
  return { name, wire: name, source: "json", codec: CLIENT_JSON_CODEC };
}

/** Zero-Zod routing descriptor matching `generated/remote.js` for `remote.terminal`. */
export const TERMINAL_CLIENT_REMOTE: TypertRemoteContribution = {
  package: "@deepseek-ai/dsh-api-terminal-controller",
  descriptors: [
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/attach",
      service: "terminalController",
      namespace: "terminal",
      method: "attach",
      mode: "stream",
      invocation: { kind: "direct" },
      scope: AGENT_SCOPE,
      parameters: [AGENT_PARAM, jsonParam("id")],
      uplink: { codec: CLIENT_JSON_CODEC },
      cancellation: { parameter: "signal" },
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/close",
      service: "terminalController",
      namespace: "terminal",
      method: "close",
      invocation: { kind: "direct" },
      scope: AGENT_SCOPE,
      parameters: [AGENT_PARAM, jsonParam("id")],
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/create",
      service: "terminalController",
      namespace: "terminal",
      method: "create",
      invocation: { kind: "direct" },
      scope: AGENT_SCOPE,
      parameters: [AGENT_PARAM, jsonParam("request")],
      cancellation: { parameter: "signal" },
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/environment",
      service: "terminalController",
      namespace: "terminal",
      method: "environment",
      invocation: { kind: "direct" },
      scope: AGENT_SCOPE,
      parameters: [AGENT_PARAM],
      cancellation: { parameter: "signal" },
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/list",
      service: "terminalController",
      namespace: "terminal",
      method: "list",
      invocation: { kind: "direct" },
      parameters: [jsonParam("sessionId")],
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/rename",
      service: "terminalController",
      namespace: "terminal",
      method: "rename",
      invocation: { kind: "direct" },
      scope: AGENT_SCOPE,
      parameters: [AGENT_PARAM, jsonParam("id"), jsonParam("title")],
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/retain",
      service: "terminalController",
      namespace: "terminal",
      method: "retain",
      mode: "stream",
      invocation: { kind: "direct" },
      parameters: [jsonParam("sessionId"), jsonParam("id")],
      cancellation: { parameter: "signal" },
      result: CLIENT_JSON_CODEC,
    },
    {
      id: "@deepseek-ai/dsh-api-terminal-controller#terminal/shells",
      service: "terminalController",
      namespace: "terminal",
      method: "shells",
      invocation: { kind: "direct" },
      scope: AGENT_SCOPE,
      parameters: [AGENT_PARAM],
      cancellation: { parameter: "signal" },
      result: CLIENT_JSON_CODEC,
    },
  ],
};

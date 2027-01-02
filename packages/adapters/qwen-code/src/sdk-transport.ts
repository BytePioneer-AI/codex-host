import { randomUUID } from "node:crypto";

import type * as QwenSdkModule from "@qwen-code/sdk";
import type {
  query,
  CanUseTool,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
} from "@qwen-code/sdk";
import { withNodeRuntimeOnPath } from "@codexhost/harness-discovery";
import type { HarnessPermissionModeId } from "@codexhost/shared-contracts";

import { decodeQwenCodePermissionModeId } from "./permission-modes.js";
import { resolveQwenCodeExecutable } from "./command.js";
import { qwenCodeToolKind } from "./qwen-tool-output.js";
import {
  parseQwenCodeInitCommands,
  parseQwenCodeSupportedCommandsResponse,
  type QwenCodeLiveCommandsSnapshot,
} from "./slash-commands.js";

type QwenSdk = typeof QwenSdkModule;
let sdk: Promise<QwenSdk> | undefined;

export type QwenCodeTransportFaultKind =
  "notInstalled" | "authenticationRequired" | "unavailable" | "protocolError" | "processExited";

export class QwenCodeTransportError extends Error {
  readonly diagnostic: string | undefined;

  constructor(
    readonly kind: QwenCodeTransportFaultKind,
    message: string,
    options?: ErrorOptions & { diagnostic?: string },
  ) {
    super(message, options);
    this.diagnostic = options?.diagnostic;
    this.name = "QwenCodeTransportError";
  }
}

export type QwenCodeTransportEvent =
  | { type: "agent.text"; text: string }
  | { type: "agent.thought"; text: string }
  | {
      type: "tool.call";
      callId: string;
      title: string;
      name?: string;
      kind?: string;
      content?: unknown[] | null;
      rawInput?: unknown;
      rawOutput?: unknown;
      status?: "completed" | "failed";
    }
  | {
      type: "tool.update";
      callId: string;
      content?: unknown[] | null;
      rawInput?: unknown;
      rawOutput?: unknown;
      status?: "completed" | "failed";
    }
  | { type: "usage"; metadata: Record<string, unknown> }
  | { type: "compaction.boundary"; preTokens?: number }
  | { type: "commands.update"; snapshot: QwenCodeLiveCommandsSnapshot };

export interface QwenCodePermissionRequest {
  toolName: string;
  input: Record<string, unknown>;
}

export interface QwenCodePermissionResponse {
  behavior: "allow" | "deny";
  updatedInput?: Record<string, unknown>;
}

export interface QwenCodeSdkTransportOptions {
  cwd: string;
  command?: string;
  environment?: NodeJS.ProcessEnv;
  commandTimeoutMs?: number;
  onFault?: (error: QwenCodeTransportError) => void;
  onCommandsUpdate?: (snapshot: QwenCodeLiveCommandsSnapshot) => void;
  queryFactory?: typeof query;
}

export interface QwenCodeOpenInput {
  kind: "create" | "resume";
  sessionId?: string;
  model?: string;
  permissionMode: HarnessPermissionModeId;
}

export interface QwenCodeOpenResult {
  sessionId: string;
  models: unknown;
  resumed: boolean;
  liveCommands?: QwenCodeLiveCommandsSnapshot;
}

interface ActiveTurn {
  onEvent(event: QwenCodeTransportEvent): void;
  onPermission(request: QwenCodePermissionRequest): Promise<QwenCodePermissionResponse>;
  reject(error: unknown): void;
  resolve(result: {
    status: "succeeded" | "failed" | "cancelled";
    error?: QwenCodeTransportError;
  }): void;
}

class PushableInput implements AsyncIterable<SDKUserMessage> {
  #closed = false;
  #failure: Error | null = null;
  #queue: SDKUserMessage[] = [];
  #waiters: Array<{
    resolve(result: IteratorResult<SDKUserMessage>): void;
    reject(error: Error): void;
  }> = [];

  push(value: SDKUserMessage): void {
    if (this.#closed) throw new Error("Qwen Code SDK input is closed");
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve({ done: false, value });
    else this.#queue.push(value);
  }

  fail(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#failure = error;
    this.#queue = [];
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const value = this.#queue.shift();
        if (value) return Promise.resolve({ done: false, value });
        if (this.#failure) return Promise.reject(this.#failure);
        if (this.#closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
      },
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAuthenticationErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("auth_required") ||
    lower.includes("auth type") ||
    lower.includes("auth method") ||
    lower.includes("authentication") ||
    lower.includes("re-authenticate") ||
    lower.includes("unauthenticated") ||
    lower.includes("not authenticated") ||
    lower.includes("not logged in") ||
    lower.includes("sign in") ||
    lower.includes("missing api key") ||
    lower.includes("settings.security.auth.apikey") ||
    lower.includes("run /auth") ||
    lower.includes("认证失败") ||
    lower.includes("无效的认证方式") ||
    (lower.includes("缺少") && lower.includes("api key")) ||
    (/(?:openai|anthropic|gemini|google|dashscope|bailian)[a-z_]*api_key/u.test(lower) &&
      (lower.includes("not found") || lower.includes("missing") || lower.includes("未找到"))) ||
    (lower.includes("qwen oauth") && (lower.includes("discontinued") || lower.includes("停用")))
  );
}

function classifyError(
  error: unknown,
  stage: "startup" | "turn" = "startup",
): QwenCodeTransportError {
  if (error instanceof QwenCodeTransportError) return error;
  const text = errorText(error);
  const lower = text.toLowerCase();
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (stage === "startup" && (code === "ENOENT" || lower.includes("executable file not found"))) {
    return new QwenCodeTransportError("notInstalled", "Qwen Code CLI is not installed", {
      cause: error,
      diagnostic: text,
    });
  }
  if (isAuthenticationErrorText(text)) {
    return new QwenCodeTransportError(
      "authenticationRequired",
      "Qwen Code CLI authentication is required",
      { cause: error, diagnostic: text },
    );
  }
  return new QwenCodeTransportError("unavailable", text, {
    cause: error,
  });
}

function selectStartupError(
  initError: unknown,
  streamFailure: QwenCodeTransportError | null,
): QwenCodeTransportError {
  const classified = classifyError(initError);
  if (!streamFailure) return classified;
  if (classified.kind === "notInstalled" || classified.kind === "authenticationRequired") {
    return classified;
  }
  if (streamFailure.kind === "authenticationRequired") {
    return streamFailure;
  }
  return streamFailure.kind !== "processExited" ? streamFailure : classified;
}

function rawToolOutput(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
  return text.length > 0 ? text : undefined;
}

export class QwenCodeSdkTransport {
  readonly #options: QwenCodeSdkTransportOptions;
  #abortController: AbortController | null = null;
  #active: ActiveTurn | null = null;
  #closed = false;
  #failure: QwenCodeTransportError | null = null;
  #input: PushableInput | null = null;
  #liveCommands: QwenCodeLiveCommandsSnapshot | null = null;
  #modelId: string | undefined;
  #onStartupFault: (() => void) | null = null;
  #query: Query | null = null;
  #sessionId: string | null = null;

  constructor(options: QwenCodeSdkTransportOptions) {
    this.#options = options;
  }

  get sessionId(): string {
    if (!this.#sessionId) throw new Error("Qwen Code SDK Session is not open");
    return this.#sessionId;
  }

  async inspect(): Promise<{ models: unknown }> {
    const { consumed } = await this.#start({
      kind: "create",
      permissionMode: "default" as HarnessPermissionModeId,
    });
    try {
      return { models: await this.#models() };
    } finally {
      await this.#close(consumed);
    }
  }

  async open(input: QwenCodeOpenInput): Promise<QwenCodeOpenResult> {
    await this.#start(input);
    const models = await this.#models();
    if (!this.#liveCommands) {
      const supported = await this.#supportedCommands();
      if (supported && !this.#liveCommands) {
        this.#liveCommands = supported;
      }
    }
    return {
      sessionId: this.sessionId,
      models,
      resumed: input.kind === "resume",
      ...(this.#liveCommands ? { liveCommands: this.#liveCommands } : {}),
    };
  }

  async runTurn(
    text: string,
    onEvent: ActiveTurn["onEvent"],
    onPermission: ActiveTurn["onPermission"],
  ): Promise<{ status: "succeeded" | "failed" | "cancelled" }> {
    if (this.#failure) throw this.#failure;
    if (!this.#input || !this.#sessionId || this.#closed) {
      throw new QwenCodeTransportError("unavailable", "Qwen Code SDK Session is unavailable");
    }
    if (this.#active) throw new Error("Qwen Code SDK Session already has an active Prompt");
    return new Promise((resolve, reject) => {
      this.#active = { onEvent, onPermission, resolve, reject };
      try {
        this.#input?.push({
          type: "user",
          session_id: this.#sessionId as string,
          message: { role: "user", content: text },
          parent_tool_use_id: null,
        });
      } catch (error) {
        this.#active = null;
        reject(error);
      }
    });
  }

  async setModel(nativeModelId: string): Promise<void> {
    if (this.#failure) throw this.#failure;
    if (!this.#query || this.#closed) {
      throw new QwenCodeTransportError("unavailable", "Qwen Code SDK Session is unavailable");
    }
    await this.#query.setModel(nativeModelId);
    this.#modelId = nativeModelId;
  }

  async setPermissionMode(permissionModeId: HarnessPermissionModeId): Promise<void> {
    if (this.#failure) throw this.#failure;
    if (!this.#query || this.#closed) {
      throw new QwenCodeTransportError("unavailable", "Qwen Code SDK Session is unavailable");
    }
    await this.#query.setPermissionMode(decodeQwenCodePermissionModeId(permissionModeId));
  }

  async cancel(): Promise<void> {
    if (this.#failure) throw this.#failure;
    if (!this.#query || !this.#active) {
      throw new Error("Qwen Code SDK Session has no cancellable operation");
    }
    await this.#query.interrupt();
  }

  close(): Promise<void> {
    return this.#close();
  }

  async #close(inspection?: Promise<void>): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const query = this.#query;
    this.#query = null;
    const abortController = this.#abortController;
    this.#abortController = null;
    const input = this.#input;
    this.#input = null;
    const active = this.#active;
    this.#active = null;
    active?.resolve({ status: "cancelled" });
    // The CLI can still be initializing extensions after it reports the Model catalog.
    // On Windows, killing that process can leave the next Session waiting on its lock.
    if (query && inspection) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        query.endInput();
        await Promise.race([
          inspection,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_500);
            timer.unref?.();
          }),
        ]);
      } catch {
        // A failed Query may already have closed its input.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    await query?.close().catch(() => undefined);
    abortController?.abort();
    input?.fail(new Error("Qwen Code SDK input closed"));
  }

  async #start(input: QwenCodeOpenInput): Promise<{ consumed: Promise<void> }> {
    if (this.#query || this.#closed)
      throw new Error("Qwen Code SDK Transport cannot be opened twice");
    const resumeSessionId = input.kind === "resume" ? input.sessionId : undefined;
    if (input.kind === "resume" && !resumeSessionId) {
      throw new QwenCodeTransportError(
        "protocolError",
        "Qwen Code resume requires a Session identity",
      );
    }
    const inputStream = new PushableInput();
    const abortController = new AbortController();
    const sessionId = resumeSessionId ?? randomUUID();
    const permissionMode = decodeQwenCodePermissionModeId(input.permissionMode);
    const environment = this.#environment();
    try {
      const executable = resolveQwenCodeExecutable({
        ...(this.#options.command ? { command: this.#options.command } : {}),
        ...(this.#options.environment ? { environment: this.#options.environment } : {}),
      });
      const api = await (sdk ??= import("@qwen-code/sdk"));
      if (this.#closed || this.#query)
        throw new Error("Qwen Code SDK Transport cannot be opened twice");
      const queryFactory = this.#options.queryFactory ?? api.query;
      const session = queryFactory({
        prompt: inputStream,
        options: {
          cwd: this.#options.cwd,
          ...(input.model ? { model: input.model } : {}),
          ...(this.#options.commandTimeoutMs
            ? { timeout: { controlRequest: this.#options.commandTimeoutMs } }
            : {}),
          env: environment,
          abortController,
          includePartialMessages: true,
          pathToQwenExecutable: executable,
          permissionMode,
          ...(resumeSessionId ? { resume: resumeSessionId } : { sessionId }),
          canUseTool: this.#canUseTool,
        },
      });
      this.#abortController = abortController;
      this.#input = inputStream;
      this.#query = session;
      this.#sessionId = sessionId;
      const consume = this.#consume(session, api);
      try {
        await session.initialized;
      } catch (error) {
        await this.#drainStartupFailure(consume);
        throw selectStartupError(error, this.#failure);
      }
      if (this.#failure) throw this.#failure;
      const initializedSessionId = session.getSessionId();
      if (!initializedSessionId) {
        throw new QwenCodeTransportError(
          "protocolError",
          "Qwen Code SDK did not return a Session identity",
        );
      }
      this.#sessionId = initializedSessionId;
      return { consumed: consume };
    } catch (error) {
      await this.close();
      throw classifyError(error);
    }
  }

  async #drainStartupFailure(consume: Promise<void>): Promise<void> {
    if (this.#failure) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const faulted = new Promise<void>((resolve) => {
      this.#onStartupFault = resolve;
    });
    try {
      await Promise.race([
        consume,
        faulted,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 50);
          timer.unref?.();
        }),
      ]);
    } finally {
      this.#onStartupFault = null;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * The SDK merges `env` over `process.env`. Supplying PATH here keeps a
   * `#!/usr/bin/env node` launcher runnable when the Host started with a
   * minimal PATH (for example from a login item).
   */
  #environment(): Record<string, string> {
    const environment = withNodeRuntimeOnPath({ ...process.env, ...this.#options.environment });
    return Object.fromEntries(
      Object.entries(environment).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  }

  #canUseTool: CanUseTool = async (toolName, input) => {
    const active = this.#active;
    if (!active) return { behavior: "deny", message: "No active codexhost Turn" };
    const response = await active.onPermission({ toolName, input });
    if (response.behavior === "allow") {
      return {
        behavior: "allow",
        updatedInput: response.updatedInput ?? input,
      } satisfies PermissionResult;
    }
    return { behavior: "deny", message: "Denied by user" } satisfies PermissionResult;
  };

  async #models(): Promise<unknown> {
    if (this.#failure) throw this.#failure;
    const session = this.#query;
    if (!session)
      throw new QwenCodeTransportError("unavailable", "Qwen Code SDK Session is unavailable");
    const response = await session.getAvailableModels().catch((error: unknown) => {
      throw classifyError(error);
    });
    if (this.#failure) throw this.#failure;
    const context = await session.getContextUsage().catch(() => null);
    if (!isRecord(response) || !Array.isArray(response.models)) {
      throw new QwenCodeTransportError(
        "protocolError",
        "Qwen Code SDK returned an invalid Model catalog",
      );
    }
    const availableModels = response.models.flatMap((candidate) => {
      if (!isRecord(candidate) || typeof candidate.id !== "string" || candidate.id.length === 0)
        return [];
      return [
        {
          modelId: candidate.id,
          name:
            typeof candidate.label === "string" && candidate.label.length > 0
              ? candidate.label
              : candidate.id,
          _meta:
            typeof candidate.contextWindowSize === "number"
              ? { contextLimit: candidate.contextWindowSize }
              : undefined,
        },
      ];
    });
    const contextModelId =
      isRecord(context) &&
      typeof context.modelName === "string" &&
      context.modelName.trim().length > 0
        ? context.modelName.trim()
        : undefined;
    const contextLimit =
      isRecord(context) && typeof context.contextWindowSize === "number"
        ? context.contextWindowSize
        : undefined;
    const activeModelId =
      typeof this.#modelId === "string" && this.#modelId.trim().length > 0
        ? this.#modelId.trim()
        : undefined;
    const envModelId =
      typeof this.#options.environment?.OPENAI_MODEL === "string" &&
      this.#options.environment.OPENAI_MODEL.trim().length > 0
        ? this.#options.environment.OPENAI_MODEL.trim()
        : undefined;
    if (availableModels.length === 0) {
      const fallbackModelId = activeModelId ?? contextModelId ?? envModelId;
      if (fallbackModelId) {
        availableModels.push({
          modelId: fallbackModelId,
          name: fallbackModelId,
          _meta: contextLimit !== undefined ? { contextLimit } : undefined,
        });
      }
    }
    const isAvailable = (modelId: string | undefined): modelId is string =>
      modelId !== undefined && availableModels.some((candidate) => candidate.modelId === modelId);
    const currentModelId = isAvailable(activeModelId)
      ? activeModelId
      : isAvailable(contextModelId)
        ? contextModelId
        : availableModels[0]?.modelId;
    if (!currentModelId || availableModels.length === 0) {
      throw new QwenCodeTransportError(
        "protocolError",
        "Qwen Code SDK returned no selectable Models",
      );
    }
    this.#modelId = currentModelId;
    return { currentModelId, availableModels };
  }

  async #supportedCommands(): Promise<QwenCodeLiveCommandsSnapshot | null> {
    if (this.#failure || this.#closed) return null;
    const session = this.#query;
    if (!session || typeof session.supportedCommands !== "function") return null;
    const response = await session.supportedCommands().catch(() => null);
    if (this.#failure) throw this.#failure;
    return parseQwenCodeSupportedCommandsResponse(response);
  }

  async #consume(session: Query, api: QwenSdk): Promise<void> {
    try {
      for await (const message of session) this.#message(message, api);
      if (!this.#closed) {
        this.#fault(
          new QwenCodeTransportError("processExited", "Qwen Code SDK stream ended unexpectedly"),
        );
      }
    } catch (error) {
      this.#fault(classifyError(error));
    }
  }

  #message(message: SDKMessage, api: QwenSdk): void {
    const {
      isSDKAssistantMessage,
      isSDKPartialAssistantMessage,
      isSDKResultMessage,
      isSDKSystemMessage,
      isSDKUserMessage,
    } = api;
    if (isSDKSystemMessage(message)) {
      if (message.model) this.#modelId = message.model;
      if (message.subtype === "init") {
        const snapshot = parseQwenCodeInitCommands(message);
        if (snapshot) {
          this.#liveCommands = snapshot;
          this.#options.onCommandsUpdate?.(snapshot);
        }
      }
      if (
        this.#active &&
        (message.subtype === "compact_boundary" || message.compact_metadata !== undefined)
      ) {
        const preTokens =
          typeof message.compact_metadata?.pre_tokens === "number"
            ? message.compact_metadata.pre_tokens
            : undefined;
        this.#active.onEvent({
          type: "compaction.boundary",
          ...(preTokens !== undefined ? { preTokens } : {}),
        });
      }
      return;
    }
    if (isSDKResultMessage(message)) {
      const active = this.#active;
      const errorMessage =
        typeof message.error === "string"
          ? message.error
          : typeof message.error === "object" &&
              message.error !== null &&
              "message" in message.error &&
              typeof message.error.message === "string"
            ? message.error.message
            : `Qwen Code SDK returned ${message.subtype}`;
      const error = message.is_error ? classifyError(errorMessage, "turn") : undefined;
      if (!active) {
        if (error) this.#fault(error);
        return;
      }
      active.onEvent({ type: "usage", metadata: { usage: message.usage } });
      this.#active = null;
      active.resolve({
        status: message.is_error ? "failed" : "succeeded",
        ...(error ? { error } : {}),
      });
      return;
    }
    const active = this.#active;
    if (!active) return;
    if (isSDKPartialAssistantMessage(message)) {
      if (message.event.type !== "content_block_delta") return;
      if (message.event.delta.type === "text_delta" && message.event.delta.text.length > 0) {
        active.onEvent({ type: "agent.text", text: message.event.delta.text });
      } else if (
        message.event.delta.type === "thinking_delta" &&
        message.event.delta.thinking.length > 0
      ) {
        active.onEvent({ type: "agent.thought", text: message.event.delta.thinking });
      }
      return;
    }
    if (isSDKAssistantMessage(message)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        const kind = qwenCodeToolKind(block.name);
        active.onEvent({
          type: "tool.call",
          callId: block.id,
          title: block.name,
          name: block.name,
          ...(kind ? { kind } : {}),
          rawInput: block.input,
        });
      }
      return;
    }
    if (isSDKUserMessage(message)) {
      for (const block of typeof message.message.content === "string"
        ? []
        : message.message.content) {
        if (block.type !== "tool_result") continue;
        active.onEvent({
          type: "tool.update",
          callId: block.tool_use_id,
          status: block.is_error ? "failed" : "completed",
          ...(Array.isArray(block.content) ? { content: block.content } : {}),
          ...(rawToolOutput(block.content) ? { rawOutput: rawToolOutput(block.content) } : {}),
        });
      }
    }
  }

  #fault(error: QwenCodeTransportError): void {
    if (this.#closed || this.#failure) return;
    this.#failure = error;
    const notifyStartup = this.#onStartupFault;
    this.#onStartupFault = null;
    notifyStartup?.();
    const active = this.#active;
    this.#active = null;
    active?.reject(error);
    this.#options.onFault?.(error);
  }
}

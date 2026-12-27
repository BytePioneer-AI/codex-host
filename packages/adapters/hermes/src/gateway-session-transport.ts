import { randomUUID } from "node:crypto";
import {
  HERMES_GATEWAY_COMMANDS,
  hermesGatewayCommandName,
  hermesCommandsFromCompletion,
} from "./hermes-commands.js";
import { projectGatewayUsage } from "./hermes-usage.js";
import type {
  HostQuestion,
  HostQuestionResponse,
  HostThreadSnapshot,
  HostUsage,
} from "@codexhost/harness-adapter";
import {
  harnessThinkingOptionIdSchema,
  type HarnessThinkingOption,
} from "@codexhost/shared-contracts";
import {
  HermesNativeTurnError,
  HermesTransportError,
  type HermesOpenResult,
  type HermesNativeCommand,
  type HermesPermissionRequest,
  type HermesPromptResponse,
  type HermesQuestionRequest,
  type HermesSessionTransport,
  type HermesTransportEvent,
  type HermesToolContent,
} from "./hermes-transport.js";
import {
  type HermesGatewayTransport,
  gatewayRecord,
  gatewayString,
  type GatewayRecord,
} from "./gateway-transport.js";
import { HermesGatewayHistory } from "./gateway-history.js";
import { HERMES_SURFACE_GUIDANCE, composeFirstTurnApiText } from "./gateway-delegation.js";
import type {
  HermesGatewayModelResolver,
  HermesGatewayModelSelection,
} from "./hermes-inventory.js";

export const hermesGatewayThinkingOptions: HarnessThinkingOption[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
].map((id) => ({ id: harnessThinkingOptionIdSchema.parse(id), label: id }));

export function hermesThinkingOptionsForEfforts(
  reasoningEfforts: readonly string[],
): HarnessThinkingOption[] {
  return [...new Set(reasoningEfforts)].flatMap((value) => {
    const option = hermesGatewayThinkingOptions.find(({ id }) => id === value);
    return option ? [option] : [];
  });
}

type Active = {
  emit(event: HermesTransportEvent): void;
  permission(request: HermesPermissionRequest): Promise<string | null>;
  question?: (request: HermesQuestionRequest) => Promise<HostQuestionResponse>;
  resolve(value: HermesPromptResponse): void;
  reject(error: Error): void;
  streamed: string;
  reasoning: string;
  toolIds: Set<string>;
  /** The admission this turn submitted; turn events settle only their own admission. */
  admissionId: string | null;
  submissionId?: string;
  beforeSubmitAck?: GatewayRecord[];
};

function question(entry: GatewayRecord, fallbackId: string): HostQuestion {
  const id = gatewayString(entry.qid) || fallbackId;
  const prompt = gatewayString(entry.question);
  if (!prompt) throw new Error("Hermes clarify request has no question");
  const choices = Array.isArray(entry.choices)
    ? entry.choices.filter((choice): choice is string => typeof choice === "string")
    : [];
  return choices.length
    ? {
        id,
        type: "choice",
        prompt,
        options: choices.map((value) => ({ value, label: value })),
        multiple: entry.multi_select === true,
        allowOther: true,
        optional: false,
      }
    : { id, type: "text", prompt, multiline: true, secret: false, optional: false };
}

function gatewayDiff(text: string): HermesToolContent[] {
  if (!text || text.length > 1024 * 1024) return [];
  const result: HermesToolContent[] = [];
  let path = "";
  let inHunk = false;
  let oldLines: string[] = [],
    newLines: string[] = [];
  const flush = () => {
    if (path)
      result.push({
        type: "diff",
        path,
        oldText: oldLines.join("\n"),
        newText: newLines.join("\n"),
      });
    oldLines = [];
    newLines = [];
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\u001b\[[0-9;]*m/gu, "");
    const header = /^(a\/.+|\/dev\/null) → (b\/.+|\/dev\/null)$/u.exec(line);
    if (header) {
      flush();
      inHunk = false;
      path = (header[2] === "/dev/null" ? (header[1] ?? "") : (header[2] ?? "")).replace(
        /^[ab]\//u,
        "",
      );
      continue;
    }
    if (line.startsWith("--- ") && !inHunk) {
      flush();
      path = line.slice(4).replace(/^a\//u, "");
    } else if (line.startsWith("+++ ") && !inHunk) {
      const next = line.slice(4);
      if (next !== "/dev/null") path = next.replace(/^b\//u, "");
    } else if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    } else if (path && line.startsWith("-")) oldLines.push(line.slice(1));
    else if (path && line.startsWith("+")) newLines.push(line.slice(1));
    else if (path && line.startsWith(" ")) {
      oldLines.push(line.slice(1));
      newLines.push(line.slice(1));
    }
  }
  flush();
  return result;
}

export class HermesGatewaySessionTransport implements HermesSessionTransport {
  onFault: (error: HermesTransportError) => void = () => undefined;
  #commands: readonly HermesNativeCommand[] = HERMES_GATEWAY_COMMANDS;
  onUsage?: (usage: HostUsage) => void;
  #knownCommands = new Set<string>();
  rejectsCommand(text: string): boolean {
    const name = /^\/([\w-]+)(?:\s|$)/u.exec(text.trim())?.[1]?.toLowerCase();
    return !!name && this.#knownCommands.has(name) && !this.nativeCommandName(text);
  }
  get availableCommands(): readonly HermesNativeCommand[] {
    return this.#commands;
  }
  async getCommands(): Promise<readonly HermesNativeCommand[]> {
    // Canonical wire: complete.slash / commands.catalog reject a `cwd` param
    // (their param whitelist is session-scoped), so only the session id goes.
    const params = { session_id: this.sessionId };
    const [response, catalog] = await Promise.all([
      this.transport.request(
        "complete.slash",
        { ...params, text: "/" },
        this.transport.timeoutMs,
        false,
      ),
      this.transport.request("commands.catalog", params, this.transport.timeoutMs, false),
    ]);
    this.#commands = hermesCommandsFromCompletion(response.items, catalog);
    this.#knownCommands = new Set(
      Object.keys(gatewayRecord(catalog.commands)).map((key) =>
        key.replace(/^\//u, "").toLowerCase(),
      ),
    );
    for (const category of Array.isArray(catalog.categories) ? catalog.categories : []) {
      const pairs = gatewayRecord(category).pairs;
      if (Array.isArray(pairs))
        for (const pair of pairs)
          if (Array.isArray(pair) && typeof pair[0] === "string")
            this.#knownCommands.add(pair[0].replace(/^\//u, "").toLowerCase());
    }
    return this.#commands;
  }
  async readUsage(): Promise<HostUsage | null> {
    try {
      const stats = await this.transport.request(
        "session.stats",
        { session_id: this.sessionId },
        this.transport.timeoutMs,
        false,
      );
      const projected = projectGatewayUsage(stats);
      if (projected) return projected;
    } catch (error) {
      if (!isUnknownGatewayMethodError(error)) throw error;
    }
    try {
      return projectGatewayUsage(
        await this.transport.request(
          "session.usage",
          { session_id: this.sessionId },
          this.transport.timeoutMs,
          false,
        ),
      );
    } catch (error) {
      if (isUnknownGatewayMethodError(error)) return null;
      throw error;
    }
  }
  readonly history: HermesGatewayHistory;
  #active: Active | null = null;
  #requests = new Map<string, AbortController>();
  /** Open approval server requests by their payload request_id, for approval.cancelled. */
  #approvalRequests = new Map<string, AbortController>();
  /** Pending approval prompts adopted from the create/resume snapshot. */
  #adoptedPrompts: GatewayRecord[] = [];
  #closed = false;
  #info: GatewayRecord;
  #publishTitle: ((title: string) => void) | undefined;
  #titleReadPending = false;
  #titleReadRunning = false;
  #revision: number | null = null;
  #generation: number | null = null;
  #subscriptionId: string | null = null;
  /** Thread's delegation guidance, injected as api_text on the first turn only. */
  #delegationGuidance: string | null;
  /** Host UI rendering capability note, injected as api_text on the first turn only. */
  #surfaceGuidance: string | null;
  constructor(
    readonly transport: HermesGatewayTransport,
    readonly sessionId: string,
    readonly nativeSessionId: string,
    info: GatewayRecord,
    bookkeeping: { revision?: unknown; generation?: unknown; subscriptionId?: unknown } = {},
    delegationGuidance: string | null = null,
    private readonly resolveGatewayModel?: HermesGatewayModelResolver,
    surfaceGuidance: string | null = HERMES_SURFACE_GUIDANCE,
  ) {
    this.#info = info;
    this.#delegationGuidance = delegationGuidance;
    this.#surfaceGuidance = surfaceGuidance;
    if (typeof bookkeeping.revision === "number") this.#revision = bookkeeping.revision;
    if (typeof bookkeeping.generation === "number") this.#generation = bookkeeping.generation;
    if (typeof bookkeeping.subscriptionId === "string")
      this.#subscriptionId = bookkeeping.subscriptionId;
    this.history = new HermesGatewayHistory({
      python: transport.runtime,
      cwd: transport.cwd,
      environment: transport.environment,
      nativeSessionId,
    });
    transport.onEvent = (event) => this.#event(event);
    transport.onRequest = (id, method, params) => {
      void this.#request(id, method, params).catch((error) => this.#fault(error));
    };
    transport.onFault = (error) => this.#fault(error);
  }
  watchTitle(publish: (title: string) => void): void {
    this.#publishTitle = publish;
    void this.#refreshTitle();
  }
  async #refreshTitle(): Promise<void> {
    if (!this.#publishTitle || !gatewayString(this.#info.title).trim()) return;
    this.#titleReadPending = true;
    if (this.#titleReadRunning) return;
    this.#titleReadRunning = true;
    try {
      while (this.#titleReadPending && !this.#closed && this.#publishTitle) {
        this.#titleReadPending = false;
        // The same title text can appear in both the derived and finalized info frames.
        // Read provenance from the attached profile instead of adopting the first frame.
        const title = await this.history.readTitle().catch(() => null);
        // A session.info that arrived during the read may carry a newer title; re-read before publishing.
        if (this.#titleReadPending) continue;
        if (!title || this.#closed) continue;
        const publish = this.#publishTitle;
        this.#publishTitle = undefined;
        publish(title);
      }
    } finally {
      this.#titleReadRunning = false;
    }
  }
  async openResult(confirmedSelection?: HermesGatewayModelSelection): Promise<HermesOpenResult> {
    const reasoning = await this.transport.request("config.get", {
      key: "reasoning",
      session_id: this.sessionId,
    });
    const currentThinkingOptionId = gatewayString(reasoning.value);
    // A session.info event may omit the provider even after the mutation
    // receipt confirmed it. Keep the confirmed route in the opening snapshot.
    const model = confirmedSelection?.provider
      ? confirmedSelection.model
      : gatewayString(this.#info.model);
    const provider = confirmedSelection?.provider ?? gatewayString(this.#info.provider);
    const currentModelId = provider ? `${provider}:${model}` : model;
    return {
      sessionId: this.nativeSessionId,
      session: {
        sessionId: this.nativeSessionId,
        models: currentModelId
          ? {
              currentModelId,
              availableModels: [
                { modelId: currentModelId, name: provider ? `${provider} / ${model}` : model },
              ],
            }
          : null,
        modes: {
          currentModeId: this.#info.yolo === true ? "dont_ask" : "default",
          availableModes: [
            { id: "default", name: "Native approval policy" },
            { id: "dont_ask", name: "Session YOLO" },
          ],
        },
        thinkingOptions: hermesGatewayThinkingOptions,
        ...(hermesGatewayThinkingOptions.some(({ id }) => id === currentThinkingOptionId)
          ? { currentThinkingOptionId }
          : {}),
      },
    };
  }
  async readNativeSnapshot(): Promise<HostThreadSnapshot> {
    return this.history.readSnapshot();
  }
  async setThinking(optionId: string): Promise<string> {
    if (!hermesGatewayThinkingOptions.some(({ id }) => id === optionId))
      throw new Error("Unsupported Hermes reasoning effort");
    const result = await this.transport.request("config.set", {
      key: "reasoning",
      value: optionId,
      scope: "session",
      session_id: this.sessionId,
    });
    if (
      result.value !== optionId ||
      (await this.transport.request("config.get", { key: "reasoning", session_id: this.sessionId }))
        .value !== optionId
    )
      throw new Error("Hermes did not confirm reasoning selection");
    return optionId;
  }
  async setModel(modelId: string, selection?: HermesGatewayModelSelection): Promise<void> {
    // Canonical wire: a model pick is the revision-fenced `session.mutate`
    // operation `model` — `config.set key=model` is refused with
    // `use_session_mutation_model` on this channel.
    const payload = selection ?? (await this.resolveGatewayModel?.(modelId)) ?? { model: modelId };
    if (this.#closed) throw new Error("Hermes gateway Session is unavailable");
    const revision = this.#revision;
    const generation = this.#generation;
    if (revision === null || generation === null)
      throw new Error("Hermes gateway Session revision is not known yet");
    const result = await this.transport.request("session.mutate", {
      session_id: this.sessionId,
      request_id: `codexhost-model-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      expected_revision: revision,
      expected_generation: generation,
      operation: "model",
      payload,
    });
    if (typeof result.revision === "number") this.#revision = result.revision;
    if (typeof result.execution_generation === "number")
      this.#generation = result.execution_generation;
    // Canonical wire: `config.get key="provider"` does not exist on this channel;
    // the mutation receipt carries the committed pick.
    const actualModel = gatewayString(result.model);
    const actualProvider = gatewayString(result.provider);
    const confirmed = payload.provider
      ? actualModel === payload.model && actualProvider === payload.provider
      : modelId === actualModel || modelId === `${actualProvider}:${actualModel}`;
    if (!confirmed) throw new Error("Hermes did not confirm the requested Model");
  }
  async setPermissionMode(modeId: string): Promise<void> {
    if (modeId !== "default" && modeId !== "dont_ask")
      throw new Error("Hermes gateway has no accept_edits mode");
    // Canonical session-scoped yolo refuses `scope` (only the global variant
    // takes it); value words are on/off and the reply is "1"/"0".
    const result = await this.transport.request("config.set", {
      key: "yolo",
      value: modeId === "dont_ask" ? "on" : "off",
      session_id: this.sessionId,
    });
    if (result.value !== (modeId === "dont_ask" ? "1" : "0"))
      throw new Error(
        "Hermes effective approval policy differs from the requested mode; check native global approvals policy",
      );
    // openResult() reports the mode from the cached session info; without this
    // write-back a switched YOLO still shows (and persists) the old mode.
    this.#info = { ...this.#info, yolo: modeId === "dont_ask" };
  }
  async #refreshCasFences(): Promise<void> {
    try {
      const resumed = await this.transport.request(
        "session.resume",
        { session_id: this.sessionId },
        this.transport.timeoutMs,
        false,
      );
      if (typeof resumed.revision === "number") this.#revision = resumed.revision;
      if (typeof resumed.execution_generation === "number")
        this.#generation = resumed.execution_generation;
    } catch {
      // Keep the latest known revision/generation if resume probe is unavailable.
    }
  }
  async #requestCompression(focus: string): Promise<GatewayRecord> {
    await this.#refreshCasFences();
    const runMutate = async (): Promise<GatewayRecord> => {
      const revision = this.#revision;
      const generation = this.#generation;
      if (revision === null || generation === null) {
        throw new Error("Hermes gateway Session revision is not known yet");
      }
      const result = await this.transport.request(
        "session.mutate",
        {
          session_id: this.sessionId,
          request_id: `codexhost-compress-${randomUUID()}`,
          expected_revision: revision,
          expected_generation: generation,
          operation: "compress",
          payload: focus ? { focus } : {},
        },
        300_000,
      );
      if (typeof result.revision === "number") this.#revision = result.revision;
      if (typeof result.execution_generation === "number")
        this.#generation = result.execution_generation;
      return result;
    };
    if (this.#revision !== null && this.#generation !== null) {
      try {
        return await runMutate();
      } catch (error) {
        if (isStaleCasError(error)) {
          await this.#refreshCasFences();
          return await runMutate();
        }
        if (!isUnknownGatewayMethodError(error)) throw error;
      }
    }
    return this.transport.request(
      "session.compress",
      { session_id: this.sessionId, focus_topic: focus },
      300_000,
    );
  }
  nativeCommandName(text: string): string | null {
    return hermesGatewayCommandName(text, this.#commands);
  }
  async runTurn(
    text: string,
    emit: Active["emit"],
    permission: Active["permission"],
    question?: Active["question"],
  ): Promise<HermesPromptResponse> {
    if (this.#active || this.#closed) throw new Error("Hermes gateway Session is unavailable");
    let resolveResult: (value: HermesPromptResponse) => void = () => undefined;
    let rejectResult: (error: Error) => void = () => undefined;
    const result = new Promise<HermesPromptResponse>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    void result.catch(() => undefined);
    const active: Active = {
      emit,
      permission,
      ...(question ? { question } : {}),
      resolve: resolveResult,
      reject: rejectResult,
      streamed: "",
      reasoning: "",
      toolIds: new Set(),
      admissionId: null,
    };
    this.#active = active;
    // Pending prompts adopted from the create/resume snapshot (an approval the
    // gateway still waits on) can only be answered once a turn context exists.
    void this.#adoptedPrompts
      .splice(0)
      .map((prompt) => void this.#respondAdoptedApproval(prompt, active).catch(() => undefined));
    const commandText = text.trim();
    const nativeCommand = this.nativeCommandName(text);
    try {
      if (nativeCommand === "compress") {
        const focus = commandText.slice(9).trim();
        const compact = await this.#requestCompression(focus);
        const summary = gatewayRecord(compact.summary);
        const previewLines =
          compact.status === "preview" && Array.isArray(compact.lines)
            ? compact.lines
                .filter((line): line is string => typeof line === "string" && line.length > 0)
                .join("\n")
            : "";
        const lockHeld = compact.lock_held === true;
        const explanation =
          previewLines ||
          [summary.headline, summary.token_line, summary.note, compact.message]
            .filter((value): value is string => typeof value === "string" && !!value)
            .join("\n") ||
          (lockHeld ? "Compression skipped: could not acquire the lock" : "");
        if (explanation) emit({ type: "agent.text", text: explanation });
        if (compact.status === "pending") {
          this.#fault(
            new Error(
              "Hermes compression remains pending; Session closed to prevent overlapping native work",
            ),
          );
          return await result;
        }
        const isAborted = compact.status === "aborted" || summary.aborted === true;
        const isSkipped =
          lockHeld ||
          compact.status === "noop" ||
          compact.status === "preview" ||
          summary.noop === true;
        const isCommittedCanonical =
          typeof compact.target_session_id === "string" ||
          typeof compact.message_count === "number";
        const isCompressed =
          !isAborted && !isSkipped && (compact.status === "compressed" || isCommittedCanonical);
        if (!isAborted && !isSkipped && !isCompressed)
          throw new Error("Hermes returned an unrecognized compression outcome");
        if (Object.keys(gatewayRecord(compact.usage)).length > 0) {
          this.#usage(gatewayRecord(compact.usage));
        }
        active.resolve({
          stopReason: "end_turn",
          // Keep the native lock explanation as the card summary, not a no-op label.
          ...(!focus &&
            !lockHeld &&
            compact.status !== "preview" && {
              compactionResult: isAborted ? "failed" : isCompressed ? "committed" : "noop",
            }),
          compactionOutcome: isAborted
            ? {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: explanation || "Hermes summary generation failed",
                  retryable: true,
                },
              }
            : isCompressed
              ? { status: "succeeded" }
              : { status: "cancelled", reason: explanation || "Hermes did not compact context" },
        });
      } else if (nativeCommand) {
        const response = await this.transport.request("slash.exec", {
          session_id: this.sessionId,
          command: commandText,
        });
        const output =
          typeof response.output === "string"
            ? response.output
            : typeof response.notice === "string"
              ? response.notice
              : null;
        if (output === null)
          throw new HermesTransportError(
            "protocolError",
            "Hermes slash.exec did not return terminal command output",
          );
        emit({ type: "agent.text", text: output });
        active.resolve({ stopReason: "end_turn" });
      } else {
        // Canonical wire: prompt.submit requires a caller-chosen submission id
        // (idempotent retries return the same admission) and answers with an
        // AdmissionStatus ("queued"/"started"), never "streaming".
        // clarify_batch=true routes the clarify tool's whole question set
        // through ONE `clarify` server request instead of one card per
        // question; the response handler below already speaks the batch shape.
        // The host rendering note and optional delegation guidance ride the FIRST
        // submit's api_text (model-facing only): the gateway process never sees the
        // bridge env, and resumed legacy `cli` sessions keep their frozen platform
        // prompt, so api_text updates model-facing context without mutating user
        // config or the persisted transcript.
        const apiText = composeFirstTurnApiText(
          text,
          this.#surfaceGuidance,
          this.#delegationGuidance,
        );
        active.beforeSubmitAck = [];
        active.submissionId = `codexhost-turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const submitted = await this.transport.request("prompt.submit", {
          session_id: this.sessionId,
          text,
          submission_id: active.submissionId,
          clarify_batch: true,
          ...(apiText ? { api_text: apiText } : {}),
        });
        if (submitted.status !== "queued" && submitted.status !== "started")
          this.#fault(new Error(`Hermes did not accept the turn (${String(submitted.status)})`));
        else {
          this.#surfaceGuidance = null;
          this.#delegationGuidance = null;
          if (active.admissionId === null && typeof submitted.admission_id === "string")
            active.admissionId = submitted.admission_id;
          const early = active.beforeSubmitAck;
          delete active.beforeSubmitAck;
          for (const event of early)
            if ((gatewayString(event.admission_id) || null) === active.admissionId)
              this.#event(event);
        }
      }
    } catch (error) {
      active.reject(error instanceof Error ? error : new Error(String(error)));
    }
    try {
      return await result;
    } finally {
      if (this.#active === active) this.#active = null;
      for (const controller of this.#requests.values()) controller.abort("cancelled");
      this.#requests.clear();
    }
  }
  async cancel(): Promise<void> {
    // Canonical wire: session.interrupt is generation-fenced.
    if (this.#generation === null) return;
    await this.transport.request("session.interrupt", {
      session_id: this.sessionId,
      execution_generation: this.#generation,
    });
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#requests.values()) controller.abort("cancelled");
    this.#requests.clear();
    this.#active?.reject(new Error("Hermes gateway Session closed"));
    try {
      // Canonical wire has no session.close; the viewer detaches with the
      // subscription id the create/resume receipt issued.
      if (this.#subscriptionId !== null)
        await this.transport.request("session.detach", {
          session_id: this.sessionId,
          subscription_id: this.#subscriptionId,
        });
    } catch {
      /* Process close still releases ownership. */
    }
    // The bridge process itself is NOT closed here: its lifetime is owned by
    // the adapter's warm pool (a faulted transport still closes itself in
    // #fault), so a settled session hands a healthy bridge back for reuse.
  }
  #fault(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#requests.values()) controller.abort("cancelled");
    this.#requests.clear();
    const fault = new HermesTransportError(
      "protocolError",
      error instanceof Error ? error.message : String(error),
    );
    this.#active?.reject(fault);
    this.onFault(fault);
    void this.transport.close();
  }
  #event(event: GatewayRecord): void {
    if (event.session_id !== this.sessionId || this.#closed) return;
    const payload = gatewayRecord(event.payload);
    if (event.type === "session.info") {
      this.#info = payload;
      if (typeof payload.revision === "number") this.#revision = payload.revision;
      if (typeof payload.execution_generation === "number")
        this.#generation = payload.execution_generation;
      void this.#refreshTitle();
      return;
    }
    if (event.type === "session.usage") {
      this.#usage(gatewayRecord(payload.usage));
      return;
    }
    if (event.type === "request.cancel") {
      const controller = this.#requests.get(gatewayString(payload.id));
      controller?.abort(payload.reason === "timeout" ? "expired" : "cancelled");
      return;
    }
    if (event.type === "approval.cancelled") {
      // Interrupts/reaps drop queued gateway approvals; resolve their waits as
      // cancelled so a permission prompt does not hang until its timeout.
      const ids = Array.isArray(payload.request_ids)
        ? payload.request_ids.filter((id): id is string => typeof id === "string")
        : [];
      for (const id of ids) {
        this.#approvalRequests.get(id)?.abort("cancelled");
        this.#approvalRequests.delete(id);
      }
      return;
    }
    const active = this.#active;
    if (!active) {
      if (event.type === "error") this.#fault(new Error(gatewayString(payload.message)));
      return;
    }
    // Turn events carry the admission they belong to; a completion from the
    // previous turn or another client's input in the SAME session must not
    // settle this Host turn (its text would surface as the final answer).
    const eventAdmission = gatewayString(event.admission_id);
    const eventType = gatewayString(event.type);
    const turnOutput = eventType.startsWith("message.") || eventType.startsWith("reasoning.");
    if (turnOutput && active.beforeSubmitAck) {
      // The gateway can emit before answering prompt.submit. Keep a bounded
      // window, preferentially retaining terminal frames over streamed deltas.
      const early = active.beforeSubmitAck;
      if (early.length === 32) {
        const delta = early.findIndex((frame) => frame.type !== "message.complete");
        if (delta >= 0) early.splice(delta, 1);
        else if (eventType === "message.complete") early.shift();
        else return;
      }
      early.push(event);
      return;
    }
    if (eventAdmission && active.admissionId && eventAdmission !== active.admissionId) {
      if (turnOutput) return;
    }
    const text = gatewayString(payload.text);
    if (event.type === "message.delta") {
      active.streamed += text;
      active.emit({ type: "agent.text", text });
    } else if (event.type === "reasoning.delta" || event.type === "reasoning.available") {
      if (event.type === "reasoning.delta" || !active.reasoning) {
        active.reasoning += text;
        active.emit({ type: "agent.thought", text });
      }
    } else if (event.type === "message.interim") {
      if (payload.already_streamed !== true) active.emit({ type: "agent.text", text });
      active.streamed = "";
      active.reasoning = "";
    } else if (event.type === "status.update") {
      if (payload.kind === "compacting") active.emit({ type: "compaction.started", text });
      else if (payload.kind === "compacted") active.emit({ type: "compaction.finished", text });
      else if (payload.kind === "warning") active.emit({ type: "status.warning", text });
    } else if (event.type === "tool.start" || event.type === "tool.complete") {
      const toolCallId = gatewayString(payload.tool_id);
      if (!toolCallId) return;
      const result = gatewayRecord(payload.result);
      const output =
        payload.result !== undefined
          ? typeof payload.result === "string"
            ? payload.result
            : JSON.stringify(payload.result)
          : gatewayString(payload.result_text) || gatewayString(payload.summary);
      const content: HermesToolContent[] = [
        ...(output
          ? [{ type: "content" as const, content: { type: "text" as const, text: output } }]
          : []),
        ...gatewayDiff(gatewayString(payload.inline_diff)),
      ];
      if (event.type === "tool.complete" && !active.toolIds.has(toolCallId))
        active.emit({
          type: "tool.call",
          toolCallId,
          update: {
            toolCallId,
            title: gatewayString(payload.name),
            rawInput: payload.args,
            status: "in_progress",
          },
        });
      active.toolIds.add(toolCallId);
      active.emit(
        event.type === "tool.start"
          ? {
              type: "tool.call",
              toolCallId,
              update: {
                toolCallId,
                title: gatewayString(payload.name),
                rawInput: payload.args,
                status: "in_progress",
              },
            }
          : {
              type: "tool.update",
              toolCallId,
              update: {
                toolCallId,
                status:
                  result.error || result.is_error === true || result.success === false
                    ? "failed"
                    : "completed",
                content,
              },
            },
      );
    } else if (event.type === "message.complete") {
      if (!active.streamed) active.emit({ type: "agent.text", text });
      else if (text.startsWith(active.streamed) && text.length > active.streamed.length)
        active.emit({ type: "agent.text", text: text.slice(active.streamed.length) });
      const reasoning = gatewayString(payload.reasoning);
      if (reasoning && !active.reasoning) active.emit({ type: "agent.thought", text: reasoning });
      else if (reasoning.startsWith(active.reasoning) && reasoning.length > active.reasoning.length)
        active.emit({ type: "agent.thought", text: reasoning.slice(active.reasoning.length) });
      const usage = gatewayRecord(payload.usage);
      const terminalUsage = projectGatewayUsage(usage);
      this.#usage(usage);
      const persistedTurn = gatewayRecord(payload.persisted_turn);
      const userRowId = persistedTurn.user_row_id;
      const completion = {
        ...(active.submissionId ? { submissionId: active.submissionId } : {}),
        ...(eventAdmission &&
        eventAdmission === active.admissionId &&
        typeof userRowId === "number" &&
        Number.isSafeInteger(userRowId) &&
        userRowId > 0
          ? { persistedTurn: { userRowId, complete: persistedTurn.complete === true } }
          : {}),
        ...(terminalUsage ? { usage: terminalUsage } : {}),
      };
      if (payload.status === "error")
        active.reject(
          new HermesNativeTurnError(
            gatewayString(payload.error) ||
              gatewayString(payload.failure_reason) ||
              "Hermes turn failed",
            completion,
          ),
        );
      else
        active.resolve({
          ...completion,
          stopReason: payload.status === "interrupted" ? "cancelled" : "end_turn",
          ...(payload.status === "complete" && text.trim() ? { finalAnswerText: text } : {}),
        });
    } else if (event.type === "error")
      active.reject(new Error(gatewayString(payload.message) || "Hermes gateway failed"));
  }
  #usage(usage: GatewayRecord): void {
    const projected = projectGatewayUsage(usage);
    if (!projected) return;
    if (this.#active) this.#active.emit({ type: "usage", usage: projected });
    else this.onUsage?.(projected);
  }
  async #request(id: string, method: string, params: GatewayRecord): Promise<void> {
    const active = this.#active;
    if (
      !active ||
      params.session_id !== this.sessionId ||
      !["clarify", "approval"].includes(method)
    ) {
      this.transport.rejectRequest(id);
      return;
    }
    const controller = new AbortController();
    this.#requests.set(id, controller);
    try {
      if (method === "clarify" && active.question) {
        const batch = Array.isArray(params.questions);
        const questions = batch
          ? (params.questions as unknown[]).map((value, index) =>
              question(gatewayRecord(value), String(index)),
            )
          : [question(params, "answer")];
        const response = await active.question({
          title: "Hermes",
          questions,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          const answers = Object.fromEntries(
            Object.entries(response.answers).map(([key, values]) => {
              const q = questions.find((entry) => entry.id === key);
              return [
                key,
                q?.type === "choice" && q.multiple ? JSON.stringify(values) : (values[0] ?? ""),
              ];
            }),
          );
          this.transport.respond(
            id,
            response.cancelled ? {} : batch ? { answers } : { answer: answers.answer ?? "" },
          );
        }
      } else if (method === "approval") {
        const choices = Array.isArray(params.choices) ? params.choices : ["once", "deny"];
        const options = choices.flatMap<HermesPermissionRequest["options"][number]>((choice) =>
          choice === "once"
            ? [{ id: "once", effect: "allowOnce", label: "Allow once" }]
            : choice === "session" || choice === "always"
              ? [
                  {
                    id: choice,
                    effect: choice === "session" ? "allowForSession" : "allowAlways",
                    label: choice === "session" ? "Allow for this session" : "Always allow",
                  },
                ]
              : choice === "deny"
                ? [{ id: "deny", effect: "deny", label: "Deny" }]
                : [],
        );
        const payloadRequestId = gatewayString(params.request_id);
        if (payloadRequestId) this.#approvalRequests.set(payloadRequestId, controller);
        try {
          const response = await active.permission({
            signal: controller.signal,
            title: gatewayString(params.description) || gatewayString(params.command),
            description: gatewayString(params.command) || gatewayString(params.description),
            options,
          });
          if (!controller.signal.aborted)
            this.transport.respond(id, {
              choice: response ?? "deny",
            });
        } finally {
          if (payloadRequestId) this.#approvalRequests.delete(payloadRequestId);
        }
      } else this.transport.rejectRequest(id);
    } finally {
      this.#requests.delete(id);
    }
  }
  /** Keep approval prompts from the create/resume snapshot for the next turn. */
  adoptPendingPrompts(prompts: unknown): void {
    if (!Array.isArray(prompts)) return;
    for (const entry of prompts) {
      const prompt = gatewayRecord(entry);
      if (gatewayString(prompt.kind) === "approval" && gatewayString(prompt.prompt_id))
        this.#adoptedPrompts.push(prompt);
    }
  }
  /**
   * Answer a snapshot-adopted approval through canonical `approval.respond`.
   * Clarify prompts are deliberately not answered here: a live clarify
   * question is served by the `clarify` server request (batch mode), and the
   * gateway re-issues still-open server requests to an attaching client.
   */
  async #respondAdoptedApproval(prompt: GatewayRecord, active: Active): Promise<void> {
    if (this.#closed) return;
    const promptId = gatewayString(prompt.prompt_id);
    const generation = prompt.execution_generation;
    const choices = Array.isArray(prompt.choices)
      ? prompt.choices.filter((choice): choice is string => typeof choice === "string")
      : ["once", "deny"];
    const options = choices.flatMap<HermesPermissionRequest["options"][number]>((choice) =>
      choice === "once"
        ? [{ id: "once", effect: "allowOnce", label: "Allow once" }]
        : choice === "session" || choice === "always"
          ? [
              {
                id: choice,
                effect: choice === "session" ? "allowForSession" : "allowAlways",
                label: choice === "session" ? "Allow for this session" : "Always allow",
              },
            ]
          : choice === "deny"
            ? [{ id: "deny", effect: "deny", label: "Deny" }]
            : [],
    );
    const response = await active.permission({
      signal: new AbortController().signal,
      title:
        gatewayString(prompt.description) ||
        gatewayString(prompt.command) ||
        "Hermes approval requested before this Session attached",
      description: gatewayString(prompt.command) || gatewayString(prompt.description),
      options,
    });
    if (this.#closed) return;
    if (typeof generation === "number")
      await this.transport.request(
        "approval.respond",
        {
          session_id: this.sessionId,
          execution_generation: generation,
          prompt_id: promptId,
          choice: response ?? "deny",
        },
        this.transport.timeoutMs,
        false,
      );
  }
}

function isUnknownGatewayMethodError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown method|method not found|unsupported method|-32601/iu.test(message);
}

function isStaleCasError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /revision_conflict|stale_generation/iu.test(message);
}

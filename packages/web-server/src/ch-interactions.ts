import type {
  ClientInteraction,
  ClientThreadSnapshot,
  GroupInteractionQuestionAnswer,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { type EventHub, RpcError } from "./transport.ts";

type Answer = { answers?: Array<{ id: string; selected?: string[]; custom?: string }> };
type ApprovalEffect = "allowOnce" | "allowForSession" | "allowAlways" | "deny";
type ApprovalFile = { path: string; diff?: string; kind?: "add" | "update" | "delete" };

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function commandText(value: unknown): string | undefined {
  const direct = nonEmptyText(value);
  if (direct !== undefined) return direct;
  if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string"))
    return value.map((entry) => (/\s/u.test(entry) ? JSON.stringify(entry) : entry)).join(" ");
  return undefined;
}

function fileChangeKind(value: unknown): ApprovalFile["kind"] {
  const type = typeof value === "string" ? value : record(value).type;
  if (type === "add" || type === "create") return "add";
  if (type === "delete") return "delete";
  if (type === "update" || type === "modify" || type === "edit") return "update";
  return undefined;
}

function normalizeEffect(effect: string): ApprovalEffect {
  if (effect === "deny" || effect === "allowForSession" || effect === "allowAlways") return effect;
  return "allowOnce";
}

function findCorrelatedItem(
  snapshot: ClientThreadSnapshot | undefined,
  itemId: string | undefined,
): Record<string, unknown> | undefined {
  if (!itemId || !snapshot) return undefined;
  const turnLists = [snapshot.turnsPage?.data, snapshot.thread?.turns];
  for (const turns of turnLists) {
    if (!Array.isArray(turns)) continue;
    for (const turn of turns) {
      if (!Array.isArray(turn.items)) continue;
      for (const item of turn.items) {
        if (item.id === itemId) return item as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

function extractApprovalFiles(
  params: Record<string, unknown>,
  subject: Record<string, unknown>,
  item: Record<string, unknown> | undefined,
): ApprovalFile[] {
  const rawChanges = params.changes ?? subject.changes ?? item?.changes;
  const files: ApprovalFile[] = [];
  const seen = new Set<string>();
  const pushFile = (path: string | undefined, diff?: string, kind?: ApprovalFile["kind"]) => {
    if (!path) return;
    const key = `${path}\0${diff ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push({
      path,
      ...(diff ? { diff } : {}),
      ...(kind ? { kind } : {}),
    });
  };
  if (Array.isArray(rawChanges)) {
    for (const entry of rawChanges) {
      const candidate = record(entry);
      const path = nonEmptyText(candidate.path) ?? nonEmptyText(candidate.file_path);
      const diff = nonEmptyText(candidate.diff) ?? nonEmptyText(candidate.unifiedDiff);
      pushFile(path, diff, fileChangeKind(candidate.kind));
    }
  } else if (rawChanges && typeof rawChanges === "object") {
    for (const [path, entry] of Object.entries(record(rawChanges))) {
      const candidate = record(entry);
      const diff = nonEmptyText(candidate.diff) ?? nonEmptyText(candidate.unifiedDiff);
      pushFile(nonEmptyText(path), diff, fileChangeKind(candidate.kind));
    }
  }
  if (files.length === 0) {
    const fallbackPaths = [
      ...(Array.isArray(params.paths) ? params.paths.map(nonEmptyText) : []),
      ...(Array.isArray(subject.paths) ? subject.paths.map(nonEmptyText) : []),
      nonEmptyText(params.grantRoot),
    ];
    for (const path of fallbackPaths) pushFile(path);
  }
  return files;
}

/** Translate the public Host's existing Codex UI response shape, not Harness SDK
 * protocols. The Host validates native options again and arbitrates with GUI. */
function presentation(
  pending: ClientInteraction,
  snapshot?: ClientThreadSnapshot,
): {
  questions: unknown[];
  result: (answer: unknown) => Record<string, unknown>;
} {
  const interaction = pending.interaction;
  if (interaction.type === "approval") {
    const isCommandApproval = pending.request.method === "item/commandExecution/requestApproval";
    const isFileApproval = pending.request.method === "item/fileChange/requestApproval";
    const nativeApproval = isCommandApproval || isFileApproval;
    const params = record(pending.request.params);
    const subject = record(interaction.subject);
    const item = findCorrelatedItem(
      snapshot,
      nonEmptyText(params.itemId) ?? nonEmptyText(subject.itemId),
    );
    const command = isCommandApproval
      ? (commandText(params.command) ?? commandText(subject.command) ?? commandText(item?.command))
      : undefined;
    const files = isFileApproval ? extractApprovalFiles(params, subject, item) : [];
    const toolLabel = isCommandApproval ? "bash" : isFileApproval ? "files" : undefined;
    const labels = interaction.actions.map((action, index) =>
      interaction.actions.filter((other) => other.label === action.label).length > 1
        ? `${action.label} (${index + 1})`
        : action.label,
    );
    return {
      questions: [
        {
          id: "approval",
          question: interaction.title,
          ...(!nativeApproval && interaction.description
            ? { detail: interaction.description }
            : {}),
          options: labels.map((label) => ({ label })),
          multiSelect: false,
          allowOther: false,
          intent: {
            kind: "approval",
            ...(toolLabel ? { toolLabel } : {}),
            ...(command ? { command } : {}),
            ...(files.length > 0 ? { files } : {}),
            actions: interaction.actions.map((action, index) => ({
              label: labels[index] ?? action.label,
              effect: normalizeEffect(action.effect),
            })),
          },
        },
      ],
      result(value) {
        const answer = (value as Answer | undefined)?.answers?.find(
          (entry) => entry.id === "approval",
        );
        if (value == null || (answer?.selected?.length === 0 && !answer.custom)) {
          if (nativeApproval) {
            const deny =
              interaction.actions.find((action) => action.id === "decline") ??
              interaction.actions.find((action) => action.id === "cancel");
            if (!deny) throw new Error("Choose one of the native approval actions");
            return { decision: deny.id };
          }
          return { action: "decline" };
        }
        const action = interaction.actions[labels.indexOf(answer?.selected?.[0] ?? "")];
        if (!action || answer?.custom || answer?.selected?.length !== 1)
          throw new Error("Choose one of the native approval actions");
        if (nativeApproval) return { decision: action.id };
        const params = record(pending.request.params);
        if ("actionId" in record(record(params.requestedSchema).properties))
          return { action: "accept", content: { actionId: action.id } };
        if (action.effect === "deny") return { action: "decline" };
        if (action.effect === "allowOnce") return { action: "accept", content: {} };
        if (action.effect === "allowForSession" || action.effect === "allowAlways")
          return {
            action: "accept",
            content: {},
            _meta: { persist: action.effect === "allowAlways" ? "always" : "session" },
          };
        throw new Error("Host approval action is unsupported by this client version");
      },
    };
  }
  return {
    questions: interaction.questions.map((question) => ({
      id: question.id,
      question: question.prompt,
      ...(interaction.title ? { header: interaction.title } : {}),
      ...(question.type === "choice"
        ? {
            options: question.options.map((option) => ({
              label: option.label,
              description: option.description ?? "",
            })),
            multiSelect: question.multiple,
            allowOther: question.allowOther,
          }
        : {}),
    })),
    result(value) {
      // Native async messages are dismissed with a per-question Skip, not a tool cancellation.
      if (value === null && pending.request.method === "request_user_input_async")
        return { answers: { [interaction.questions[0]!.id]: { answers: [] } } };
      if (value === null && pending.request.method === "mcpServer/elicitation/request")
        return { action: "cancel" };
      const answers: Record<string, { answers: string[] }> = {};
      for (const answer of (value as Answer | undefined)?.answers ?? []) {
        const question = interaction.questions.find((question) => question.id === answer.id);
        if (!question) throw new Error("Unknown native question");
        if (question.type === "choice" && answer.custom && !question.allowOther)
          throw new Error("This native question only accepts its listed choices");
        answers[answer.id] = {
          answers: [...(answer.selected ?? []), ...(answer.custom ? [answer.custom] : [])],
        };
      }
      return { answers };
    },
  };
}

export interface ChInteractionsQuestionAnsweredEvent {
  readonly sessionId: string;
  readonly threadId: string;
  readonly requestId: string | number;
  readonly turnId?: string | undefined;
  readonly items: readonly GroupInteractionQuestionAnswer[];
}

export interface ChInteractionsOptions {
  readonly onQuestionAnswered?:
    ((event: ChInteractionsQuestionAnsweredEvent) => void | Promise<void>) | undefined;
}

const MAX_RECORDED_QUESTION_ITEMS = 32;
const MAX_RECORDED_QUESTION_PROMPT_CHARS = 1_000;
const MAX_RECORDED_QUESTION_ANSWERS = 32;
const MAX_RECORDED_QUESTION_ANSWER_CHARS = 2_000;

function boundText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${Array.from(trimmed)
    .slice(0, maxChars - 1)
    .join("")}…`;
}

function extractAnsweredQuestionItems(
  pending: ClientInteraction,
  answer: unknown,
): GroupInteractionQuestionAnswer[] {
  if (pending.kind !== "question" || pending.interaction.type !== "question" || answer == null) {
    return [];
  }
  const byId = new Map(
    ((answer as Answer | undefined)?.answers ?? []).map((entry) => [entry.id, entry] as const),
  );
  const items: GroupInteractionQuestionAnswer[] = [];
  for (const question of pending.interaction.questions.slice(0, MAX_RECORDED_QUESTION_ITEMS)) {
    const prompt = boundText(question.prompt, MAX_RECORDED_QUESTION_PROMPT_CHARS);
    if (!prompt) continue;
    const entry = byId.get(question.id);
    const selected = (entry?.selected ?? [])
      .map((value) => boundText(value, MAX_RECORDED_QUESTION_ANSWER_CHARS))
      .filter((value) => value.length > 0);
    const custom = entry?.custom ? boundText(entry.custom, MAX_RECORDED_QUESTION_ANSWER_CHARS) : "";
    const answers = (custom ? [...selected, custom] : selected).slice(
      0,
      MAX_RECORDED_QUESTION_ANSWERS,
    );
    items.push({
      prompt,
      answers,
      ...(answers.length === 0 ? { skipped: true } : {}),
    });
  }
  return items;
}

const MAX_SESSION_VERSIONS = 512;

export class ChInteractions {
  private pending = new Map<string, { sessionId: string; threadId: string; cancel: () => void }>();
  private sessionVersions = new Map<string, number>();
  private sessionSnapshots = new Map<string, { epoch: string; showsWriterConflict: boolean }>();
  private clearVersion = 0;
  constructor(
    private readonly host: NonNullable<ChHostClient["realtime"]>,
    private readonly events: EventHub,
    private readonly error: (sessionId: string, message: string | null) => void,
    private readonly options?: ChInteractionsOptions,
  ) {}
  update(snapshot: ClientThreadSnapshot, sessionId = String(snapshot.thread.id)): void {
    const threadId = String(snapshot.thread.id);
    const epoch = snapshot.cursor.epoch;
    const previous = this.sessionSnapshots.get(sessionId);
    if (previous && previous.epoch !== epoch) {
      this.bumpSessionVersion(sessionId);
    }
    const message = snapshot.thread.nativeInteractionError ?? snapshot.thread.nativeSendError;
    this.sessionSnapshots.delete(sessionId);
    this.sessionSnapshots.set(sessionId, {
      epoch,
      showsWriterConflict:
        typeof message === "string" && message === snapshot.thread.nativeSendError,
    });
    if (typeof message === "string") this.error(sessionId, message);
    else if (previous?.showsWriterConflict || !snapshot.interactions.length)
      this.error(sessionId, null);
    const keyOf = (requestId: string | number) => JSON.stringify([sessionId, epoch, requestId]);
    const keys = new Set(snapshot.interactions.map((value) => keyOf(value.requestId)));
    for (const [key, pending] of this.pending)
      if (pending.sessionId === sessionId && !keys.has(key)) {
        this.pending.delete(key);
        pending.cancel();
      }
    for (const request of snapshot.interactions) {
      const key = keyOf(request.requestId);
      if (this.pending.has(key)) continue;
      const view = presentation(request, snapshot);
      const invocation = this.events.invoke("user-questions/request", sessionId, {
        questions: view.questions,
      });
      const pending = { sessionId, threadId, cancel: invocation.cancel };
      const clearVersion = this.clearVersion;
      const sessionVersion = this.sessionVersions.get(sessionId) ?? 0;
      const isCurrent = () =>
        this.clearVersion === clearVersion &&
        (this.sessionVersions.get(sessionId) ?? 0) === sessionVersion &&
        this.sessionSnapshots.get(sessionId)?.epoch === epoch;
      this.pending.set(key, pending);
      const respond = async (answer: unknown) => {
        if (this.pending.get(key) !== pending || !isCurrent()) return;
        try {
          await this.host.respond({
            epoch,
            requestId: request.requestId,
            threadId,
            result: view.result(answer),
          });
          if (this.options?.onQuestionAnswered) {
            const items = extractAnsweredQuestionItems(request, answer);
            if (items.some((item) => item.answers.length > 0)) {
              const turnId = nonEmptyText(record(request.request.params).turnId);
              void Promise.resolve(
                this.options.onQuestionAnswered({
                  sessionId,
                  threadId,
                  requestId: request.requestId,
                  ...(turnId !== undefined ? { turnId } : {}),
                  items,
                }),
              ).catch(() => undefined);
            }
          }
          if (isCurrent() && !this.sessionSnapshots.get(sessionId)?.showsWriterConflict)
            this.error(sessionId, null);
        } catch (error) {
          if (this.pending.get(key) === pending) this.pending.delete(key);
          if (!isCurrent()) return;
          const currentSnapshot = this.sessionSnapshots.get(sessionId);
          if (currentSnapshot) currentSnapshot.showsWriterConflict = false;
          this.error(
            sessionId,
            error instanceof Error ? error.message : "Interaction response failed",
          );
          // Read-only reconciliation, never resend an answer after an unknown outcome.
          const current = await this.host.snapshot(threadId).catch(() => undefined);
          if (current && isCurrent() && current.cursor.epoch === epoch) {
            this.update(current, sessionId);
          }
        }
      };
      void invocation.result.then(respond, (error: unknown) => {
        // Only an explicit dismissal answers the Host; withdrawing a card is not a reply.
        if (error instanceof RpcError && error.code === "ASK_CANCELLED") return respond(null);
      });
    }
    this.pruneSessionTracking();
  }
  hasPending(sessionId: string): boolean {
    for (const value of this.pending.values()) {
      if (value.sessionId === sessionId) return true;
    }
    return false;
  }
  clearSession(sessionId: string): void {
    const hadSnapshot = this.sessionSnapshots.delete(sessionId);
    let hadPending = false;
    for (const [key, value] of this.pending) {
      if (value.sessionId === sessionId) {
        hadPending = true;
        this.pending.delete(key);
        value.cancel();
      }
    }
    if (hadPending || hadSnapshot || this.sessionVersions.has(sessionId)) {
      this.bumpSessionVersion(sessionId);
      this.pruneSessionTracking();
    }
  }
  clear(): void {
    this.clearVersion++;
    this.sessionVersions.clear();
    for (const [sessionId, snapshot] of this.sessionSnapshots)
      if (snapshot.showsWriterConflict) this.error(sessionId, null);
    this.sessionSnapshots.clear();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const value of pending) value.cancel();
  }
  private bumpSessionVersion(sessionId: string): void {
    const next = (this.sessionVersions.get(sessionId) ?? 0) + 1;
    this.sessionVersions.delete(sessionId);
    this.sessionVersions.set(sessionId, next);
  }
  private pruneSessionTracking(): void {
    if (
      this.sessionVersions.size <= MAX_SESSION_VERSIONS &&
      this.sessionSnapshots.size <= MAX_SESSION_VERSIONS
    )
      return;
    const activeSessions = new Set<string>();
    for (const value of this.pending.values()) activeSessions.add(value.sessionId);
    for (const key of this.sessionVersions.keys()) {
      if (this.sessionVersions.size <= MAX_SESSION_VERSIONS) break;
      if (!activeSessions.has(key)) this.sessionVersions.delete(key);
    }
    for (const key of this.sessionSnapshots.keys()) {
      if (this.sessionSnapshots.size <= MAX_SESSION_VERSIONS) break;
      if (!activeSessions.has(key)) this.sessionSnapshots.delete(key);
    }
  }
}

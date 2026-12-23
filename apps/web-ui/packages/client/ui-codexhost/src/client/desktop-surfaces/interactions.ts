/**
 * Translates Host-scoped `ClientInteraction` entries from `codexhost/groups/interactions/list`
 * into `PendingQuestionLike` carriers consumed by `GroupInteractionTray` / `PendingInteractionBody`.
 * Mirrors the answer encoding contract of `packages/web-server/src/ch-interactions.ts`.
 */
import type { ClientInteraction, GroupMemberInteractionEntry } from "@codexhost/shared-contracts";
import type {
  ApprovalCardActionEffect,
  ApprovalCardFileDiff,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  PendingQuestionItemLike,
  PendingQuestionLike,
} from "../shared/PendingInteractionBody.tsx";

type QuestionAnswerPayload = Parameters<PendingQuestionLike["answer"]>[0];

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function commandText(value: unknown): string | undefined {
  const direct = nonEmptyText(value);
  if (direct !== undefined) return direct;
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry): entry is string => typeof entry === "string")
  ) {
    return value.map((entry) => (/\s/u.test(entry) ? JSON.stringify(entry) : entry)).join(" ");
  }
  return undefined;
}

function fileChangeKind(value: unknown): ApprovalCardFileDiff["kind"] {
  const type = typeof value === "string" ? value : asRecord(value).type;
  if (type === "add" || type === "create") return "add";
  if (type === "delete") return "delete";
  if (type === "update" || type === "modify" || type === "edit") return "update";
  return undefined;
}

function normalizeApprovalEffect(effect: string): ApprovalCardActionEffect {
  if (effect === "deny" || effect === "allowForSession" || effect === "allowAlways") {
    return effect;
  }
  return "allowOnce";
}

function extractApprovalFiles(
  params: Record<string, unknown>,
  subject: Record<string, unknown>,
): ApprovalCardFileDiff[] {
  const rawChanges = params.changes ?? subject.changes;
  const files: ApprovalCardFileDiff[] = [];
  const seen = new Set<string>();
  const pushFile = (
    path: string | undefined,
    diff?: string,
    kind?: ApprovalCardFileDiff["kind"],
  ) => {
    if (!path) return;
    const key = `${path}\0${diff ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push({
      path,
      ...(diff !== undefined ? { diff } : {}),
      ...(kind !== undefined ? { kind } : {}),
    });
  };
  if (Array.isArray(rawChanges)) {
    for (const entry of rawChanges) {
      const candidate = asRecord(entry);
      const path = nonEmptyText(candidate.path) ?? nonEmptyText(candidate.file_path);
      const diff = nonEmptyText(candidate.diff) ?? nonEmptyText(candidate.unifiedDiff);
      pushFile(path, diff, fileChangeKind(candidate.kind));
    }
  } else if (rawChanges !== null && typeof rawChanges === "object") {
    for (const [path, entry] of Object.entries(asRecord(rawChanges))) {
      const candidate = asRecord(entry);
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

/** Unique React & reconciliation key per interaction so consecutive questions never share draft/busy state. */
export function desktopInteractionKey(
  entry: Pick<GroupMemberInteractionEntry, "threadId" | "epoch" | "interaction">,
): string {
  return `desktop:${entry.threadId}:${entry.epoch}:${String(entry.interaction.requestId)}`;
}

/** Build the Host RPC `result` payload for a `ClientInteraction` answer or dismissal (`null`). */
export function encodeClientInteractionResult(
  pending: ClientInteraction,
  value: QuestionAnswerPayload | null,
): Record<string, unknown> {
  const interaction = pending.interaction;
  if (interaction.type === "approval") {
    const method = pending.request.method;
    const nativeApproval =
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval";
    const labels = interaction.actions.map((action, index) =>
      interaction.actions.filter((other) => other.label === action.label).length > 1
        ? `${action.label} (${index + 1})`
        : action.label,
    );
    const answer = value?.answers.find((entry) => entry.id === "approval");
    if (
      value === null ||
      (answer !== undefined && answer.selected.length === 0 && !answer.custom)
    ) {
      if (nativeApproval) {
        const deny =
          interaction.actions.find((action) => action.id === "decline") ??
          interaction.actions.find((action) => action.id === "cancel");
        if (!deny) throw new Error("Choose one of the native approval actions");
        return { decision: deny.id };
      }
      return { action: "decline" };
    }
    const action = interaction.actions[labels.indexOf(answer?.selected[0] ?? "")];
    if (!action || answer?.custom || answer?.selected.length !== 1) {
      throw new Error("Choose one of the native approval actions");
    }
    if (nativeApproval) return { decision: action.id };
    const params = asRecord(pending.request.params);
    if ("actionId" in asRecord(asRecord(params.requestedSchema).properties)) {
      return { action: "accept", content: { actionId: action.id } };
    }
    if (action.effect === "deny") return { action: "decline" };
    if (action.effect === "allowOnce") return { action: "accept", content: {} };
    if (action.effect === "allowForSession" || action.effect === "allowAlways") {
      return {
        action: "accept",
        content: {},
        _meta: { persist: action.effect === "allowAlways" ? "always" : "session" },
      };
    }
    throw new Error("Host approval action is unsupported by this client version");
  }

  const method = pending.request.method;
  if (value === null && method === "request_user_input_async" && interaction.questions.length > 0) {
    return { answers: { [interaction.questions[0]!.id]: { answers: [] } } };
  }
  if (value === null && method === "mcpServer/elicitation/request") {
    return { action: "cancel" };
  }
  const answers = Object.create(null) as Record<string, { answers: string[] }>;
  for (const answer of value?.answers ?? []) {
    const question = interaction.questions.find((item) => item.id === answer.id);
    if (!question) throw new Error("Unknown native question");
    if (question.type === "choice" && answer.custom && !question.allowOther) {
      throw new Error("This native question only accepts its listed choices");
    }
    answers[answer.id] = {
      answers: [...answer.selected, ...(answer.custom ? [answer.custom] : [])],
    };
  }
  return { answers };
}

/** Convert a Host `GroupMemberInteractionEntry` into a `PendingQuestionLike` for `GroupInteractionTray`. */
export function toDesktopPendingInteraction(
  entry: GroupMemberInteractionEntry,
  onRespond: (result: Record<string, unknown>) => Promise<void>,
): PendingQuestionLike {
  const pending = entry.interaction;
  const interaction = pending.interaction;
  const key = desktopInteractionKey(entry);

  if (interaction.type === "approval") {
    const method = pending.request.method;
    const isCommandApproval = method === "item/commandExecution/requestApproval";
    const isFileApproval = method === "item/fileChange/requestApproval";
    const nativeApproval = isCommandApproval || isFileApproval;
    const params = asRecord(pending.request.params);
    const subject = asRecord(interaction.subject);
    const command = isCommandApproval
      ? (commandText(params.command) ?? commandText(subject.command))
      : undefined;
    const files = isFileApproval ? extractApprovalFiles(params, subject) : [];
    const toolLabel = isCommandApproval ? "bash" : isFileApproval ? "files" : undefined;
    const labels = interaction.actions.map((action, index) =>
      interaction.actions.filter((other) => other.label === action.label).length > 1
        ? `${action.label} (${index + 1})`
        : action.label,
    );
    const questionItem: PendingQuestionItemLike = {
      id: "approval",
      question: interaction.title,
      ...(!nativeApproval && interaction.description ? { detail: interaction.description } : {}),
      options: labels.map((label) => ({ label })),
      multiSelect: false,
      allowOther: false,
      intent: {
        kind: "approval",
        ...(toolLabel !== undefined ? { toolLabel } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(files.length > 0 ? { files } : {}),
        actions: interaction.actions.map((action, index) => ({
          label: labels[index] ?? action.label,
          effect: normalizeApprovalEffect(action.effect),
        })),
      },
    };
    return {
      kind: "approval",
      key,
      questions: [questionItem],
      answer: async (answer) => {
        await onRespond(encodeClientInteractionResult(pending, answer));
      },
      dismiss: async () => {
        await onRespond(encodeClientInteractionResult(pending, null));
      },
    };
  }

  const questions: PendingQuestionItemLike[] = interaction.questions.map((question) => ({
    id: question.id,
    question: question.prompt,
    ...(interaction.title ? { header: interaction.title } : {}),
    ...(question.type === "choice"
      ? {
          options: question.options.map((option) => ({
            label: option.label,
            ...(option.description !== undefined ? { description: option.description } : {}),
          })),
          multiSelect: question.multiple,
          allowOther: question.allowOther,
        }
      : {}),
  }));

  return {
    kind: "question",
    key,
    questions,
    answer: async (answer) => {
      await onRespond(encodeClientInteractionResult(pending, answer));
    },
    dismiss: async () => {
      await onRespond(encodeClientInteractionResult(pending, null));
    },
  };
}

/** Detect JSON-RPC `-32601` / Method not found from older Hosts without `groups/interactions/*`. */
export function isUnsupportedGroupInteractionsError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (
      code === -32601 ||
      code === "-32601" ||
      code === "groups/unsupported" ||
      code === "rpc/method-not-found"
    ) {
      return true;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "");
  return /(?:-32601|method not found|unknown method|unsupported method|unknown group room method|method is not available|no handler for)/iu.test(
    message,
  );
}

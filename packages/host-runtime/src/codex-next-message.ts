import {
  CODEX_NEXT_MESSAGE_PROMPT,
  codexNextMessageResultSchema,
  type CodexNextMessageParams,
  type CodexNextMessageResult,
} from "@codexhost/shared-contracts";
import type { NativeClientChannel, NativeClientReply } from "./native-client-channel.js";

const MAX_SUGGESTION_CHARS = 300;
const INTERNAL_PROMPT_PREFIX =
  "write the message the user is most likely to send next in this session";

function resultOf(reply: NativeClientReply): Record<string, unknown> | null {
  if (!("result" in reply) || typeof reply.result !== "object" || reply.result === null)
    return null;
  return reply.result as Record<string, unknown>;
}

function unsupported(reply: NativeClientReply): boolean {
  if (!("error" in reply)) return false;
  return (
    reply.error.code === -32601 ||
    /method\s+(not found|unavailable)|unknown method|unsupported/i.test(reply.error.message)
  );
}

/** Keep the one-line, user-facing part of Codex's sample response. */
export function sanitizeCodexNextMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part !== "" && !part.startsWith("```"));
  if (line === undefined) return null;
  let text = line.replace(/^>\s*/u, "").trim();
  text = text.replace(/^(?:user|next message|suggestion)\s*[:：]\s*/iu, "").trim();
  const quoted = /^(?:["'`“‘「『])(.*)(?:["'`”’」』])$/u.exec(text);
  if (quoted?.[1] !== undefined) text = quoted[1].trim();
  if (
    text === "" ||
    /^none\.?$/iu.test(text) ||
    text.toLowerCase().includes(INTERNAL_PROMPT_PREFIX) ||
    /^<[^>]+>$/u.test(text)
  )
    return null;
  return [...text].slice(0, MAX_SUGGESTION_CHARS).join("");
}

function turnIdFromThreadRead(reply: NativeClientReply): string | undefined {
  const thread = resultOf(reply)?.thread;
  if (typeof thread !== "object" || thread === null) return undefined;
  const turns = (thread as { turns?: unknown }).turns;
  if (!Array.isArray(turns)) return undefined;
  const last = turns.at(-1);
  return typeof last === "object" &&
    last !== null &&
    typeof (last as { id?: unknown }).id === "string" &&
    (last as { status?: unknown }).status !== "inProgress" &&
    (last as { status?: unknown }).status !== "running"
    ? (last as { id: string }).id
    : undefined;
}

function latestTurnId(reply: NativeClientReply): string | undefined {
  const data = resultOf(reply)?.data;
  if (!Array.isArray(data)) return undefined;
  const turn = data[0];
  if (
    typeof turn !== "object" ||
    turn === null ||
    typeof (turn as { id?: unknown }).id !== "string"
  )
    return undefined;
  if ((turn as { status?: unknown }).status === "inProgress") return undefined;
  return (turn as { id: string }).id;
}

export async function sampleCodexNextMessage(
  native: NativeClientChannel,
  params: CodexNextMessageParams,
): Promise<{ result: CodexNextMessageResult } | { error: { code: number; message: string } }> {
  let expectedTurnId = params.expectedTurnId;
  if (expectedTurnId === undefined) {
    const listed = await native.request("thread/turns/list", {
      threadId: params.threadId,
      limit: 1,
      sortDirection: "desc",
      itemsView: "summary",
    });
    if ("error" in listed) {
      if (unsupported(listed)) {
        const read = await native.request("thread/read", {
          threadId: params.threadId,
          includeTurns: true,
        });
        if ("error" in read && unsupported(read))
          return {
            result: codexNextMessageResultSchema.parse({
              supported: false,
              text: null,
              sourceTurnId: null,
            }),
          };
        if ("error" in read) return read;
        expectedTurnId = turnIdFromThreadRead(read);
      } else {
        return listed;
      }
    } else {
      expectedTurnId = latestTurnId(listed);
    }
  }
  if (expectedTurnId === undefined)
    return { result: { supported: true, text: null, sourceTurnId: null } };

  const reply = await native.request("thread/sample", {
    threadId: params.threadId,
    expectedTurnId,
    prompt: CODEX_NEXT_MESSAGE_PROMPT,
    effort: "low",
    threadSource: "composer_predictions",
    turnTrigger: "composer_predictions",
    responsesapiClientMetadata: { generation_trigger: "composer_prediction" },
  });
  if (unsupported(reply)) return { result: { supported: false, text: null, sourceTurnId: null } };
  if ("error" in reply) return reply;
  const result = resultOf(reply);
  const sourceTurnId =
    typeof result?.sourceTurnId === "string" ? result.sourceTurnId : expectedTurnId;
  return {
    result: {
      supported: true,
      text: sanitizeCodexNextMessage(result?.text),
      sourceTurnId,
    },
  };
}

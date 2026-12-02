import type { Readable } from "node:stream";
import {
  groupMemberHandleSchema,
  groupRoomIdSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  type GroupMessage,
} from "@codexhost/shared-contracts";
import { parseDelegationArguments, parseDelegationTurnRange } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import type { GroupRoomHost } from "./group-room-host.js";

export const GROUP_CLI_READ = "/v1/group/read";
export const GROUP_CLI_POST = "/v1/group/post";
export type GroupCliApi = Pick<GroupRoomHost, "read" | "postFromCli"> & {
  activeNativeThreadIds(): readonly string[];
};

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);

export function routeGroupCliRequest(
  api: GroupCliApi | undefined,
  route: string,
  body: Record<string, unknown>,
  auth?: DelegationCallerAuthContext,
) {
  if (!api)
    throw new DelegationControlError("UNSUPPORTED", "Group Rooms are unavailable on this Host");
  if (route === GROUP_CLI_READ) {
    const parsed = groupsReadMessagesParamsSchema.safeParse(body);
    if (!parsed.success) throw invalid("Invalid group read parameters");
    return api.read(parsed.data);
  }
  const { handles = [], callerThreadId, ...post } = body;
  const parsed = groupsPostMessageParamsSchema.safeParse(post);
  if (
    !parsed.success ||
    !Array.isArray(handles) ||
    !handles.every((handle): handle is string => groupMemberHandleSchema.safeParse(handle).success)
  )
    throw invalid("Invalid group post parameters");
  let threadId: string | undefined;
  if (auth?.kind === "agent") {
    threadId = auth.boundThreadId;
    if (!threadId && typeof callerThreadId === "string") {
      const activeNative = api.activeNativeThreadIds();
      if (activeNative.length > 1) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "Multiple native Codex Threads are active; reply normally in your turn instead of calling group post",
        );
      }
      if (activeNative.length === 1 && activeNative[0] === callerThreadId) {
        threadId = callerThreadId;
      }
    }
    if (!threadId)
      throw new DelegationControlError(
        "FORBIDDEN",
        "Group posting from a managed session requires an active Thread identity",
      );
  }
  return api.postFromCli(parsed.data, handles, threadId);
}

function formatMessage(message: GroupMessage): string {
  const sender = message.senderHandle ? `@${message.senderHandle}` : message.senderType;
  return `[${message.seq}] ${sender} (${message.senderType}): ${message.content}`;
}

export async function runGroupCli(input: {
  command: string | undefined;
  arguments: string[];
  stdin: (Readable & { isTTY?: boolean }) | undefined;
  callerThreadId: string | undefined;
  request(route: string, body: Record<string, unknown>): Promise<unknown>;
}): Promise<string> {
  const post = input.command === "post";
  if (!post && input.command !== "read")
    throw invalid("Use group read or group post; see group --help");
  const { positionals, options, repeated } = parseDelegationArguments(
    input.arguments,
    post ? ["--to"] : [],
  );
  const roomId = groupRoomIdSchema.safeParse(positionals[0]);
  if (positionals.length !== 1 || !roomId.success) throw invalid("Provide one Group Room UUID");
  const format = options.get("--format") ?? "json";
  if (!["json", "compact", "text"].includes(format))
    throw invalid("--format must be json, compact or text");
  const allowed = new Set(
    post ? ["--to", "--message", "--message-file"] : ["--from", "--to", "--limit"],
  );
  for (const option of options.keys())
    if (option !== "--format" && !allowed.has(option)) throw invalid(`Unknown option '${option}'`);

  let output: unknown;
  let text: string;
  if (post) {
    const content = await resolveCliTextInput(options, "--message", input.stdin);
    if (!content?.trim()) throw invalid("group post requires --message or --message-file");
    const handles = (repeated.get("--to") ?? []).map((raw) => {
      const handle = groupMemberHandleSchema.safeParse(raw.slice(1).toLowerCase());
      if (!raw.startsWith("@") || !handle.success) throw invalid("--to requires @handle");
      return handle.data;
    });
    const result = groupsPostMessageResultSchema.parse(
      await input.request(GROUP_CLI_POST, {
        roomId: roomId.data,
        content,
        handles,
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
      }),
    );
    output = result;
    text = formatMessage(result.message);
  } else {
    const { from, to } = parseDelegationTurnRange(options);
    const limit = options.get("--limit");
    const params = groupsReadMessagesParamsSchema.safeParse({
      roomId: roomId.data,
      fromSeq: from,
      toSeq: to,
      limit:
        limit !== undefined && /^[0-9]+$/u.test(limit)
          ? Number(limit)
          : (limit ?? (from === undefined && to === undefined ? 50 : undefined)),
    });
    if (!params.success) throw invalid("--limit must be a positive integer");
    const result = groupsReadMessagesResultSchema.parse(
      await input.request(GROUP_CLI_READ, params.data),
    );
    output = result;
    text = result.messages.map(formatMessage).join("\n");
  }
  return `${format === "text" ? text : JSON.stringify(output, null, format === "json" ? 2 : 0)}\n`;
}

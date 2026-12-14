import type { ServerResponse } from "node:http";
import {
  COMPOSER_SUGGESTION_METHOD,
  COMPOSER_SUGGESTION_TIMEOUT_MS,
  composerSuggestionInputSchema,
  composerSuggestionSchema,
  type ComposerSuggestionInput,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { remoteSessionIdentity, type RemoteSessions } from "./remote-sessions.ts";

export async function serveComposerSuggestion(
  host: ChHostClient | undefined,
  remote: RemoteSessions,
  body: string,
  response: ServerResponse,
): Promise<void> {
  const reply = (code: number, value: unknown) => {
    response
      .writeHead(code, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      })
      .end(JSON.stringify(value));
  };
  let sessionId: string;
  let input: ComposerSuggestionInput;
  let isRemote: boolean;
  try {
    const raw: unknown = JSON.parse(body);
    if (
      !raw ||
      typeof raw !== "object" ||
      !("sessionId" in raw) ||
      typeof raw.sessionId !== "string" ||
      "threadId" in raw
    )
      throw new Error("Invalid session");
    const { sessionId: id, ...args } = raw;
    sessionId = id;
    const identity = remoteSessionIdentity(id);
    isRemote = identity !== undefined;
    input = composerSuggestionInputSchema.parse({ ...args, threadId: identity?.threadId ?? id });
  } catch {
    return reply(400, { status: "unavailable" });
  }
  try {
    const result = isRemote
      ? await remote.composerSuggestion(sessionId, input)
      : host?.realtime
        ? await host.realtime.request(
            COMPOSER_SUGGESTION_METHOD,
            input,
            COMPOSER_SUGGESTION_TIMEOUT_MS,
          )
        : { status: "unsupported" };
    reply(200, composerSuggestionSchema.parse(result));
  } catch {
    reply(200, { status: "unavailable" });
  }
}

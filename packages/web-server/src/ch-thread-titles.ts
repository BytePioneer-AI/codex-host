import {
  THREAD_NAME_AUTO_SOURCE_PARAM,
  threadTitleResultSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-view.ts";

function firstPromptTitle(prompt: string): string {
  const characters = Array.from(prompt.replace(/\s+/gu, " ").trim());
  return characters.length > 60 ? `${characters.slice(0, 60).join("")}…` : characters.join("");
}

function isInvalidParamsError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as {
    code?: unknown;
    jsonRpcCode?: unknown;
    details?: { hostCode?: unknown };
    message?: unknown;
  };
  const code = record.details?.hostCode ?? record.jsonRpcCode ?? record.code;
  if (code === -32602) return true;
  return (
    typeof record.message === "string" &&
    /\b(?:invalid params|invalid title generation input)\b/iu.test(record.message)
  );
}

/** An optional title request never changes the result of the accepted first message. */
export async function tryGenerateThreadTitle(
  host: ChHostClient,
  row: ChThread,
  prompt: string,
  external: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  const expectedName = row.name ?? "";
  const input = prompt.trim().slice(0, 2000);
  if (!input || !isCurrent() || (external && expectedName)) return false;
  const baseParams = { prompt: input, cwd: row.cwd || null };
  let generated: string | null;
  try {
    generated = threadTitleResultSchema.parse(
      await host.request("codexhost/thread/title/generate", {
        ...baseParams,
        threadId: row.id,
      }),
    );
  } catch (error) {
    if (!isInvalidParamsError(error)) {
      generated = null;
    } else {
      // Legacy remote hosts validate title input strictly and reject `threadId` with -32602.
      try {
        generated = threadTitleResultSchema.parse(
          await host.request("codexhost/thread/title/generate", baseParams),
        );
      } catch {
        generated = null;
      }
    }
  }
  const title = generated ?? (external ? firstPromptTitle(input) : null);
  if (!title || !isCurrent()) return false;
  try {
    const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
      threadId: row.id,
      includeTurns: false,
    });
    if (!isCurrent() || (thread.name ?? "") !== expectedName) return false;
    await host.request("thread/name/set", {
      threadId: row.id,
      name: title,
      ...(external
        ? { [THREAD_NAME_AUTO_SOURCE_PARAM]: generated === null ? "fallback" : "generated" }
        : {}),
    });
    return true;
  } catch {
    // An unknown write outcome must not trigger a second name write.
    return false;
  }
}

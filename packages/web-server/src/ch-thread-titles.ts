import {
  THREAD_NAME_AUTO_SOURCE_PARAM,
  threadTitleResultSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-view.ts";

export type ThreadTitlePolicy = "all" | "preferNative" | "codexOnly";

// Web opts out of the extra Codex request only for integrations that publish
// session.title.changed. Importing a title from history alone is insufficient.
const NATIVE_TITLE_HARNESSES = new Set([
  "antigravity",
  "codebuddy",
  "deepseek-harness",
  "hermes",
  "opencode",
]);

function firstPromptTitle(prompt: string): string {
  const characters = Array.from(prompt.replace(/\s+/gu, " ").trim());
  return characters.length > 60 ? `${characters.slice(0, 60).join("")}…` : characters.join("");
}

/** An optional title request never changes the result of the accepted first message. */
export async function tryGenerateThreadTitle(
  host: ChHostClient,
  row: ChThread,
  prompt: string,
  harnessId: string,
  isCurrent: () => boolean,
  policy: ThreadTitlePolicy = "all",
): Promise<boolean> {
  const external = harnessId !== "codex";
  const expectedName = row.name ?? "";
  const input = prompt.trim().slice(0, 2000);
  if (!input || !isCurrent() || (external && expectedName)) return false;
  const generate =
    !external ||
    policy === "all" ||
    (policy === "preferNative" && !NATIVE_TITLE_HARNESSES.has(harnessId));
  let generated: string | null = null;
  if (generate) {
    try {
      generated = threadTitleResultSchema.parse(
        await host.request("codexhost/thread/title/generate", {
          prompt: input,
          cwd: row.cwd || null,
        }),
      );
    } catch {
      // Keep the same prompt fallback as an unavailable title model.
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

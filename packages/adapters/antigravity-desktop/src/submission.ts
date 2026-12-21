import { createHash, randomUUID } from "node:crypto";
import { link, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Receipt, Start } from "./bridge.js";
import { isId } from "./paths.js";

export const submissionTimeout = 40_000;

export async function publish(file: string, body: string, exclusive = false) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    if (exclusive) await link(tmp, file);
    else await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

// The Host knows the turn key before sending. The Sidecar reserves it before
// calling the App, then commits the native ID before updating the session index.
export function submission(root: string, input: Start, turnId: string) {
  const key = createHash("sha256")
    .update(JSON.stringify([input.cwd, turnId]))
    .digest("hex");
  const file = join(root, "starts", key + ".json");
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([input.cwd, input.text, input.model, input.planner]))
    .digest("hex");
  return {
    key,
    reserve: (requestId: string) =>
      publish(
        file,
        JSON.stringify({ requestId, fingerprint, deadline: Date.now() + submissionTimeout }),
        true,
      ),
    unconfirmed: (requestId: string) =>
      publish(file, JSON.stringify({ requestId, fingerprint, deadline: 0 })),
    commit: (receipt: Receipt) =>
      publish(
        file,
        JSON.stringify({
          ...receipt,
          fingerprint,
          cwd: input.cwd,
          turns: [{ requestId: receipt.requestId, text: input.text }],
        }),
      ),
    async recover(signal: AbortSignal, waitForWriter = false): Promise<Receipt | undefined> {
      const end = Date.now() + submissionTimeout;
      for (;;) {
        signal.throwIfAborted();
        const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (raw === undefined) {
          if (!waitForWriter) return;
          waitForWriter = false;
        } else {
          const { requestId, conversationId, fingerprint: saved, deadline } = JSON.parse(raw);
          if (saved !== fingerprint || !isId(requestId)) {
            throw Object.assign(new Error("Desktop turn identity mismatch."), {
              code: "invalidRequest",
            });
          }
          if (isId(conversationId)) return { requestId, conversationId };
          if (!Number.isFinite(deadline) || Date.now() >= Math.min(deadline, end))
            throw new Error("Desktop submission unconfirmed. Check the App before resending.");
        }
        await delay(100, undefined, { signal });
      }
    },
  };
}

// Only needed when the secondary index couldn't be written. A subsequent
// successful follow-up writes the complete session back to the ordinary index.
export async function firstSession(root: string, conversationId: string) {
  const dir = join(root, "starts");
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const raw = await readFile(join(dir, name), "utf8");
    if (JSON.parse(raw).conversationId === conversationId) return raw;
  }
}

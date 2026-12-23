import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DesktopTurn, Receipt } from "./bridge.js";
import { fullReply } from "./full-reply.js";
import { isId } from "./paths.js";

export async function result(
  root: string,
  receipt: Receipt,
  text: string,
  expand = true,
): Promise<DesktopTurn | undefined> {
  const { requestId, conversationId } = receipt;
  if (!isId(requestId) || !isId(conversationId))
    throw Object.assign(new Error("Invalid Desktop receipt."), { code: "protocolError" });
  let raw;
  try {
    raw = await readFile(join(root, "completed", requestId + ".json"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const finish = JSON.parse(raw);
  if (
    finish.requestId !== requestId ||
    finish.conversationId !== conversationId ||
    !["succeeded", "failed", "cancelled"].includes(finish.status) ||
    typeof finish.reply !== "string" ||
    (finish.status === "succeeded" && !finish.reply.trim())
  ) {
    throw Object.assign(new Error("Invalid Desktop receipt."), { code: "protocolError" });
  }
  const restored =
    expand && finish.status === "succeeded"
      ? await fullReply(root, receipt, finish.reply).catch(() => undefined)
      : undefined;
  return {
    requestId,
    text,
    reply: restored ?? finish.reply,
    status: finish.status,
    ...(finish.status === "cancelled" &&
    Number.isSafeInteger(finish.restartInputStep) &&
    finish.restartInputStep >= 0
      ? { restartInputStep: finish.restartInputStep as number }
      : {}),
    ...(finish.status === "failed"
      ? { error: "Antigravity stopped without a final reply. Check the App." }
      : {}),
  };
}

import type { FileHandle } from "node:fs/promises";
import type { HandoffRolloutCursor } from "@codexhost/mapping-store";

/** The caller opens a local rollout whose header matches the target Thread. */
export async function handbackRolloutCursor(
  rollout: FileHandle | undefined,
): Promise<HandoffRolloutCursor | undefined> {
  if (!rollout) return undefined;
  try {
    const stat = await rollout.stat({ bigint: true });
    const offset = Number(stat.size);
    return Number.isSafeInteger(offset)
      ? { device: String(stat.dev), inode: String(stat.ino), offset }
      : undefined;
  } finally {
    await rollout.close();
  }
}

/** Prove the frozen packet is present after dispatch; absence is not proof of rejection. */
export async function rolloutContainsHandback(
  rollout: FileHandle | undefined,
  cursor: HandoffRolloutCursor,
  preview: string,
): Promise<boolean> {
  if (!rollout) return false;
  try {
    const stat = await rollout.stat({ bigint: true });
    if (
      String(stat.dev) !== cursor.device ||
      String(stat.ino) !== cursor.inode ||
      stat.size <= cursor.offset
    )
      return false;
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) return false;
    for await (const line of rollout.readLines({
      start: cursor.offset,
      end: size - 1,
      autoClose: false,
    })) {
      if (!line.includes('"response_item"')) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const item = row?.payload;
      if (
        row?.type === "response_item" &&
        item?.type === "message" &&
        item.role === "user" &&
        Array.isArray(item.content) &&
        item.content.length === 1 &&
        item.content[0]?.type === "input_text" &&
        item.content[0].text === preview
      )
        return true;
    }
    return false;
  } finally {
    await rollout.close();
  }
}

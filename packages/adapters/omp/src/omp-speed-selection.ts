import { createHash, randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";

import type { OmpSessionState } from "./omp-rpc-session.js";

function selectionFile(sessionFile: string, scope: string): string {
  const key = createHash("sha256").update(scope).digest("hex");
  return `${sessionFile}.codexhost-speed-${key}`;
}

/** Native refs are immutable. A fresh Host mapping never adopts another mapping's preferences. */
export async function readOmpSpeedSelection(
  sessionFile: string,
  sessionId: string,
  scope: string,
): Promise<string | null> {
  let handle;
  try {
    handle = await open(selectionFile(sessionFile, scope), "r");
    const { size } = await handle.stat();
    if (!size || size > 4096) return null;
    const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(size));
    const record = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    return record?.sessionId === sessionId && typeof record.fastModelId === "string"
      ? record.fastModelId
      : null;
  } catch {
    // An absent, unreadable or malformed preference is not a broken native Session.
    return null;
  } finally {
    await handle?.close();
  }
}

export async function writeOmpSpeedSelection(
  state: OmpSessionState,
  scope: string,
  fastModelId: string | null,
): Promise<void> {
  if (!state.sessionFile) return;
  const file = selectionFile(state.sessionFile, scope);
  if (fastModelId === null) {
    await rm(file, { force: true });
    return;
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ sessionId: state.sessionId, fastModelId }), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

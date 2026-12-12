import { open, realpath } from "node:fs/promises";
import path from "node:path";

const MAX_METADATA_BYTES = 1024 * 1024;

/** Resolve only native-reported paths, inside this Codex home, with a matching session header. */
export async function openNativeRollout(codexHome: string, threadId: string, candidate: string) {
  const rollout = await realpath(candidate);
  let allowed = false;
  for (const directory of ["sessions", "archived_sessions"]) {
    const root = await realpath(path.join(codexHome, directory)).catch(() => null);
    if (root === null) continue;
    const relative = path.relative(root, rollout);
    if (
      relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      allowed = true;
      break;
    }
  }
  if (!allowed) return null;
  const file = await open(rollout, "r");
  let matched = false;
  try {
    if (!(await file.stat()).isFile()) return null;
    const bytes = Buffer.alloc(MAX_METADATA_BYTES);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const newline = bytes.subarray(0, bytesRead).indexOf(0x0a);
    if (newline < 0) return null;
    const row = JSON.parse(bytes.subarray(0, newline).toString("utf8"));
    if (row?.type !== "session_meta" || row.payload?.id !== threadId) return null;
    matched = true;
    return { file, metadata: row.payload as Record<string, unknown>, bodyOffset: newline + 1 };
  } finally {
    if (!matched) await file.close();
  }
}

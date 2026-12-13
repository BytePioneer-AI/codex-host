import type { SessionInfo } from "@agentclientprotocol/sdk";
import type {
  HarnessSessionImportCandidate,
  HarnessSessionImportSource,
} from "@codexhost/harness-adapter";
import {
  sessionImportCandidate,
  sessionImportTitle,
} from "@codexhost/harness-adapter/session-import";
import { nativeSessionRefSchema } from "@codexhost/shared-contracts";
import type { DoubaoConnection } from "./connection.js";

const MAX_PAGES = 50;

function candidate(session: SessionInfo): HarnessSessionImportCandidate | null {
  return sessionImportCandidate({
    nativeSessionId: session.sessionId,
    cwd: session.cwd,
    title: sessionImportTitle(session.title),
    // Sessions synced without a timestamp stay importable and sort last.
    updatedAt: session.updatedAt ?? 0,
    running: null,
  });
}

/**
 * Resumable Sessions from ACP `session/list`. Without a cwd Doubao lists this device's
 * Sessions and returns their ACP IDs, the only IDs `session/load` accepts.
 */
export async function listDoubaoCandidates(
  connection: DoubaoConnection,
): Promise<HarnessSessionImportCandidate[]> {
  const candidates = new Map<string, HarnessSessionImportCandidate>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await connection.listSessions(cursor);
    for (const session of response.sessions) {
      const entry = candidate(session);
      if (entry && !candidates.has(entry.nativeSessionId))
        candidates.set(entry.nativeSessionId, entry);
    }
    const next = response.nextCursor ?? undefined;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return [...candidates.values()];
}

export async function resolveDoubaoCandidate(
  connection: DoubaoConnection,
  nativeSessionId: string,
): Promise<HarnessSessionImportSource | null> {
  const found = (await listDoubaoCandidates(connection)).find(
    (entry) => entry.nativeSessionId === nativeSessionId,
  );
  return found
    ? {
        candidate: found,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "doubao",
          nativeSessionId,
          formatVersion: 1,
        }),
      }
    : null;
}

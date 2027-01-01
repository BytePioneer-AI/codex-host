import { stat } from "node:fs/promises";
import path from "node:path";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { GroupMemberThreads } from "./group-room-members.js";
import { assertGroupCliMemoryReadAccess } from "./group-room-cli-lifecycle.js";
import { memberThreadKey } from "./group-wakes.js";

type Checks = Pick<GroupMemberThreads, "getThread"> & {
  knownHarnesses?(): readonly string[];
  isBlocked?: ((key: string) => boolean) | undefined;
  isPeerKnownOffline?:
    ((id: NonNullable<GroupRoom["members"][number]["hostId"]>) => boolean) | undefined;
  activeTurn(key: string): string | null | undefined;
};

export async function checkSeats(room: GroupRoom, checks: Checks, caller?: string) {
  assertGroupCliMemoryReadAccess(room, caller);
  const known = checks.knownHarnesses?.();
  const members = await Promise.all(
    room.members
      .filter((m) => m.status !== "removed")
      .map(async (m) => {
        const key = memberThreadKey(m);
        const base = {
          handle: m.handle,
          harnessId: m.harnessId,
          leader: m.memberId === room.leaderMemberId,
          membership: m.status,
          failures: m.replyFailure?.count ?? 0,
          inference: "unverified",
          permissions: "unverified",
          model: "unverified",
        };
        if (m.hostId)
          return {
            ...base,
            state: checks.isPeerKnownOffline?.(m.hostId) ? "offline" : "remote_unverified",
          };
        if (m.status !== "active") return { ...base, state: "muted" };
        const thread =
          m.harnessId === "codex"
            ? undefined
            : await checks.getThread(m.threadId, { metadataOnly: true }).catch(() => undefined);
        const cwd = thread?.cwd ?? m.cwd;
        const workspace =
          cwd && path.isAbsolute(cwd)
            ? await stat(cwd).then(
                (s) => (s.isDirectory() ? "directory" : "not_directory"),
                () => "unavailable",
              )
            : "unknown";
        const harness =
          known === undefined ? "unknown" : known.includes(m.harnessId) ? "registered" : "missing";
        const binding =
          thread === undefined
            ? "unknown"
            : !thread
              ? "missing"
              : thread.harnessId !== m.harnessId
                ? "mismatch"
                : "metadata";
        let state = "configured";
        if (checks.isBlocked?.(key)) state = "blocked";
        else if (checks.activeTurn(key)) state = "busy";
        else if (
          harness === "missing" ||
          binding === "missing" ||
          binding === "mismatch" ||
          workspace === "not_directory" ||
          workspace === "unavailable"
        )
          state = "unavailable";
        else if (
          m.replyFailure ||
          binding === "unknown" ||
          harness === "unknown" ||
          workspace === "unknown"
        )
          state = "review";
        return {
          ...base,
          harness,
          binding,
          workspace,
          state,
        };
      }),
  );
  return { roomId: room.roomId, members };
}

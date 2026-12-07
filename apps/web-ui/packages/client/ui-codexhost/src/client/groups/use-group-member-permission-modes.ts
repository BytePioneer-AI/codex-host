import { useEffect, useMemo, useState } from "react";
import type { HarnessPermissionMode } from "@codexhost/shared-contracts";
import { groupsApi } from "./api.ts";

type ModesByHarness = ReadonlyMap<string, readonly HarnessPermissionMode[]>;

export function useGroupMemberPermissionModes(
  cwd: string,
  harnessIds: readonly string[],
): ModesByHarness {
  const rosterKey = JSON.stringify([...new Set(harnessIds)].sort());
  const requests = useMemo(
    () => new Map<string, Promise<readonly HarnessPermissionMode[]>>(),
    [cwd],
  );
  const [snapshot, setSnapshot] = useState<{
    requests: typeof requests;
    modes: ModesByHarness;
  }>();

  useEffect(() => {
    const ids = JSON.parse(rosterKey) as string[];
    let active = true;
    for (const id of ids) {
      let request = requests.get(id);
      if (!request) {
        request = groupsApi
          .inspectPermissions(id, cwd)
          .then((catalog) => catalog?.modes ?? [])
          .catch(() => {
            requests.delete(id);
            return [];
          });
        requests.set(id, request);
      }
      void request.then((modes) => {
        if (!active) return;
        setSnapshot((previous) => ({
          requests,
          modes: new Map(previous?.requests === requests ? previous.modes : []).set(id, modes),
        }));
      });
    }
    return () => {
      active = false;
    };
  }, [cwd, requests, rosterKey]);

  return snapshot?.requests === requests ? snapshot.modes : new Map();
}

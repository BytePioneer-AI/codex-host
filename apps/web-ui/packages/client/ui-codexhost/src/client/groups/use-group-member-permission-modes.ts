import { useEffect, useMemo, useState } from "react";
import type { HarnessPermissionMode } from "@codexhost/shared-contracts";
import { groupsApi } from "./api.ts";

type PermissionModes = readonly HarnessPermissionMode[] | null;
type ModesByHarness = ReadonlyMap<string, PermissionModes>;

export function useGroupMemberPermissionModes(
  cwd: string,
  harnessIds: readonly string[],
  hostId?: string,
) {
  const rosterKey = JSON.stringify([...new Set(harnessIds)].sort());
  const workspace = useMemo(
    () => ({
      cwd,
      hostId,
      requests: new Map<string, Promise<PermissionModes>>(),
      failed: new Set<string>(),
    }),
    [cwd, hostId],
  );
  const [snapshot, setSnapshot] = useState<{
    workspace: typeof workspace;
    modes: ModesByHarness;
  }>();
  const [retryVersion, setRetryVersion] = useState(0);

  useEffect(() => {
    const ids = JSON.parse(rosterKey) as string[];
    let active = true;
    for (const id of ids) {
      let request = workspace.requests.get(id);
      if (!request) {
        request = groupsApi
          .inspectPermissions(id, workspace.cwd, workspace.failed.has(id), workspace.hostId)
          .catch(() => undefined)
          .then((modes) => {
            if (modes !== undefined) {
              workspace.failed.delete(id);
              return modes;
            }
            workspace.requests.delete(id);
            workspace.failed.add(id);
            return null;
          });
        workspace.requests.set(id, request);
      }
      void request.then((modes) => {
        if (!active) return;
        setSnapshot((previous) => ({
          workspace,
          modes: new Map(previous?.workspace === workspace ? previous.modes : []).set(id, modes),
        }));
      });
    }
    return () => {
      active = false;
    };
  }, [workspace, rosterKey, retryVersion]);

  return {
    permissionModes:
      snapshot?.workspace === workspace ? snapshot.modes : new Map<string, PermissionModes>(),
    retryPermissions(harnessId: string) {
      setSnapshot((previous) => {
        if (previous?.workspace !== workspace) return previous;
        const modes = new Map(previous.modes);
        modes.delete(harnessId);
        return { workspace, modes };
      });
      setRetryVersion((version) => version + 1);
    },
  };
}

import { useEffect, useMemo, useRef, useState } from "react";
import type { HarnessPermissionMode } from "@codexhost/shared-contracts";
import { groupsApi } from "./api.ts";

type PermissionModes = readonly HarnessPermissionMode[] | null;
type ModesByHarness = ReadonlyMap<string, PermissionModes>;

export interface GroupMemberPermissionTarget {
  readonly harnessId: string;
  readonly cwd: string;
  readonly hostId?: string | undefined;
}

/** Composite cache key isolating Harness permission modes by `(hostId, cwd, harnessId)`. */
export function groupMemberPermissionKey(
  harnessId: string,
  cwd: string,
  hostId?: string | undefined,
): string {
  return `${hostId ?? "local"}\0${cwd}\0${harnessId}`;
}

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

/**
 * Multi-host permission mode inspector keyed by `(hostId, cwd, harnessId)` so mixed-host
 * drafts in `GroupEditorModal` keep independent per-host permission options without clobbering.
 */
export function useMixedGroupMemberPermissionModes(
  targets: readonly GroupMemberPermissionTarget[],
  resetToken: string,
) {
  const cacheRef = useRef<{
    token: string;
    requests: Map<string, Promise<PermissionModes>>;
    failed: Set<string>;
  }>({
    token: resetToken,
    requests: new Map(),
    failed: new Set(),
  });
  if (cacheRef.current.token !== resetToken) {
    cacheRef.current = {
      token: resetToken,
      requests: new Map(),
      failed: new Set(),
    };
  }
  const cache = cacheRef.current;

  const uniqueTargets = useMemo(() => {
    const map = new Map<string, GroupMemberPermissionTarget>();
    for (const target of targets) {
      if (!target.harnessId) continue;
      const key = groupMemberPermissionKey(target.harnessId, target.cwd, target.hostId);
      if (!map.has(key)) map.set(key, target);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [targets]);

  const targetsSignature = useMemo(
    () => JSON.stringify(uniqueTargets.map(([key]) => key)),
    [uniqueTargets],
  );

  const [snapshot, setSnapshot] = useState<{
    readonly token: string;
    readonly modes: ModesByHarness;
  }>(() => ({ token: resetToken, modes: new Map() }));
  const [retryVersion, setRetryVersion] = useState(0);

  useEffect(() => {
    let active = true;
    for (const [key, target] of uniqueTargets) {
      let request = cache.requests.get(key);
      if (!request) {
        request = groupsApi
          .inspectPermissions(target.harnessId, target.cwd, cache.failed.has(key), target.hostId)
          .catch(() => undefined)
          .then((modes) => {
            if (modes !== undefined) {
              cache.failed.delete(key);
              return modes;
            }
            cache.requests.delete(key);
            cache.failed.add(key);
            return null;
          });
        cache.requests.set(key, request);
      }
      void request.then((modes) => {
        if (!active) return;
        setSnapshot((previous) => {
          const base =
            previous.token === resetToken ? previous.modes : new Map<string, PermissionModes>();
          if (base.get(key) === modes) return previous;
          return {
            token: resetToken,
            modes: new Map(base).set(key, modes),
          };
        });
      });
    }
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by stable targetsSignature
  }, [cache, resetToken, targetsSignature, retryVersion]);

  return {
    permissionModes:
      snapshot.token === resetToken ? snapshot.modes : new Map<string, PermissionModes>(),
    retryPermissions(key: string) {
      cache.requests.delete(key);
      setSnapshot((previous) => {
        if (previous.token !== resetToken) return previous;
        const modes = new Map(previous.modes);
        modes.delete(key);
        return { token: resetToken, modes };
      });
      setRetryVersion((version) => version + 1);
    },
  };
}

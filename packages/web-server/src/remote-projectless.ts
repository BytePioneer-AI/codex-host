import * as c from "@codexhost/shared-contracts";
import { remoteWorkspaceId, type RemoteWorkspaceHost } from "./remote-workspaces.ts";
import { RpcError } from "./transport.ts";
import { nativeProjectWorkspaceId } from "./workspaces.ts";

export const PROJECTLESS_UNSUPPORTED_MESSAGE =
  "Update CodexHost on the remote peer to start without a project.";

type PeerRpc = (method: string, params: object) => Promise<Record<string, unknown>>;
type StartSelectedOp = Extract<c.RemoteSessionOperation, { kind: "startSelected" }>;
type RemoteProjectHost = RemoteWorkspaceHost;
type RemoteProjectEntry = NonNullable<RemoteWorkspaceHost["projects"]>[number];

export interface ResolvedRemoteProjectTarget<THost extends RemoteProjectHost = RemoteProjectHost> {
  host: THost;
  project: RemoteProjectEntry | undefined;
  target: { hostId: string; epoch: string; cwd: string };
}

/** Validate, gate, start, and verify ownership of a selected remote Thread. */
export async function startSelectedRemoteThread(
  rpc: PeerRpc,
  op: StartSelectedOp,
  supportsProjectless: boolean,
): Promise<{ thread: { id: string }; nativeAutoTitle?: true }> {
  if ((op.cwd === undefined) === (op.projectlessWorkspace === undefined)) {
    throw new RpcError("remote/invalid-request", "Choose a remote project or no project.");
  }
  if (op.projectlessWorkspace && !supportsProjectless) {
    throw new RpcError("remote/unsupported", PROJECTLESS_UNSUPPORTED_MESSAGE);
  }
  const result = (await rpc("thread/start", {
    ...(op.cwd !== undefined ? { cwd: op.cwd } : { projectlessWorkspace: op.projectlessWorkspace }),
    historyMode: "paginated",
    model: op.model,
    ...(op.roleSlug ? { roleSlug: op.roleSlug } : {}),
    ...(op.thinkingOptionId === null ? { thinkingOptionId: null } : {}),
    ...(op.permissionModeId ? { permissions: op.permissionModeId } : {}),
    ...(op.serviceTier ? { serviceTier: op.serviceTier } : {}),
    ...(op.reasoningEffort ? { config: { model_reasoning_effort: op.reasoningEffort } } : {}),
  }).catch((error: unknown) => {
    // The Host rejects a failed directory allocation before it creates the Thread.
    if (
      op.projectlessWorkspace &&
      error instanceof RpcError &&
      error.code === "remote/request-failed" &&
      "hostCode" in error.details &&
      error.details.hostCode === c.PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE &&
      error.message.startsWith(c.PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX)
    ) {
      throw new RpcError(error.code, error.message, {
        ...error.details,
        threadNotCreated: true,
      });
    }
    throw error;
  })) as { thread: { id: string } };
  const owner = await rpc("codexhost/thread/inspect", { threadId: result.thread.id });
  if ((owner.owner === "codex" ? "codex" : owner.harnessId) !== op.harnessId) {
    await rpc("thread/archive", { threadId: result.thread.id }).catch(() => undefined);
    throw Error("Selected Harness not confirmed");
  }
  return owner.owner === "external" && owner.nativeAutoTitle === true
    ? { ...result, nativeAutoTitle: true }
    : result;
}

/** Resolve a registered remote project or a Peer's projectless ungrouped workspace. */
export function resolveRemoteProjectTarget<THost extends RemoteProjectHost>(
  hosts: Iterable<THost>,
  workspaceId: string,
  supportsProjectless: (hostId: string) => boolean,
): ResolvedRemoteProjectTarget<THost> {
  for (const host of hosts) {
    // The host's ungrouped workspace targets no project when the Peer can start one.
    const projectless = workspaceId === remoteWorkspaceId(host.hostId, null);
    const project = projectless
      ? undefined
      : host.projects?.find((p) => remoteWorkspaceId(host.hostId, p.id) === workspaceId);
    if (!projectless && !project?.path) continue;
    if (!host.online) {
      throw new RpcError(
        "remote/offline",
        host.hostId.startsWith("remote-peer:")
          ? "Reconnect this remote peer."
          : "Reconnect this project in Codex Desktop.",
      );
    }
    if (!host.epoch) {
      throw new RpcError(
        "remote/unsupported",
        "Update CodexHost Desktop to create remote Threads.",
      );
    }
    if (!project) {
      if (!supportsProjectless(host.hostId)) {
        throw new RpcError("remote/unsupported", PROJECTLESS_UNSUPPORTED_MESSAGE);
      }
      return { host, project, target: { hostId: host.hostId, epoch: host.epoch, cwd: "" } };
    }
    return {
      host,
      project,
      target: { hostId: host.hostId, epoch: host.epoch, cwd: project.path },
    };
  }
  throw new RpcError("workspace/not-found", "Select a registered remote project in Codex Desktop.");
}

/** The text a first send carries, for the Thread title and the projectless directory name. */
export function firstTurnText(
  peerContent: c.RemotePeerPromptParams["content"] | undefined,
  legacy: { text: string } | undefined,
): string {
  if (peerContent === undefined) return legacy?.text ?? "";
  return peerContent
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** True when the remote Host confirmed no Thread was created for a failed start. */
export function isThreadNotCreatedError(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    "threadNotCreated" in error.details &&
    error.details.threadNotCreated === true
  );
}

/** Persisted choices already use the registered workspace ID, including null for no project. */
export function remoteProjectAssignment(
  hostId: string,
  storedProjectId: string | null | undefined,
  row: { workspaceKind?: string | null | undefined; projectId?: string | null | undefined },
): { projectId?: string | null; peerWorkspaceId?: string } {
  if (storedProjectId !== undefined) return { projectId: storedProjectId };
  const { projectId } = row;
  if (typeof projectId !== "string" || !projectId) {
    return row.workspaceKind === "projectless" ? { projectId: null } : {};
  }
  // Desktop registers raw IDs. Peer manifests can instead advertise native workspace IDs.
  return hostId.startsWith(c.REMOTE_PEER_HOST_ID_PREFIX)
    ? { projectId, peerWorkspaceId: nativeProjectWorkspaceId(projectId) }
    : { projectId };
}

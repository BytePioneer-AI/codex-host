/** Per-member execution host & working directory controls and availability diagnostics for copied/cross-host drafts. */
import type { ReactNode } from "react";
import type { WorkspaceSummary } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { Button, IconWarningOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField, type SelectFieldOption } from "../SelectField.tsx";
import {
  hostStateLabelKey,
  type DraftMember,
  type DraftMemberTargetIssue,
} from "./group-editor-draft.ts";
import type { RemotePeerOption } from "./use-remote-peers.ts";
import css from "./DraftMemberTargetControls.module.css";

export function formatDraftMemberIssue(
  issue: DraftMemberTargetIssue,
  memberName: string,
  t: TranslateNS<"codexhostGroups">,
): string {
  switch (issue.kind) {
    case "host-unpaired":
      return t("editor.draftHostUnpaired", { name: memberName, host: issue.hostLabel });
    case "host-offline":
      return t("editor.draftHostOffline", { name: memberName, host: issue.hostLabel });
    case "cwd-unavailable":
      return t("editor.draftCwdUnavailable", {
        name: memberName,
        host: issue.hostLabel,
        path: issue.cwd,
      });
    case "cwd-check-failed":
      return t("editor.draftCwdCheckFailed", {
        name: memberName,
        host: issue.hostLabel,
        path: issue.cwd,
      });
    case "roles-check-failed":
      return t("editor.draftRolesCheckFailed", {
        name: memberName,
        host: issue.hostLabel,
      });
  }
}

export interface DraftMemberIssueBannerProps {
  readonly memberName: string;
  readonly issue: DraftMemberTargetIssue;
  readonly reconnectingPeerIds: ReadonlySet<string>;
  readonly submitting: boolean;
  readonly onReconnectPeer: (peerId: string) => Promise<void>;
  readonly onRefreshPeers: () => void;
  readonly onRetryCwd: () => void;
  readonly onRetryRoles?: (hostId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function DraftMemberIssueBanner({
  memberName,
  issue,
  reconnectingPeerIds,
  submitting,
  onReconnectPeer,
  onRefreshPeers,
  onRetryCwd,
  onRetryRoles,
  t,
}: DraftMemberIssueBannerProps): ReactNode {
  const isReconnecting =
    (issue.kind === "host-offline" || issue.kind === "host-unpaired") &&
    issue.peerId !== undefined &&
    reconnectingPeerIds.has(issue.peerId);
  return (
    <div className={css.issueBanner} role="alert" data-group-draft-issue={issue.kind}>
      <span className={css.issueTextWrap}>
        <IconWarningOutlineRegular size={13} className={css.issueIcon} aria-hidden="true" />
        <span className={css.issueText}>{formatDraftMemberIssue(issue, memberName, t)}</span>
      </span>
      <Button
        variant="outline"
        size="sm"
        className={css.retryBtn}
        disabled={submitting || isReconnecting}
        onClick={() => {
          if (issue.kind === "host-offline" || issue.kind === "host-unpaired") {
            if (issue.peerId !== undefined) void onReconnectPeer(issue.peerId);
            else onRefreshPeers();
          } else if (issue.kind === "roles-check-failed") {
            onRetryRoles?.(issue.hostId);
          } else {
            onRetryCwd();
          }
        }}
      >
        {isReconnecting ? t("host.reconnecting") : t("editor.draftRetry")}
      </Button>
    </div>
  );
}

export interface DraftMemberTargetControlsProps {
  readonly item: DraftMember;
  readonly effectiveLocalCwd: string;
  readonly localWorkspaces: readonly WorkspaceSummary[];
  readonly remotePeers: readonly RemotePeerOption[];
  readonly remoteWorkspacesForHost: (hostId: string) => readonly WorkspaceSummary[];
  readonly issue: DraftMemberTargetIssue | null;
  readonly reconnectingPeerIds: ReadonlySet<string>;
  readonly submitting: boolean;
  readonly onChangeHost: (nextHostValue: string) => void;
  readonly onChangeCwd: (nextCwd: string) => void;
  readonly onReconnectPeer: (peerId: string) => Promise<void>;
  readonly onRefreshPeers: () => void;
  readonly onRetryCwd: () => void;
  readonly onRetryRoles?: (hostId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function DraftMemberTargetControls({
  item,
  effectiveLocalCwd,
  localWorkspaces,
  remotePeers,
  remoteWorkspacesForHost,
  issue,
  reconnectingPeerIds,
  submitting,
  onChangeHost,
  onChangeCwd,
  onReconnectPeer,
  onRefreshPeers,
  onRetryCwd,
  onRetryRoles,
  t,
}: DraftMemberTargetControlsProps): ReactNode {
  const memberName = item.displayName.trim() || item.defaultName;
  const hostValue = item.hostId ?? "local";
  const currentPeer =
    item.hostId !== undefined ? remotePeers.find((p) => p.hostId === item.hostId) : undefined;
  const hostLabel =
    item.hostId === undefined
      ? t("host.local")
      : (currentPeer?.displayName ?? item.hostDisplayName ?? item.hostId);

  const hostOptions: SelectFieldOption<string>[] = [
    { value: "local", label: t("host.local") },
    ...remotePeers.map((peer) => ({
      value: peer.hostId,
      label: peer.displayName,
      ...(!peer.online ? { description: t(hostStateLabelKey(peer.state)) } : {}),
    })),
  ];
  if (item.hostId !== undefined && currentPeer === undefined) {
    hostOptions.push({
      value: item.hostId,
      label: item.hostDisplayName ?? item.hostId,
      description: t("editor.memberHostUnpairedShort"),
    });
  }

  const hostWorkspaces =
    item.hostId === undefined ? localWorkspaces : remoteWorkspacesForHost(item.hostId);
  const currentCwd = (item.cwd ?? "").trim();
  const emptyCwdLabel =
    item.hostId === undefined
      ? effectiveLocalCwd
        ? t("editor.memberWorkspaceFollowRoom", {
            workspace: workspaceTitleOf(effectiveLocalCwd) || effectiveLocalCwd,
          })
        : t("editor.workspaceNone")
      : t("editor.remoteWorkspaceAuto", { host: hostLabel });

  const cwdOptions: SelectFieldOption<string>[] = [
    { value: "", label: emptyCwdLabel },
    ...hostWorkspaces.flatMap((ws) => {
      const path = ws.path ?? "";
      if (!path) return [];
      const label = ws.title || workspaceTitleOf(path) || path;
      return [{ value: path, label, ...(path !== label ? { description: path } : {}) }];
    }),
  ];
  if (currentCwd.length > 0 && !cwdOptions.some((opt) => opt.value === currentCwd)) {
    const label = workspaceTitleOf(currentCwd) || currentCwd;
    cwdOptions.splice(1, 0, {
      value: currentCwd,
      label,
      ...(currentCwd !== label ? { description: currentCwd } : {}),
    });
  }

  const hostInvalid = issue?.kind === "host-unpaired" || issue?.kind === "host-offline";
  const cwdInvalid = issue?.kind === "cwd-unavailable" || issue?.kind === "cwd-check-failed";

  return (
    <>
      <div className={css.targetRow} data-group-draft-targets={item.key}>
        <SelectField
          size="sm"
          showSelectedDescription={false}
          className={css.hostSelect}
          ariaLabel={t("editor.memberHostAria", { name: memberName })}
          value={hostValue}
          invalid={hostInvalid}
          disabled={submitting}
          options={hostOptions}
          onChange={onChangeHost}
        />
        <SelectField
          size="sm"
          showSelectedDescription={false}
          className={css.cwdSelect}
          ariaLabel={t("editor.memberWorkspaceAria", { name: memberName })}
          value={currentCwd}
          invalid={cwdInvalid}
          disabled={submitting}
          options={cwdOptions}
          onChange={onChangeCwd}
        />
      </div>
      {issue !== null && (
        <DraftMemberIssueBanner
          memberName={memberName}
          issue={issue}
          reconnectingPeerIds={reconnectingPeerIds}
          submitting={submitting}
          onReconnectPeer={onReconnectPeer}
          onRefreshPeers={onRefreshPeers}
          onRetryCwd={onRetryCwd}
          {...(onRetryRoles !== undefined ? { onRetryRoles } : {})}
          t={t}
        />
      )}
    </>
  );
}

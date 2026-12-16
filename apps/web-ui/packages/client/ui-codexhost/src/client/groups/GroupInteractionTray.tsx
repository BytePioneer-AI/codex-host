/**
 * Inline approval, plan-review, and user-question tray for Group Chat.
 * Surfaces pending native Harness interactions from BOTH local and remote Peer members
 * directly inside the Group Chat view so users can approve tools or answer questions
 * without switching machines or leaving the group timeline.
 */
import { useMemo, type ReactNode } from "react";
import clsx from "clsx";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconWarningOutlineRegular,
  type ApprovalCardLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import {
  isPendingApprovalLike,
  isPendingQuestionLike,
  PendingInteractionBody,
  pendingInteractionKind,
  type PendingInteractionBodyLabels,
} from "../shared/PendingInteractionBody.tsx";
import {
  isMixedHostRoom,
  resolveMemberHost,
  type GroupNeedsYouItem,
  type RemotePeerSummaryLike,
} from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import css from "./GroupInteractionTray.module.css";

export interface GroupInteractionTrayProps {
  readonly room: GroupRoom;
  readonly items: readonly GroupNeedsYouItem[];
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function MemberInteractionCard({
  room,
  item,
  pending,
  mixedRoom,
  workspacesSnapshot,
  peersByHostId,
  harnessLabelOf,
  bodyLabels,
  onJumpThread,
  t,
}: {
  readonly room: GroupRoom;
  readonly item: GroupNeedsYouItem;
  readonly pending: unknown;
  readonly mixedRoom: boolean;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly bodyLabels: PendingInteractionBodyLabels;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const host = resolveMemberHost(item.member, room, workspacesSnapshot, peersByHostId);
  const showHostPill = host.isRemote || mixedRoom;
  const cardIdentity =
    typeof pending === "object" &&
    pending !== null &&
    "key" in pending &&
    typeof (pending as { key?: unknown }).key === "string"
      ? (pending as { key: string }).key
      : `${item.member.memberId}:${item.kind}`;

  const renderMemberHeader = (): ReactNode => (
    <div className={css.cardHeader}>
      <div className={css.cardIdentity}>
        <IconWarningOutlineRegular size={14} className={css.warnIcon} />
        <MemberAvatar member={item.member} size={18} />
        <span className={css.memberName}>{item.member.displayName}</span>
        <span className={css.harnessPill}>
          <RoleHarnessIcon harnessId={item.member.harnessId} hostId={host.hostId} size={11} />
          <span>{harnessLabelOf(item.member.harnessId)}</span>
        </span>
        {showHostPill &&
          (host.isRemote && host.hostId !== undefined ? (
            <span
              className={clsx(css.hostPill, !host.online && css.hostPillOffline)}
              data-color={resolveRemotePeerColor(host.hostId, host.color)}
              data-group-interaction-host={host.hostId}
              title={host.displayName}
            >
              <span className={css.hostPillDot} aria-hidden="true" />
              <span className={css.hostPillName}>{host.displayName}</span>
            </span>
          ) : (
            <span className={css.localHostPill}>{t("host.local")}</span>
          ))}
        <span className={css.kindTag}>{t(`needsYou.${item.kind}`)}</span>
      </div>
      <Button
        variant="outline"
        size="sm"
        className={css.openThreadBtn}
        onClick={() => onJumpThread(item.member.threadId)}
      >
        {t("interaction.openThread")}
      </Button>
    </div>
  );

  if (isPendingQuestionLike(pending) || isPendingApprovalLike(pending)) {
    const kind = pendingInteractionKind(pending) ?? item.kind;
    return (
      <div
        className={css.card}
        data-group-interaction-card={item.member.memberId}
        data-group-interaction-kind={kind}
      >
        {renderMemberHeader()}
        <PendingInteractionBody
          pending={pending}
          cardKey={cardIdentity}
          labels={bodyLabels}
          testOwnerId={item.member.memberId}
        />
      </div>
    );
  }

  // Fallback for non-interactive Desktop stubs (still shows member + host + Open Thread button)
  return (
    <div
      className={css.card}
      data-group-interaction-card={item.member.memberId}
      data-group-interaction-kind={item.kind}
    >
      {renderMemberHeader()}
      <div className={css.fallbackBody}>{t("interaction.nonInteractiveHint")}</div>
    </div>
  );
}

export function GroupInteractionTray({
  room,
  items,
  sessionStatuses,
  workspacesSnapshot,
  peersByHostId,
  harnessLabelOf,
  onJumpThread,
  t,
}: GroupInteractionTrayProps): ReactNode {
  const mixedRoom = isMixedHostRoom(room);
  const approvalLabels = useMemo<ApprovalCardLabels>(
    () => ({
      detailAria: t("interaction.detailAria"),
      expand: t("interaction.expand"),
      collapse: t("interaction.collapse"),
      moreOptions: t("interaction.moreOptions"),
      categoryTerminal: t("interaction.categoryTerminal"),
      categoryFiles: t("interaction.categoryFiles"),
      categoryPermission: t("interaction.categoryPermission"),
    }),
    [t],
  );
  const bodyLabels = useMemo<PendingInteractionBodyLabels>(
    () => ({
      approvalLabels,
      allowOnce: t("interaction.allowOnce"),
      reject: t("interaction.reject"),
      submitAnswer: t("interaction.submitAnswer"),
      dismiss: t("interaction.dismiss"),
      skip: t("interaction.skip"),
      skipped: t("interaction.skipped"),
      otherPlaceholder: t("interaction.otherPlaceholder"),
      answerIncomplete: t("interaction.answerIncomplete"),
      answerFailed: (message) => t("interaction.answerFailed", { message }),
      approvalFallback: (tool) => t("interaction.approvalFallback", { tool }),
    }),
    [approvalLabels, t],
  );

  if (items.length === 0) return null;

  return (
    <section
      className={css.tray}
      aria-label={t("interaction.trayAria")}
      data-group-interaction-tray=""
    >
      <div className={css.trayInner}>
        {items.map((item) => {
          const pending = sessionStatuses.get(item.threadId)?.pendingInteraction;
          const key =
            typeof pending === "object" &&
            pending !== null &&
            "key" in pending &&
            typeof (pending as { key?: unknown }).key === "string"
              ? `${item.member.memberId}:${(pending as { key: string }).key}`
              : `${item.member.memberId}:${item.kind}`;
          return (
            <MemberInteractionCard
              key={key}
              room={room}
              item={item}
              pending={pending}
              mixedRoom={mixedRoom}
              workspacesSnapshot={workspacesSnapshot}
              peersByHostId={peersByHostId}
              harnessLabelOf={harnessLabelOf}
              bodyLabels={bodyLabels}
              onJumpThread={onJumpThread}
              t={t}
            />
          );
        })}
      </div>
    </section>
  );
}

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown01Icon, ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import type { GroupMember, ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { PropsRenderSlots, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, RoleAvatar, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import { remoteSessionHostIdOf } from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import type { GroupDelegationCardItem } from "./group-delegation-cards.ts";
import css from "./GroupMemberPreview.module.css";

export type PreviewSlot = PropsRenderSlots<"conversation.chat.preview">;

export interface MemberPreviewControl {
  readonly panelId: string;
  readonly memberId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly toggle: (member: GroupMember) => void;
  readonly toggleDelegated?: ((item: GroupDelegationCardItem) => void) | undefined;
}

interface Props extends PreviewSlot {
  readonly panelId: string;
  readonly member?: GroupMember | undefined;
  readonly threadId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly displayName?: string | undefined;
  readonly roleSnapshot?: ThreadRoleSnapshot | GroupMember["roleSnapshot"] | undefined;
  readonly sessions: ISessions;
  readonly offline: boolean;
  readonly onCollapse: () => void;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

/** Mounted for one seat or delegated child only. Never select the thread as the main conversation. */
export function GroupMemberPreview({
  panelId,
  member,
  threadId,
  hostId,
  displayName,
  roleSnapshot,
  sessions,
  offline,
  onCollapse,
  onJumpThread,
  SessionProvider,
  renderSlot,
  t,
}: Props): ReactNode {
  const id = SessionId(threadId ?? member?.threadId ?? "");
  const name = displayName ?? member?.displayName ?? String(id);
  const resolvedHostId =
    hostId !== undefined && hostId !== "local" ? hostId : remoteSessionHostIdOf(String(id));
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const node = panel.current;
    if (!node || !(opener instanceof HTMLButtonElement) || !opener.matches(":focus-visible"))
      return;
    node.focus({ preventScroll: true });
    return () => {
      if (node.contains(document.activeElement)) opener.focus({ preventScroll: true });
    };
  }, []);
  const [reference, setReference] = useState<SessionReference | null>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (offline) {
      setReference(undefined);
      return;
    }
    let ref: SessionReference;
    try {
      ref = sessions.retain(id, { source: "groupLivePreview" });
    } catch {
      setReference(null);
      return;
    }
    setReference(ref);
    // History faults are surfaced by the Session snapshot, including recovery after reconnect.
    void ref.ready.catch(() => undefined);
    return () => ref.release();
  }, [sessions, id, offline, attempt]);

  const label = t("member.previewTitle", { name });
  const loading = (
    <div className={css.message} role="status">
      {t("member.previewLoading")}
    </div>
  );
  const unavailable = (
    <div className={css.message} role="alert">
      <span>{t("member.previewFailed")}</span>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          if (reference) void sessions.retryHistory(id).catch(() => setAttempt((n) => n + 1));
          else setAttempt((n) => n + 1);
        }}
      >
        {t("retry")}
      </Button>
    </div>
  );
  return (
    <section
      ref={panel}
      id={panelId}
      tabIndex={-1}
      className={css.panel}
      aria-label={label}
      data-group-member-preview={member?.memberId ?? String(id)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onCollapse();
        }
      }}
    >
      <div className={css.header}>
        {member !== undefined ? (
          <MemberAvatar member={member} size={20} />
        ) : roleSnapshot !== undefined ? (
          <RoleAvatar
            avatar={roleSnapshot.avatar}
            hostId={resolvedHostId}
            accentColor={roleSnapshot.accentColor}
            size={20}
          />
        ) : null}
        <strong className={css.name}>{name}</strong>
        <span className={css.readOnly}>{t("member.previewReadOnly")}</span>
        <Tooltip portal label={t("member.openThread")}>
          <button
            type="button"
            className={css.action}
            aria-label={t("member.openThread")}
            onClick={() => onJumpThread(id)}
          >
            <UiIcon icon={ArrowUpRight01Icon} size={16} />
          </button>
        </Tooltip>
        <Tooltip portal label={t("member.previewCollapse")}>
          <button
            type="button"
            className={css.action}
            aria-label={t("member.previewCollapse")}
            onClick={onCollapse}
          >
            <UiIcon icon={ArrowDown01Icon} size={16} />
          </button>
        </Tooltip>
      </div>
      {offline ? (
        <div className={css.message} role="status">
          {t("host.state.offline")}
        </div>
      ) : reference === undefined ? (
        loading
      ) : !reference ? (
        unavailable
      ) : (
        <SessionProvider session={reference} empty={() => unavailable}>
          {renderSlot("conversation.chat.preview", {
            loading,
            unavailable,
            empty: <div className={css.message}>{t("member.previewEmpty")}</div>,
          })}
        </SessionProvider>
      )}
    </section>
  );
}

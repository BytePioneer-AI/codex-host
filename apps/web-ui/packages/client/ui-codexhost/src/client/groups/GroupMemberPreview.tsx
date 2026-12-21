import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import type { GroupMember } from "@codexhost/shared-contracts";
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { PropsRenderSlots, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import css from "./GroupMemberPreview.module.css";

export type PreviewSlot = PropsRenderSlots<"conversation.chat.preview">;

export interface MemberPreviewControl {
  readonly panelId: string;
  readonly memberId?: string | undefined;
  readonly toggle: (member: GroupMember) => void;
}

interface Props extends PreviewSlot {
  readonly panelId: string;
  readonly member: GroupMember;
  readonly sessions: ISessions;
  readonly offline: boolean;
  readonly onCollapse: () => void;
  readonly onJumpThread: (threadId: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

/** Mounted for one seat and one binding only. Never select the thread as the main conversation. */
export function GroupMemberPreview({
  panelId,
  member,
  sessions,
  offline,
  onCollapse,
  onJumpThread,
  SessionProvider,
  renderSlot,
  t,
}: Props): ReactNode {
  const id = SessionId(member.threadId);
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

  const label = t("member.previewTitle", { name: member.displayName });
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
      data-group-member-preview={member.memberId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          onCollapse();
        }
      }}
    >
      <div className={css.header}>
        <MemberAvatar member={member} size={20} />
        <strong className={css.name}>{member.displayName}</strong>
        <span className={css.readOnly}>{t("member.previewReadOnly")}</span>
        <Tooltip portal label={t("member.openThread")}>
          <button
            type="button"
            className={css.action}
            aria-label={t("member.openThread")}
            onClick={() => onJumpThread(id)}
          >
            <ArrowUpRight size={16} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </Tooltip>
        <Tooltip portal label={t("member.previewCollapse")}>
          <button
            type="button"
            className={css.action}
            aria-label={t("member.previewCollapse")}
            onClick={onCollapse}
          >
            <ChevronDown size={16} strokeWidth={1.7} aria-hidden="true" />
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

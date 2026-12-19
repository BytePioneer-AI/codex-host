/** Confirmation modals for removing a group member and resetting all group member sessions. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { GroupMember } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

interface ResetAllResultState {
  readonly skipped: ReadonlyArray<{
    readonly memberId: string;
    readonly displayName: string;
    readonly reason: string;
  }>;
  readonly failed: ReadonlyArray<{
    readonly memberId: string;
    readonly displayName: string;
    readonly message: string;
  }>;
}

export interface GroupMemberActionModalsProps {
  readonly roomId: string;
  readonly groupStore: GroupStore;
  readonly removingMember: GroupMember | null;
  readonly onCloseRemoveMember: () => void;
  readonly resetAllOpen: boolean;
  readonly onCloseResetAll: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupMemberActionModals({
  roomId,
  groupStore,
  removingMember,
  onCloseRemoveMember,
  resetAllOpen,
  onCloseResetAll,
  t,
}: GroupMemberActionModalsProps): ReactNode {
  const [removingBusy, setRemovingBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [resetAllBusy, setResetAllBusy] = useState(false);
  const [resetAllError, setResetAllError] = useState<string | null>(null);
  const [resetAllResult, setResetAllResult] = useState<ResetAllResultState | null>(null);

  const activeRoomIdRef = useRef(roomId);
  activeRoomIdRef.current = roomId;

  useEffect(() => {
    setRemoveError(null);
  }, [removingMember]);

  useEffect(() => {
    if (!resetAllOpen) {
      setResetAllError(null);
      setResetAllResult(null);
    }
  }, [resetAllOpen]);

  const confirmRemoveMember = async (): Promise<void> => {
    if (!removingMember || removingBusy) return;
    const targetRoomId = roomId;
    setRemovingBusy(true);
    setRemoveError(null);
    try {
      await groupStore.removeMember(targetRoomId, removingMember.memberId);
      if (activeRoomIdRef.current !== targetRoomId) return;
      onCloseRemoveMember();
    } catch (err: unknown) {
      if (activeRoomIdRef.current !== targetRoomId) return;
      setRemoveError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemovingBusy(false);
    }
  };

  const confirmResetAllMembers = async (): Promise<void> => {
    if (!resetAllOpen || resetAllBusy) return;
    const targetRoomId = roomId;
    setResetAllBusy(true);
    setResetAllError(null);
    setResetAllResult(null);
    try {
      const result = await groupStore.resetMembers(targetRoomId);
      if (activeRoomIdRef.current !== targetRoomId) return;
      if (result.skipped.length > 0 || result.failed.length > 0) {
        setResetAllResult({ skipped: result.skipped, failed: result.failed });
        return;
      }
      onCloseResetAll();
      groupStore.showNotice(
        t("member.resetAllSucceeded", {
          reset: String(result.reset.length),
          skipped: String(result.skipped.length),
          failed: String(result.failed.length),
        }),
      );
    } catch (err: unknown) {
      if (activeRoomIdRef.current !== targetRoomId) return;
      setResetAllError(err instanceof Error ? err.message : String(err));
    } finally {
      setResetAllBusy(false);
    }
  };

  return (
    <>
      <Modal
        open={removingMember !== null}
        onClose={() => {
          if (!removingBusy) {
            setRemoveError(null);
            onCloseRemoveMember();
          }
        }}
        title={removingMember ? t("member.removeTitle", { name: removingMember.displayName }) : ""}
        description={
          removingMember ? t("member.removeDesc", { name: removingMember.displayName }) : undefined
        }
        closeLabel={t("close")}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={removingBusy}
              onClick={() => {
                setRemoveError(null);
                onCloseRemoveMember();
              }}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={css.dangerTextBtn}
              disabled={removingBusy}
              onClick={() => void confirmRemoveMember()}
            >
              {t("member.removeConfirm")}
            </Button>
          </>
        }
      >
        {removeError !== null && (
          <div className={css.modalError} role="alert">
            {removeError}
          </div>
        )}
      </Modal>

      <Modal
        open={resetAllOpen}
        onClose={() => {
          if (!resetAllBusy) {
            setResetAllError(null);
            setResetAllResult(null);
            onCloseResetAll();
          }
        }}
        title={
          resetAllResult === null ? t("member.resetAllTitle") : t("member.resetAllPartialTitle")
        }
        description={
          resetAllResult === null ? t("member.resetAllDesc") : t("member.resetAllPartialDesc")
        }
        closeLabel={t("close")}
        footer={
          resetAllResult !== null ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setResetAllResult(null);
                onCloseResetAll();
              }}
            >
              {t("close")}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={resetAllBusy}
                onClick={() => {
                  setResetAllError(null);
                  onCloseResetAll();
                }}
              >
                {t("cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={resetAllBusy}
                onClick={() => void confirmResetAllMembers()}
              >
                {resetAllBusy ? t("member.resetting") : t("member.resetAllConfirm")}
              </Button>
            </>
          )
        }
      >
        {resetAllError !== null && (
          <div className={css.modalError} role="alert">
            {resetAllError}
          </div>
        )}
        {resetAllResult !== null && (
          <div className={css.resetResult}>
            {resetAllResult.skipped.length > 0 && (
              <section className={css.resetResultGroup}>
                <h3 className={css.resetResultHeading}>
                  {t("member.resetAllSkippedLabel")} · {resetAllResult.skipped.length}
                </h3>
                <ul className={css.resetResultList}>
                  {resetAllResult.skipped.map((entry) => (
                    <li key={entry.memberId} className={css.resetResultItem}>
                      <span className={css.resetResultName}>{entry.displayName}</span>
                      <span className={css.resetResultReason}>{entry.reason}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {resetAllResult.failed.length > 0 && (
              <section className={css.resetResultGroup}>
                <h3 className={css.resetResultHeading}>
                  {t("member.resetAllFailedLabel")} · {resetAllResult.failed.length}
                </h3>
                <ul className={css.resetResultList}>
                  {resetAllResult.failed.map((entry) => (
                    <li key={entry.memberId} className={css.resetResultItem}>
                      <span className={css.resetResultName}>{entry.displayName}</span>
                      <span className={css.resetResultFailure}>{entry.message}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}

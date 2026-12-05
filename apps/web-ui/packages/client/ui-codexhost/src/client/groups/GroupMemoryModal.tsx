/** Modal editor for viewing, refreshing, saving, and clearing a Group Room's shared memory. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { GROUP_MEMORY_MAX_BYTES, groupUtf8ByteLength } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconRefreshOutlineRegular, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import { useImeGuard } from "./ime-guard.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupChatPage.module.css";

export interface GroupMemoryModalProps {
  readonly open: boolean;
  readonly roomId: string;
  readonly roomMemoryVersion: number;
  readonly roomMemoryMaxBytes?: number | undefined;
  readonly groupStore: GroupStore;
  readonly onClose: () => void;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupMemoryModal({
  open,
  roomId,
  roomMemoryVersion,
  roomMemoryMaxBytes = GROUP_MEMORY_MAX_BYTES,
  groupStore,
  onClose,
  onNotify,
  t,
}: GroupMemoryModalProps): ReactNode {
  const [draft, setDraft] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [version, setVersion] = useState(roomMemoryVersion);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const activeRoomIdRef = useRef(roomId);
  activeRoomIdRef.current = roomId;
  const openRef = useRef(open);
  openRef.current = open;
  const translateRef = useRef(t);
  translateRef.current = t;
  const ime = useImeGuard(`${roomId}:${String(open)}`);

  const isCurrentRequest = useCallback(
    (reqId: number, targetRoomId: string): boolean =>
      requestSeqRef.current === reqId &&
      activeRoomIdRef.current === targetRoomId &&
      openRef.current,
    [],
  );

  const loadRoomMemory = useCallback(
    async (targetRoomId: string): Promise<void> => {
      const reqId = ++requestSeqRef.current;
      setLoading(true);
      setSaving(false);
      setError(null);
      try {
        const result = await groupStore.readMemory(targetRoomId);
        if (!isCurrentRequest(reqId, targetRoomId)) return;
        setDraft(result.content);
        setSavedContent(result.content);
        setVersion(result.memoryVersion);
      } catch (err: unknown) {
        if (!isCurrentRequest(reqId, targetRoomId)) return;
        setError(
          translateRef.current("memory.loadFailed", {
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        if (isCurrentRequest(reqId, targetRoomId)) {
          setLoading(false);
        }
      }
    },
    [groupStore, isCurrentRequest],
  );

  useEffect(() => {
    requestSeqRef.current += 1;
    setDraft("");
    setSavedContent("");
    setVersion(roomMemoryVersion);
    setLoading(false);
    setSaving(false);
    setError(null);
    if (open) {
      void loadRoomMemory(roomId);
    }
    return () => {
      requestSeqRef.current += 1;
    };
    // Intentionally reset and reload only on modal open/close or room change;
    // live roomMemoryVersion updates while open should trigger the out-of-date banner instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, roomId, loadRoomMemory]);

  const handleClose = (): void => {
    if (saving) return;
    requestSeqRef.current += 1;
    setLoading(false);
    setError(null);
    onClose();
  };

  const saveRoomMemory = async (nextContent: string): Promise<void> => {
    if (saving || loading) return;
    if (groupUtf8ByteLength(nextContent) > roomMemoryMaxBytes) return;
    const targetRoomId = roomId;
    const reqId = ++requestSeqRef.current;
    setSaving(true);
    setError(null);
    try {
      const result = await groupStore.updateMemory({
        roomId: targetRoomId,
        content: nextContent,
        expectedVersion: version,
      });
      if (!isCurrentRequest(reqId, targetRoomId)) return;
      setDraft(result.content);
      setSavedContent(result.content);
      setVersion(result.memoryVersion);
      onNotify(
        result.content.length === 0
          ? translateRef.current("memory.cleared", { version: String(result.memoryVersion) })
          : translateRef.current("memory.saved", { version: String(result.memoryVersion) }),
      );
    } catch (err: unknown) {
      if (!isCurrentRequest(reqId, targetRoomId)) return;
      setError(
        translateRef.current("memory.saveFailed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      if (isCurrentRequest(reqId, targetRoomId)) {
        setSaving(false);
      }
    }
  };

  const memoryBytes = groupUtf8ByteLength(draft);
  const memoryOverLimit = memoryBytes > roomMemoryMaxBytes;
  const memoryDirty = draft !== savedContent;
  const memoryOutOfDate = open && !loading && roomMemoryVersion > version;

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t("memory.title")}
      description={t("memory.description")}
      closeLabel={t("close")}
      footer={
        <div className={css.memoryModalFooter}>
          <div className={css.memoryModalFooterLeft}>
            <Button
              variant="outline"
              size="sm"
              icon={<IconRefreshOutlineRegular size={13} />}
              disabled={loading || saving}
              onClick={() => void loadRoomMemory(roomId)}
            >
              {t("memory.refresh")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={css.dangerTextBtn}
              disabled={loading || saving || (savedContent.length === 0 && draft.length === 0)}
              onClick={() => void saveRoomMemory("")}
            >
              {t("memory.clear")}
            </Button>
          </div>
          <div className={css.memoryModalFooterRight}>
            <Button variant="outline" size="sm" disabled={saving} onClick={handleClose}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={loading || saving || memoryOverLimit || !memoryDirty}
              onClick={() => void saveRoomMemory(draft)}
            >
              {saving ? t("memory.saving") : t("save")}
            </Button>
          </div>
        </div>
      }
    >
      <div className={css.memoryModalBody}>
        <div className={css.memoryMetaRow}>
          <span className={css.memoryVersionBadge}>
            {t("memory.version", { version: String(version) })}
          </span>
          <span className={clsx(css.memoryBytes, memoryOverLimit && css.memoryBytesOver)}>
            {t("memory.bytes", {
              used: String(memoryBytes),
              max: String(roomMemoryMaxBytes),
            })}
          </span>
        </div>
        {memoryOutOfDate && (
          <div className={css.memoryOutOfDateBanner} role="status">
            {t("memory.outOfDate", { version: String(roomMemoryVersion) })}
          </div>
        )}
        <textarea
          className={css.memoryTextarea}
          data-modal-autofocus
          data-group-memory-textarea
          rows={10}
          disabled={loading || saving}
          placeholder={loading ? t("memory.loading") : t("memory.placeholder")}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={ime.onBlur}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              (e.metaKey || e.ctrlKey) &&
              !ime.isComposing(e) &&
              !memoryOverLimit &&
              memoryDirty
            ) {
              e.preventDefault();
              void saveRoomMemory(draft);
            }
          }}
        />
        {memoryOverLimit && (
          <div className={css.modalError} role="alert">
            {t("memory.overLimit", { max: String(roomMemoryMaxBytes) })}
          </div>
        )}
        {error !== null && (
          <div className={css.modalError} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}

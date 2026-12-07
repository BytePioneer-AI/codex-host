/** Modal editor for viewing, refreshing, saving, and clearing a Group Room's shared memory. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_MEMORY_MAX_KB,
  GROUP_MEMORY_MIN_KB,
  groupUtf8ByteLength,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  IconWarningTriangleOutlineRegular,
  MarkdownText,
  Modal,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  getRoomMemoryMaxBytesCoordinator,
  groupMemoryMaxBytesToKb,
  parseGroupMemoryMaxKbInput,
  type MemoryMaxBytesQueueObserver,
} from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import { groupMarkdownLabels } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupMemoryModal.module.css";

type MemoryViewMode = "preview" | "edit";

const NEAR_LIMIT_RATIO = 0.85;

function formatKbValue(kb: number): string {
  return Number.isInteger(kb) ? String(kb) : kb.toFixed(1).replace(/\.0$/u, "");
}

function formatMemoryLimit(maxBytes: number): string {
  const kb = maxBytes / GROUP_MEMORY_BYTES_PER_KB;
  return `${formatKbValue(Math.round(kb * 10) / 10)} KB`;
}

function formatMemoryUsage(usedBytes: number, maxBytes: number): string {
  if (usedBytes === 0) return "0";
  if (usedBytes < GROUP_MEMORY_BYTES_PER_KB) return `${usedBytes} B`;
  const rawKb = usedBytes / GROUP_MEMORY_BYTES_PER_KB;
  if (usedBytes > maxBytes) {
    return formatKbValue(Math.ceil(rawKb * 10) / 10);
  }
  if (usedBytes === maxBytes) {
    return formatKbValue(Math.round(rawKb * 10) / 10);
  }
  return formatKbValue(Math.floor(rawKb * 10) / 10);
}

function isMacLikePlatform(): boolean {
  if (
    typeof document !== "undefined" &&
    document.documentElement?.getAttribute("data-platform") === "darwin"
  ) {
    return true;
  }
  if (typeof navigator !== "undefined" && /mac/iu.test(navigator.platform ?? "")) {
    return true;
  }
  return false;
}

export interface GroupMemoryModalProps {
  readonly open: boolean;
  readonly roomId: string;
  readonly roomMemoryVersion: number;
  readonly roomMemoryMaxBytes?: number | undefined;
  readonly canConfigureMaxBytes?: boolean | undefined;
  readonly groupStore: GroupStore;
  readonly onClose: () => void;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupMemoryModal(props: GroupMemoryModalProps): ReactNode {
  if (!props.open) return null;
  return <GroupMemoryModalContent {...props} />;
}

function GroupMemoryModalContent({
  open,
  roomId,
  roomMemoryVersion,
  roomMemoryMaxBytes = GROUP_MEMORY_MAX_BYTES,
  canConfigureMaxBytes = false,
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
  const [mode, setMode] = useState<MemoryViewMode>("preview");

  const memoryCoordinator = getRoomMemoryMaxBytesCoordinator(groupStore);
  const effectiveRoomMaxKb = groupMemoryMaxBytesToKb(roomMemoryMaxBytes);
  const [pendingMemoryMaxBytes, setPendingMemoryMaxBytes] = useState<number | null>(() =>
    memoryCoordinator.getPendingBytes(roomId),
  );
  const [editingLimit, setEditingLimit] = useState(false);
  const [limitKbDraft, setLimitKbDraft] = useState(() =>
    String(
      groupMemoryMaxBytesToKb(memoryCoordinator.getPendingBytes(roomId) ?? roomMemoryMaxBytes),
    ),
  );
  const [limitError, setLimitError] = useState<string | null>(null);
  const limitDirtyRef = useRef(false);
  const effectiveRoomMaxKbRef = useRef(effectiveRoomMaxKb);
  effectiveRoomMaxKbRef.current = effectiveRoomMaxKb;
  const limitInputRef = useRef<HTMLInputElement>(null);

  const tabsId = useId();
  const previewTabRef = useRef<HTMLButtonElement>(null);
  const editTabRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const requestSeqRef = useRef(0);
  const activeRoomIdRef = useRef(roomId);
  activeRoomIdRef.current = roomId;
  const openRef = useRef(open);
  openRef.current = open;
  const translateRef = useRef(t);
  translateRef.current = t;
  const ime = useImeGuard(`${roomId}:${String(open)}:${String(editingLimit)}`);

  useEffect(() => {
    const observer: MemoryMaxBytesQueueObserver = {
      onPendingChange: (nextBytes) => setPendingMemoryMaxBytes(nextBytes),
      onRollback: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        limitDirtyRef.current = false;
        setLimitKbDraft(String(effectiveRoomMaxKbRef.current));
        setLimitError(msg);
        if (!openRef.current) {
          groupStore.showNotice(msg);
        }
      },
    };
    const activePending = memoryCoordinator.attach(roomId, observer);
    setPendingMemoryMaxBytes(activePending);
    limitDirtyRef.current = false;
    setEditingLimit(false);
    setLimitKbDraft(
      String(
        activePending !== null
          ? groupMemoryMaxBytesToKb(activePending)
          : effectiveRoomMaxKbRef.current,
      ),
    );
    setLimitError(null);
    return () => {
      memoryCoordinator.detach(roomId, observer);
    };
  }, [groupStore, memoryCoordinator, roomId]);

  useEffect(() => {
    if (memoryCoordinator.getPendingBytes(roomId) !== null || limitDirtyRef.current) {
      return;
    }
    setLimitKbDraft(String(effectiveRoomMaxKb));
  }, [memoryCoordinator, roomId, roomMemoryMaxBytes, effectiveRoomMaxKb, pendingMemoryMaxBytes]);

  const commitMemoryMaxKb = (explicit = false): void => {
    if (!canConfigureMaxBytes) return;
    const wasDirty = limitDirtyRef.current;
    if (!wasDirty && !explicit) return;
    const parsedKb = parseGroupMemoryMaxKbInput(limitKbDraft);
    limitDirtyRef.current = false;
    if (parsedKb === null) {
      const fallbackBytes = memoryCoordinator.reassociatePending(roomId) ?? roomMemoryMaxBytes;
      setLimitKbDraft(String(groupMemoryMaxBytesToKb(fallbackBytes)));
      setLimitError(null);
      return;
    }
    setLimitKbDraft(String(parsedKb));
    setLimitError(null);
    const nextBytes = parsedKb * GROUP_MEMORY_BYTES_PER_KB;
    const targetRoomId = roomId;
    memoryCoordinator.submit(
      targetRoomId,
      nextBytes,
      roomMemoryMaxBytes,
      async (bytes) => {
        await groupStore.updateRoom({ roomId: targetRoomId, memoryMaxBytes: bytes });
      },
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        groupStore.showNotice(msg);
      },
    );
  };

  const startEditLimit = (): void => {
    if (!canConfigureMaxBytes) return;
    const currentBytes = pendingMemoryMaxBytes ?? roomMemoryMaxBytes;
    setLimitKbDraft(String(groupMemoryMaxBytesToKb(currentBytes)));
    setLimitError(null);
    setEditingLimit(true);
    requestAnimationFrame(() => {
      limitInputRef.current?.focus();
      limitInputRef.current?.select();
    });
  };

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const isMac = useMemo(() => isMacLikePlatform(), []);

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
    let focusRafId: number | null = null;
    const panel = panelRef.current;
    if (open && panel !== null && panel.contains(panel.ownerDocument.activeElement)) {
      const previewTab = previewTabRef.current;
      if (previewTab !== null && !previewTab.disabled) {
        previewTab.focus({ preventScroll: true });
      } else {
        focusRafId = requestAnimationFrame(() => {
          if (openRef.current) {
            previewTabRef.current?.focus({ preventScroll: true });
          }
        });
      }
    }
    setMode("preview");
    if (open) {
      void loadRoomMemory(roomId);
    }
    return () => {
      requestSeqRef.current += 1;
      if (focusRafId !== null) {
        cancelAnimationFrame(focusRafId);
      }
    };
    // Intentionally reset and reload only on modal open/close or room change;
    // live roomMemoryVersion updates while open should trigger the out-of-date banner instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, roomId, loadRoomMemory]);

  const handleClose = (): void => {
    if (saving) return;
    if (editingLimit) {
      commitMemoryMaxKb(false);
      setEditingLimit(false);
    }
    requestSeqRef.current += 1;
    setLoading(false);
    setError(null);
    setLimitError(null);
    onClose();
  };

  const effectiveMaxBytes = pendingMemoryMaxBytes ?? roomMemoryMaxBytes;

  const saveRoomMemory = async (nextContent: string): Promise<void> => {
    if (saving || loading) return;
    if (groupUtf8ByteLength(nextContent) > effectiveMaxBytes) return;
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

  const switchToEditAndFocus = (): void => {
    setMode("edit");
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const memoryBytes = groupUtf8ByteLength(draft);
  const memoryRatio = effectiveMaxBytes > 0 ? memoryBytes / effectiveMaxBytes : 0;
  const memoryOverLimit = memoryBytes > effectiveMaxBytes;
  const memoryNearLimit = !memoryOverLimit && memoryRatio >= NEAR_LIMIT_RATIO;
  const memoryDirty = draft !== savedContent;
  const memoryOutOfDate = open && !loading && roomMemoryVersion > version;
  const canSave = !loading && !saving && !memoryOverLimit && memoryDirty;
  const canClear = !loading && !saving && (savedContent.length > 0 || draft.length > 0);
  const capacityPercent = Math.min(100, Math.max(0, memoryRatio * 100));
  const formattedLimit = formatMemoryLimit(effectiveMaxBytes);
  const formattedUsed = formatMemoryUsage(memoryBytes, effectiveMaxBytes);

  return (
    <Modal
      open={open}
      headless
      onClose={handleClose}
      title={t("memory.title")}
      className={css.modal}
      onKeyDownCapture={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !ime.isComposing(e) && canSave) {
          e.preventDefault();
          void saveRoomMemory(draft);
        }
      }}
    >
      <div className={css.header}>
        <div className={css.headerText}>
          <div className={css.titleRow}>
            <h2 className={css.title}>{t("memory.title")}</h2>
            <span className={clsx(css.versionChip, version > 0 && css.versionChipActive)}>
              {t("memory.version", { version: String(version) })}
            </span>
            {memoryDirty && (
              <span className={css.dirtyIndicator}>
                <span className={css.dirtyDot} aria-hidden="true" />
                {t("memory.unsaved")}
              </span>
            )}
          </div>
          <p className={css.subtitle}>{t("memory.description")}</p>
        </div>
        <button
          type="button"
          className={css.closeButton}
          aria-label={t("close")}
          disabled={saving}
          onClick={handleClose}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      <div className={css.body}>
        {memoryOutOfDate && (
          <div className={css.outOfDateBanner} role="status">
            <div className={css.outOfDateContent}>
              <IconWarningTriangleOutlineRegular size={14} className={css.outOfDateIcon} />
              <span>{t("memory.outOfDate", { version: String(roomMemoryVersion) })}</span>
            </div>
            <button
              type="button"
              className={css.outOfDateAction}
              disabled={loading || saving}
              onClick={() => void loadRoomMemory(roomId)}
            >
              {t("memory.loadLatest")}
            </button>
          </div>
        )}

        <div className={clsx(css.sheet, memoryOverLimit && css.sheetOverLimit)}>
          <div className={css.sheetToolbar}>
            <div
              className={css.modeTabs}
              role="tablist"
              aria-label={t("memory.modeLabel")}
              onKeyDown={(e) => {
                if (
                  e.key === "ArrowLeft" ||
                  e.key === "ArrowRight" ||
                  e.key === "Home" ||
                  e.key === "End"
                ) {
                  e.preventDefault();
                  const nextMode: MemoryViewMode =
                    e.key === "Home"
                      ? "preview"
                      : e.key === "End"
                        ? "edit"
                        : mode === "preview"
                          ? "edit"
                          : "preview";
                  if (nextMode !== mode) {
                    setMode(nextMode);
                    (nextMode === "preview" ? previewTabRef : editTabRef).current?.focus();
                  }
                }
              }}
            >
              <button
                ref={previewTabRef}
                id={`${tabsId}-preview`}
                type="button"
                role="tab"
                data-modal-autofocus
                aria-selected={mode === "preview"}
                aria-controls={`${tabsId}-panel`}
                tabIndex={mode === "preview" ? 0 : -1}
                className={css.modeTab}
                disabled={saving}
                onClick={() => setMode("preview")}
              >
                {t("memory.tabPreview")}
              </button>
              <button
                ref={editTabRef}
                id={`${tabsId}-edit`}
                type="button"
                role="tab"
                aria-selected={mode === "edit"}
                aria-controls={`${tabsId}-panel`}
                tabIndex={mode === "edit" ? 0 : -1}
                className={css.modeTab}
                disabled={saving}
                onClick={() => setMode("edit")}
              >
                {t("memory.tabEdit")}
              </button>
            </div>

            <div className={css.toolbarMeta}>
              {canConfigureMaxBytes ? (
                <div className={css.limitControl} title={`${memoryBytes} / ${effectiveMaxBytes} B`}>
                  <span
                    className={clsx(
                      css.bytesStat,
                      memoryNearLimit && css.bytesStatNearLimit,
                      memoryOverLimit && css.bytesStatOver,
                    )}
                  >
                    {formattedUsed} /
                  </span>
                  {editingLimit ? (
                    <span className={css.limitEditor}>
                      <input
                        ref={limitInputRef}
                        type="number"
                        min={GROUP_MEMORY_MIN_KB}
                        max={GROUP_MEMORY_MAX_KB}
                        step={1}
                        aria-label={t("memory.limitAria")}
                        data-group-memory-limit-input=""
                        className={css.limitInput}
                        value={limitKbDraft}
                        onChange={(e) => {
                          limitDirtyRef.current = true;
                          memoryCoordinator.markEdited(roomId);
                          setLimitKbDraft(e.target.value);
                          setLimitError(null);
                        }}
                        onCompositionStart={ime.onCompositionStart}
                        onCompositionEnd={ime.onCompositionEnd}
                        onBlur={() => {
                          ime.onBlur();
                          commitMemoryMaxKb(false);
                          setEditingLimit(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !ime.isComposing(e)) {
                            e.preventDefault();
                            commitMemoryMaxKb(true);
                            setEditingLimit(false);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            limitDirtyRef.current = false;
                            const fallbackBytes =
                              memoryCoordinator.reassociatePending(roomId) ?? roomMemoryMaxBytes;
                            setLimitKbDraft(String(groupMemoryMaxBytesToKb(fallbackBytes)));
                            setLimitError(null);
                            setEditingLimit(false);
                          }
                        }}
                      />
                      <span className={css.limitUnit}>{t("memory.limitUnit")}</span>
                    </span>
                  ) : (
                    <Tooltip
                      label={t("memory.editLimit", {
                        min: String(GROUP_MEMORY_MIN_KB),
                        max: String(GROUP_MEMORY_MAX_KB),
                      })}
                      side="top"
                    >
                      <button
                        type="button"
                        className={clsx(
                          css.limitTrigger,
                          memoryNearLimit && css.bytesStatNearLimit,
                          memoryOverLimit && css.bytesStatOver,
                        )}
                        aria-label={t("memory.editLimit", {
                          min: String(GROUP_MEMORY_MIN_KB),
                          max: String(GROUP_MEMORY_MAX_KB),
                        })}
                        data-group-memory-limit-btn=""
                        onClick={startEditLimit}
                      >
                        <span>{formattedLimit}</span>
                        <IconEditOutlineRegular size={11} className={css.limitEditIcon} />
                      </button>
                    </Tooltip>
                  )}
                </div>
              ) : (
                <span
                  className={clsx(
                    css.bytesStat,
                    memoryNearLimit && css.bytesStatNearLimit,
                    memoryOverLimit && css.bytesStatOver,
                  )}
                  title={`${memoryBytes} / ${effectiveMaxBytes} B`}
                >
                  {t("memory.bytes", {
                    used: formattedUsed,
                    max: formattedLimit,
                  })}
                </span>
              )}
              <span className={css.toolbarDivider} aria-hidden="true" />
              <button
                type="button"
                className={css.refreshBtn}
                aria-label={t("memory.refresh")}
                title={t("memory.refresh")}
                disabled={loading || saving}
                onClick={() => void loadRoomMemory(roomId)}
              >
                <IconRefreshOutlineRegular size={12} className={clsx(loading && css.spin)} />
                <span className={css.refreshBtnLabel}>{t("memory.refresh")}</span>
              </button>
            </div>
          </div>

          <div
            ref={panelRef}
            id={`${tabsId}-panel`}
            role="tabpanel"
            aria-labelledby={mode === "preview" ? `${tabsId}-preview` : `${tabsId}-edit`}
            className={css.canvas}
          >
            {mode === "preview" ? (
              <div className={css.previewSurface}>
                {draft.trim().length > 0 ? (
                  <MarkdownText text={draft} breaks labels={mdLabels} variant="compact" />
                ) : (
                  <div className={css.previewEmpty}>
                    <span>{loading ? t("memory.loading") : t("memory.previewEmpty")}</span>
                    {!loading && !saving && (
                      <button
                        type="button"
                        className={css.previewEmptyAction}
                        onClick={switchToEditAndFocus}
                      >
                        {t("memory.previewEmptyAction")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <textarea
                ref={textareaRef}
                className={css.textarea}
                data-group-memory-textarea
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
              />
            )}
          </div>

          <div className={css.capacityTrack} aria-hidden="true">
            <div
              className={clsx(
                css.capacityFill,
                memoryNearLimit && css.capacityFillNearLimit,
                memoryOverLimit && css.capacityFillOver,
              )}
              style={{ width: `${capacityPercent}%` }}
            />
          </div>
        </div>

        {memoryOverLimit && (
          <div className={css.alertBanner} role="alert">
            <IconWarningOutlineRegular size={14} className={css.alertIcon} />
            <span>{t("memory.overLimit", { max: formattedLimit })}</span>
          </div>
        )}
        {limitError !== null && (
          <div className={css.alertBanner} role="alert">
            <IconWarningOutlineRegular size={14} className={css.alertIcon} />
            <span>{limitError}</span>
          </div>
        )}
        {error !== null && (
          <div className={css.alertBanner} role="alert">
            <IconWarningOutlineRegular size={14} className={css.alertIcon} />
            <span>{error}</span>
          </div>
        )}
      </div>

      <div className={css.footer}>
        <div className={css.footerLeft}>
          <button
            type="button"
            className={css.clearBtn}
            disabled={!canClear}
            onClick={() => void saveRoomMemory("")}
          >
            <IconTrashOutlineRegular size={13} />
            <span>{t("memory.clear")}</span>
          </button>
        </div>

        <div className={css.footerRight}>
          <span className={css.shortcutHint} aria-hidden="true">
            <kbd className={css.shortcutKey}>{isMac ? "⌘" : "Ctrl"}</kbd>
            <kbd className={css.shortcutKey}>↵</kbd>
          </span>
          <Button
            variant="outline"
            size="sm"
            className={css.footerActionBtn}
            disabled={saving}
            onClick={handleClose}
          >
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            className={clsx(css.footerActionBtn, css.saveBtn)}
            disabled={!canSave}
            onClick={() => void saveRoomMemory(draft)}
          >
            {saving ? t("memory.saving") : t("save")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

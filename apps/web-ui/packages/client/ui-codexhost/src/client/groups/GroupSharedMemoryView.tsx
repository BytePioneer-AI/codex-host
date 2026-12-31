/** Pure read-first shared memory document view, shared by Web right-sidebar tabs and Desktop panels. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { MaximizeIcon, MinimizeIcon } from "@solar-icons/react/linear";
import {
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_MEMORY_MAX_KB,
  GROUP_MEMORY_MIN_KB,
  groupUtf8ByteLength,
} from "@codexhost/shared-contracts/group-chat";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  THREAD_LINK_PATTERN,
  orderThreadLinkTargets,
  resolveThreadLinkSessionId,
  resolveThreadLinkTargets,
  type ThreadLinkTargets,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { sessionUrlFor, type SessionCatalogLookup } from "../chat-links.ts";
import {
  Button,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  IconWarningTriangleOutlineRegular,
  MarkdownDelegateProvider,
  MarkdownText,
  Menu,
  MenuItemButton,
  Tooltip,
  type MarkdownLinkResolver,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { copyText } from "../api.ts";
import {
  getRoomMemoryMaxBytesCoordinator,
  groupMemoryMaxBytesToKb,
  parseGroupMemoryMaxKbInput,
  type MemoryMaxBytesQueueObserver,
} from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import { groupMarkdownLabels } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupSharedMemoryView.module.css";

type MemoryViewMode = "preview" | "edit";

const NEAR_LIMIT_RATIO = 0.85;

export function parseThreadIdFromMemoryLink(href: string): string | undefined {
  const trimmed = href.trim();
  if (trimmed.startsWith("codex://threads/")) {
    const raw = trimmed.slice("codex://threads/".length).split(/[?#]/u)[0] ?? "";
    if (!raw || raw.includes("/")) return undefined;
    try {
      const decoded = decodeURIComponent(raw);
      return decoded.trim() || undefined;
    } catch {
      return undefined;
    }
  }
  if (trimmed.startsWith("thread://")) {
    const raw = trimmed.slice("thread://".length).split(/[?#]/u)[0] ?? "";
    if (!raw || raw.includes("/")) return undefined;
    try {
      const decoded = decodeURIComponent(raw);
      return decoded.trim() || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Resolve a Group Shared Memory Thread link into the target Web SessionId.
 * Explicit `?hostId=` links honor their declared host (`local` or valid `remote-*`),
 * rejecting malformed `hostId` values; host-relative `codex://threads/<id>` and bare
 * `thread://<id>` links inherit `defaultHostId` (the room's remote Peer host, if any).
 */
export function resolveMemoryThreadLink(href: string, defaultHostId = "local"): string | undefined {
  const trimmed = href.trim();
  const explicit = resolveThreadLinkSessionId(trimmed, defaultHostId);
  if (explicit !== undefined) return explicit;
  if (/[?&]hostId=/u.test(trimmed)) return undefined;
  const fallbackId = parseThreadIdFromMemoryLink(trimmed);
  if (fallbackId === undefined) return undefined;
  if (defaultHostId === "local") return fallbackId;
  return resolveThreadLinkSessionId(
    `codex://threads/${encodeURIComponent(fallbackId)}`,
    defaultHostId,
  );
}

/** Resolve a Group Shared Memory Thread link into primary and optional local-fallback targets. */
export function resolveMemoryThreadLinkTargets(
  href: string,
  defaultHostId = "local",
): ThreadLinkTargets | undefined {
  const trimmed = href.trim();
  const explicit = resolveThreadLinkTargets(trimmed, defaultHostId);
  if (explicit !== undefined) return explicit;
  if (/[?&]hostId=/u.test(trimmed)) return undefined;
  const fallbackId = parseThreadIdFromMemoryLink(trimmed);
  if (fallbackId === undefined) return undefined;
  if (defaultHostId === "local") return { sessionId: fallbackId };
  return resolveThreadLinkTargets(
    `codex://threads/${encodeURIComponent(fallbackId)}`,
    defaultHostId,
  );
}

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

function ExpandToggleIcon({ expanded }: { readonly expanded: boolean }): ReactNode {
  return expanded ? (
    <UiIcon icon={MinimizeIcon} size={14} />
  ) : (
    <UiIcon icon={MaximizeIcon} size={14} />
  );
}

export interface GroupSharedMemoryViewProps {
  readonly open?: boolean | undefined;
  readonly roomId: string;
  readonly roomMemoryVersion: number;
  readonly roomMemoryMaxBytes?: number | undefined;
  readonly canConfigureMaxBytes?: boolean | undefined;
  readonly groupStore: GroupStore;
  readonly onNotify: (message: string) => void;
  readonly onJumpThread?: ((threadId: string, fallbackThreadId?: string) => void) | undefined;
  readonly sessionCatalog?: SessionCatalogLookup | undefined;
  readonly surface: "tab" | "panel" | "modal";
  readonly wide?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly onToggleExpand?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onOpenExternalLink?: ((href: string) => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupSharedMemoryView({
  open = true,
  roomId,
  roomMemoryVersion,
  roomMemoryMaxBytes = GROUP_MEMORY_MAX_BYTES,
  canConfigureMaxBytes = false,
  groupStore,
  onNotify,
  onJumpThread,
  sessionCatalog,
  surface,
  wide = false,
  expanded = false,
  onToggleExpand,
  onClose,
  onOpenExternalLink,
  t,
}: GroupSharedMemoryViewProps): ReactNode {
  const [draft, setDraft] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [version, setVersion] = useState(roomMemoryVersion);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<MemoryViewMode>("preview");
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [justSynced, setJustSynced] = useState(false);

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

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const requestSeqRef = useRef(0);
  const syncPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  const effectiveMaxBytes = pendingMemoryMaxBytes ?? roomMemoryMaxBytes;

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const isMac = useMemo(() => isMacLikePlatform(), []);

  useEffect(() => {
    return () => {
      if (syncPulseTimerRef.current !== null) clearTimeout(syncPulseTimerRef.current);
    };
  }, []);

  const triggerSyncPulse = useCallback(() => {
    setJustSynced(true);
    if (syncPulseTimerRef.current !== null) clearTimeout(syncPulseTimerRef.current);
    syncPulseTimerRef.current = setTimeout(() => {
      syncPulseTimerRef.current = null;
      setJustSynced(false);
    }, 1_600);
  }, []);

  const isCurrentRequest = useCallback(
    (reqId: number, targetRoomId: string): boolean =>
      requestSeqRef.current === reqId &&
      activeRoomIdRef.current === targetRoomId &&
      openRef.current,
    [],
  );

  const loadRoomMemory = useCallback(
    async (targetRoomId: string, options?: { readonly silent?: boolean }): Promise<void> => {
      const reqId = ++requestSeqRef.current;
      const silent = options?.silent === true;
      if (!silent) {
        setLoading(true);
      }
      setSaving(false);
      setError(null);
      try {
        const result = await groupStore.readMemory(targetRoomId);
        if (!isCurrentRequest(reqId, targetRoomId)) return;
        setDraft(result.content);
        setSavedContent(result.content);
        setVersion(result.memoryVersion);
        if (silent) {
          triggerSyncPulse();
        }
      } catch (err: unknown) {
        if (!isCurrentRequest(reqId, targetRoomId)) return;
        setError(
          translateRef.current("memory.loadFailed", {
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        if (isCurrentRequest(reqId, targetRoomId) && !silent) {
          setLoading(false);
        }
      }
    },
    [groupStore, isCurrentRequest, triggerSyncPulse],
  );

  useEffect(() => {
    requestSeqRef.current += 1;
    setDraft("");
    setSavedContent("");
    setVersion(roomMemoryVersion);
    setLoading(false);
    setSaving(false);
    setError(null);
    setMode("preview");
    setConfirmingClear(false);
    setMoreMenuOpen(false);
    if (open) {
      void loadRoomMemory(roomId);
    }
    return () => {
      requestSeqRef.current += 1;
    };
    // Intentionally reset and reload only on open/close or room change;
    // live roomMemoryVersion updates while open are handled by the live-sync effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, roomId, loadRoomMemory]);

  const memoryDirty = draft !== savedContent;

  // Live silent sync while in clean read mode; keep conflict banner only when editing unsaved drafts.
  useEffect(() => {
    if (!open || loading || saving) return;
    if (roomMemoryVersion <= version) return;
    if (mode === "preview" && !memoryDirty) {
      void loadRoomMemory(roomId, { silent: true });
    }
  }, [
    open,
    loading,
    saving,
    roomMemoryVersion,
    version,
    mode,
    memoryDirty,
    roomId,
    loadRoomMemory,
  ]);

  const saveRoomMemory = useCallback(
    async (
      nextContent: string,
      options?: { readonly returnToPreview?: boolean },
    ): Promise<void> => {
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
        setConfirmingClear(false);
        if (options?.returnToPreview) {
          setMode("preview");
        }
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
    },
    [saving, loading, effectiveMaxBytes, roomId, groupStore, version, isCurrentRequest, onNotify],
  );

  const switchToEditAndFocus = useCallback((): void => {
    setConfirmingClear(false);
    setMode("edit");
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, []);

  const handleCancelEdit = (): void => {
    if (saving) return;
    setDraft(savedContent);
    setError(null);
    setConfirmingClear(false);
    setMode("preview");
  };

  const handleCopyMarkdown = async (): Promise<void> => {
    setMoreMenuOpen(false);
    try {
      await copyText(draft);
      onNotify(translateRef.current("memory.copied"));
    } catch {
      onNotify(translateRef.current("memory.copyFailed"));
    }
  };

  const openExternalLink = useCallback(
    (href: string) => {
      (
        onOpenExternalLink ??
        ((value: string) => window.open(value, "_blank", "noopener,noreferrer"))
      )(href);
    },
    [onOpenExternalLink],
  );

  const resolveMemoryLink = useMemo<MarkdownLinkResolver>(() => {
    const resolver = (href: string) => {
      const roomHostId =
        groupStore.store.getSnapshot().rooms.find((room) => room.roomId === roomId)?.remote
          ?.hostId ?? "local";
      const rawTargets = resolveMemoryThreadLinkTargets(href, roomHostId);
      if (rawTargets === undefined) return undefined;
      const targets =
        sessionCatalog === undefined
          ? rawTargets
          : orderThreadLinkTargets(rawTargets, sessionCatalog.isKnown);
      const threadId = targets.sessionId;
      return {
        href: sessionUrlFor(threadId),
        open: () => {
          if (onJumpThread !== undefined) {
            onJumpThread(threadId, targets.fallbackSessionId);
          } else {
            groupStore.jumpToMemberThread(roomId, threadId, targets.fallbackSessionId);
          }
        },
      };
    };
    return Object.assign(resolver, {
      autoLinkPattern: THREAD_LINK_PATTERN,
      ...(sessionCatalog === undefined ? {} : { subscribe: sessionCatalog.subscribe }),
    });
  }, [groupStore, onJumpThread, roomId, sessionCatalog]);

  const memoryBytes = groupUtf8ByteLength(draft);
  const memoryRatio = effectiveMaxBytes > 0 ? memoryBytes / effectiveMaxBytes : 0;
  const memoryOverLimit = memoryBytes > effectiveMaxBytes;
  const memoryNearLimit = !memoryOverLimit && memoryRatio >= NEAR_LIMIT_RATIO;
  const memoryOutOfDate =
    open && !loading && roomMemoryVersion > version && (mode === "edit" || memoryDirty);
  const canSave = !loading && !saving && !memoryOverLimit && memoryDirty;
  const canClear = !loading && !saving && (savedContent.length > 0 || draft.length > 0);
  const capacityPercent = Math.min(100, Math.max(0, memoryRatio * 100));
  const formattedLimit = formatMemoryLimit(effectiveMaxBytes);
  const formattedUsed = formatMemoryUsage(memoryBytes, effectiveMaxBytes);
  const showFooter = mode === "edit" || memoryDirty;
  const isWide = wide || surface === "modal";

  const handleKeyDownCapture = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const mod = e.metaKey || e.ctrlKey;
    const isSaveShortcut = mod && (e.key.toLowerCase() === "s" || e.key === "Enter");
    if (isSaveShortcut && !ime.isComposing(e)) {
      if (mode === "edit" || memoryDirty) {
        e.preventDefault();
        if (canSave) {
          void saveRoomMemory(draft, { returnToPreview: true });
        }
      }
      return;
    }
    if (e.key === "Escape" && !ime.isComposing(e)) {
      if (confirmingClear) {
        e.preventDefault();
        setConfirmingClear(false);
      } else if (mode === "edit" && !memoryDirty) {
        e.preventDefault();
        setMode("preview");
      }
    }
  };

  return (
    <div
      className={clsx(css.root, surface === "tab" && css.surfaceTab, isWide && css.surfaceWide)}
      data-group-memory-view=""
      data-group-memory-surface={surface}
      data-group-memory-mode={mode}
      data-group-memory-version={String(version)}
      onKeyDownCapture={handleKeyDownCapture}
    >
      <div className={css.toolbar}>
        <div className={css.toolbarLeft}>
          {surface !== "tab" && (
            <Tooltip label={t("memory.description")} side="bottom" align="start">
              <h2 className={css.title}>{t("memory.title")}</h2>
            </Tooltip>
          )}
          <span
            className={clsx(css.versionChip, justSynced && css.versionChipSynced)}
            data-group-memory-version-badge=""
          >
            {t("memory.version", { version: String(version) })}
          </span>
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
                  side="bottom"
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
          {memoryDirty && (
            <span className={css.dirtyIndicator}>
              <span className={css.dirtyDot} aria-hidden="true" />
              {t("memory.unsaved")}
            </span>
          )}
        </div>

        <div className={css.toolbarRight}>
          <button
            type="button"
            className={clsx(css.modeToggleBtn, mode === "edit" && css.modeToggleBtnActive)}
            disabled={saving}
            data-group-memory-mode-toggle={mode === "edit" ? "preview" : "edit"}
            onClick={() => {
              if (mode === "edit") {
                setMode("preview");
              } else {
                switchToEditAndFocus();
              }
            }}
          >
            {mode === "preview" && <IconEditOutlineRegular size={12} />}
            <span>{mode === "edit" ? t("memory.tabPreview") : t("memory.tabEdit")}</span>
          </button>

          {onToggleExpand !== undefined && (
            <Tooltip
              label={expanded ? t("memory.collapse") : t("memory.expand")}
              side="bottom"
              align="end"
            >
              <button
                type="button"
                className={clsx(css.iconButton, css.expandButton)}
                aria-label={expanded ? t("memory.collapse") : t("memory.expand")}
                data-group-memory-expand-toggle={expanded ? "collapse" : "expand"}
                onClick={onToggleExpand}
              >
                <ExpandToggleIcon expanded={expanded} />
              </button>
            </Tooltip>
          )}

          <Menu
            open={moreMenuOpen}
            onClose={() => setMoreMenuOpen(false)}
            align="end"
            portal
            anchor={
              <Tooltip label={t("memory.more")} side="bottom" align="end">
                <button
                  type="button"
                  className={css.iconButton}
                  aria-label={t("memory.more")}
                  aria-expanded={moreMenuOpen}
                  data-group-memory-more-btn=""
                  onClick={() => setMoreMenuOpen((prev) => !prev)}
                >
                  <IconEllipsisOutlineRegular size={14} />
                </button>
              </Tooltip>
            }
          >
            <MenuItemButton
              icon={<IconRefreshOutlineRegular size={13} className={clsx(loading && css.spin)} />}
              disabled={loading || saving}
              onClick={() => {
                setMoreMenuOpen(false);
                void loadRoomMemory(roomId);
              }}
            >
              {t("memory.refresh")}
            </MenuItemButton>
            <MenuItemButton
              icon={<IconCopyOutlineRegular size={13} />}
              disabled={draft.length === 0}
              onClick={() => void handleCopyMarkdown()}
            >
              {t("memory.copy")}
            </MenuItemButton>
            <MenuItemButton
              icon={<IconTrashOutlineRegular size={13} />}
              danger
              disabled={!canClear}
              onClick={() => {
                setMoreMenuOpen(false);
                setConfirmingClear(true);
              }}
            >
              {t("memory.clear")}
            </MenuItemButton>
          </Menu>

          {onClose !== undefined && (
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("close")}
              disabled={saving}
              data-group-memory-close-btn=""
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          )}
        </div>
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

      {(memoryOutOfDate ||
        confirmingClear ||
        memoryOverLimit ||
        limitError !== null ||
        error !== null) && (
        <div className={css.banners}>
          {memoryOutOfDate && (
            <div className={css.outOfDateBanner} role="status" data-group-memory-out-of-date="">
              <div className={css.outOfDateContent}>
                <IconWarningTriangleOutlineRegular size={14} className={css.outOfDateIcon} />
                <span>{t("memory.outOfDate", { version: String(roomMemoryVersion) })}</span>
              </div>
              <button
                type="button"
                className={css.outOfDateAction}
                disabled={loading || saving}
                data-group-memory-load-latest=""
                onClick={() => void loadRoomMemory(roomId)}
              >
                {t("memory.loadLatest")}
              </button>
            </div>
          )}

          {confirmingClear && (
            <div className={css.clearConfirmBanner} role="alertdialog">
              <span className={css.clearConfirmText}>{t("memory.clearConfirm")}</span>
              <div className={css.clearConfirmActions}>
                <button
                  type="button"
                  className={css.clearConfirmCancel}
                  disabled={saving}
                  onClick={() => setConfirmingClear(false)}
                >
                  {t("cancel")}
                </button>
                <button
                  type="button"
                  className={css.clearConfirmDanger}
                  disabled={saving}
                  onClick={() => void saveRoomMemory("", { returnToPreview: true })}
                >
                  {saving ? t("memory.saving") : t("memory.clearConfirmAction")}
                </button>
              </div>
            </div>
          )}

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
      )}

      <div className={clsx(css.canvas, memoryOverLimit && css.canvasOverLimit)}>
        {mode === "edit" ? (
          <textarea
            ref={textareaRef}
            className={css.textarea}
            data-modal-autofocus
            data-group-memory-textarea=""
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
        ) : (
          <div className={css.previewSurface} data-group-memory-preview="">
            {draft.trim().length > 0 ? (
              <div className={css.previewInner}>
                <MarkdownDelegateProvider
                  resolveLink={resolveMemoryLink}
                  openExternalLink={openExternalLink}
                >
                  <MarkdownText text={draft} breaks labels={mdLabels} />
                </MarkdownDelegateProvider>
              </div>
            ) : (
              <div className={css.previewEmpty}>
                <p className={css.previewEmptyTitle}>
                  {loading ? t("memory.loading") : t("memory.previewEmpty")}
                </p>
                {!loading && <p className={css.previewEmptyDesc}>{t("memory.description")}</p>}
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
        )}
      </div>

      {showFooter && (
        <div className={css.footer} data-group-memory-footer="">
          <span className={css.shortcutHint} aria-hidden="true">
            <kbd className={css.shortcutKey}>{isMac ? "⌘" : "Ctrl"}</kbd>
            <kbd className={css.shortcutKey}>S</kbd>
          </span>
          <div className={css.footerRight}>
            <Button
              variant="outline"
              size="sm"
              className={css.footerActionBtn}
              disabled={saving}
              onClick={handleCancelEdit}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              className={clsx(css.footerActionBtn, css.saveBtn)}
              disabled={!canSave}
              data-group-memory-save-btn=""
              onClick={() => void saveRoomMemory(draft, { returnToPreview: true })}
            >
              {saving ? t("memory.saving") : t("save")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

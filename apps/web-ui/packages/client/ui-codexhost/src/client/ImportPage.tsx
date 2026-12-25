/** Unified Session Import page shared by Web / Tauri and Codex Desktop settings. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { HarnessId } from "@codexhost/shared-contracts";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  IconCheckCircleOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconDataOutlineRegular,
  IconFolderCloseRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningOutlineRegular,
  RemotePluginIcon,
  SelectField,
  SlidingTabs,
  StateDot,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { copyText } from "./api.ts";
import { PanelCloseButton } from "./PanelCloseButton.tsx";
import {
  classifyDefaultSessionImportError,
  createWebSessionImportHostAdapter,
  type SessionImportCandidate,
  type SessionImportErrorKind,
  type SessionImportHostAdapter,
  type SessionImportHostSnapshot,
  type SessionImportOpenSession,
  type SessionImportSource,
} from "./session-import-host-adapter.ts";
import css from "./ImportPage.module.css";

export interface ImportPageFace {
  /** Refresh the catalog and reveal the committed Thread, unless the page was disposed. */
  openSession?: SessionImportOpenSession | undefined;
  /** Optional host adapter; when omitted, defaults to Web's HTTP RPC transport. */
  adapter?: SessionImportHostAdapter | undefined;
  /** Dismiss the standalone Import panel and return to the active conversation. */
  onClose?: (() => void) | undefined;
}

export type ImportPageProps = ImportPageFace & PropsLocale<"codexhostImport">;

const TAB_ICON_SIZE = 14;
const DEFAULT_PAGE_SIZE = 20;

interface OpenRecoveryState {
  readonly candidate: SessionImportCandidate;
  readonly threadId: string;
  readonly hostId?: string | undefined;
}

function relativeTime(epochMs: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${String(hours)}h`;
  const days = Math.round(hours / 24);
  if (days < 60) return `${String(days)}d`;
  return new Date(epochMs).toLocaleDateString();
}

function fullTimestamp(epochMs: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toLocaleString();
  }
}

function shortSessionId(value: string): string {
  return value.length <= 18 ? value : `${value.slice(0, 10)}…${value.slice(-6)}`;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function isAbortError(reason: unknown): boolean {
  return reason instanceof Error && reason.name === "AbortError";
}

function candidateKey(
  hostId: string | undefined,
  harnessId: string,
  nativeSessionId: string,
  sourceKey?: string,
): string {
  return JSON.stringify([hostId ?? "", harnessId, nativeSessionId, sourceKey ?? ""]);
}

export function ImportPage({
  openSession,
  adapter: providedAdapter,
  onClose,
  t,
}: ImportPageProps): ReactNode {
  const adapter = useMemo<SessionImportHostAdapter>(() => {
    if (providedAdapter) return providedAdapter;
    return createWebSessionImportHostAdapter(
      openSession ??
        (() => {
          throw new Error("Session navigation is unavailable");
        }),
    );
  }, [providedAdapter, openSession]);

  const isDesktop = adapter.host === "desktop";
  const useRemoteIcons = adapter.useRemoteHarnessIcons ?? !isDesktop;
  const useProjectRecovery = adapter.showProjectRecoveryOnOpenFailure ?? isDesktop;
  const classifyError = useCallback(
    (reason: unknown): SessionImportErrorKind =>
      (adapter.classifyError ?? classifyDefaultSessionImportError)(reason),
    [adapter],
  );

  const [hostSnapshot, setHostSnapshot] = useState<SessionImportHostSnapshot>(() =>
    adapter.getHostSnapshot ? adapter.getHostSnapshot(undefined) : { hosts: [] },
  );
  const [selectedHostId, setSelectedHostId] = useState<string | undefined>(
    () => hostSnapshot.selectedHostId,
  );
  const [sources, setSources] = useState<SessionImportSource[] | null>(null);
  const [active, setActive] = useState<HarnessId | null>(null);
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [reload, setReload] = useState(0);
  const [items, setItems] = useState<SessionImportCandidate[] | null>(null);
  const [total, setTotal] = useState(0);
  const [statusError, setStatusError] = useState<{
    readonly kind: SessionImportErrorKind;
    readonly message: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [openRecovery, setOpenRecovery] = useState<OpenRecoveryState | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<"idle" | "copied" | "failed">("idle");
  const [retryingOpen, setRetryingOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [imported, setImported] = useState<Record<string, string>>({});
  const [isComposing, setIsComposing] = useState(false);

  const pending = useRef(false);
  const composing = useRef(false);
  const forceRefresh = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const recoveryRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!adapter.getHostSnapshot) {
      setHostSnapshot({ hosts: [] });
      setSelectedHostId(undefined);
      return;
    }
    const syncHosts = (): void => {
      const next = adapter.getHostSnapshot!(selectedHostId);
      setHostSnapshot(next);
      if (selectedHostId === undefined && next.selectedHostId !== undefined) {
        setSelectedHostId(next.selectedHostId);
      }
    };
    syncHosts();
    return adapter.subscribeHosts?.(syncHosts);
  }, [adapter, selectedHostId, reload]);

  // Debounce live search edits (while respecting CJK IME composition).
  useEffect(() => {
    if (isComposing || composing.current) return;
    const trimmed = query.trim();
    if (trimmed === submittedQuery) return;
    const delayMs = trimmed === "" ? 0 : 200;
    const timer = setTimeout(() => {
      setItems(null);
      setOffset(0);
      setStatusError(null);
      setActionError(null);
      setOpenRecovery(null);
      setSubmittedQuery(trimmed);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [query, submittedQuery, isComposing]);

  // Load Harness sources for the selected Host.
  useEffect(() => {
    const controller = new AbortController();
    let live = true;
    const refresh = forceRefresh.current;
    forceRefresh.current = false;
    setStatusError(null);
    setSources(null);
    setItems(null);
    adapter.listSources({ hostId: selectedHostId, refresh, signal: controller.signal }).then(
      ({ harnesses }) => {
        if (!live || controller.signal.aborted) return;
        setSources(harnesses);
        setActive((current) =>
          harnesses.some((source) => source.harnessId === current)
            ? current
            : (harnesses[0]?.harnessId ?? null),
        );
      },
      (reason: unknown) => {
        if (!live || controller.signal.aborted || isAbortError(reason)) return;
        setSources([]);
        setActive(null);
        setItems([]);
        setTotal(0);
        setStatusError({ kind: classifyError(reason), message: messageOf(reason) });
      },
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [adapter, selectedHostId, reload, classifyError]);

  // Load paginated session candidates for the active Harness.
  useEffect(() => {
    if (active === null || sources === null) return;
    const controller = new AbortController();
    let live = true;
    setItems(null);
    setStatusError(null);
    adapter
      .listCandidates({
        hostId: selectedHostId,
        harnessId: active,
        query: submittedQuery,
        offset,
        limit: pageSize,
        signal: controller.signal,
      })
      .then(
        ({ candidates, total: count }) => {
          if (!live || controller.signal.aborted) return;
          // A concurrent import/deletion may have removed the final page.
          if (offset > 0 && offset >= count) {
            setOffset(Math.max(0, Math.ceil(count / pageSize) - 1) * pageSize);
            return;
          }
          setItems(candidates);
          setTotal(count);
        },
        (reason: unknown) => {
          if (!live || controller.signal.aborted || isAbortError(reason)) return;
          setItems([]);
          setTotal(0);
          setStatusError({ kind: classifyError(reason), message: messageOf(reason) });
        },
      );
    return () => {
      live = false;
      controller.abort();
    };
  }, [adapter, selectedHostId, active, sources, submittedQuery, offset, pageSize, reload]);

  useEffect(() => {
    if (openRecovery !== null) {
      recoveryRef.current?.focus();
    }
  }, [openRecovery]);

  const home = useMemo(() => {
    const match = /^(\/Users\/[^/]+|\/home\/[^/]+)/u.exec(items?.[0]?.cwd ?? "");
    return match?.[1];
  }, [items]);
  const displayPath = (path: string): string =>
    home !== undefined && (path === home || path.startsWith(`${home}/`))
      ? `~${path.slice(home.length)}`
      : path;

  const isLocked = busy !== null || retryingOpen;

  const choose = async (candidate: SessionImportCandidate): Promise<void> => {
    const signal = lifetime.current?.signal;
    if (
      active === null ||
      candidate.running === true ||
      pending.current ||
      !signal ||
      signal.aborted
    ) {
      return;
    }
    const key = candidateKey(
      selectedHostId,
      active,
      candidate.nativeSessionId,
      candidate.sourceKey,
    );
    let threadId = imported[key];
    pending.current = true;
    setBusy(candidate.nativeSessionId);
    setActionError(null);
    setImportNotice(null);
    setOpenRecovery(null);
    try {
      if (!threadId) {
        const result = await adapter.importSession({
          hostId: selectedHostId,
          harnessId: active,
          nativeSessionId: candidate.nativeSessionId,
          ...(candidate.sourceKey ? { sourceKey: candidate.sourceKey } : {}),
          signal,
        });
        threadId = result.threadId;
        if (signal.aborted) return;
        setImported((current) => ({ ...current, [key]: result.threadId }));
      }
      if (!signal.aborted) {
        if (adapter.openSession) {
          await adapter.openSession(threadId, signal, selectedHostId);
        } else {
          setImportNotice(t("import.importedInCodex"));
        }
      }
    } catch (reason: unknown) {
      if (signal.aborted || isAbortError(reason)) return;
      if (threadId && useProjectRecovery && adapter.openSession) {
        setCopyFeedback("idle");
        setOpenRecovery({ candidate, threadId, hostId: selectedHostId });
      } else if (threadId) {
        setActionError(t("openFailed", { message: messageOf(reason) }));
      } else if (classifyError(reason) === "unavailable") {
        setActionError(t("import.unavailable"));
      } else if (useProjectRecovery) {
        setActionError(t("import.importFailedGeneric"));
      } else {
        setActionError(t("importFailed", { message: messageOf(reason) }));
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) setBusy(null);
    }
  };

  const retryOpen = async (): Promise<void> => {
    const signal = lifetime.current?.signal;
    if (!openRecovery || !adapter.openSession || pending.current || !signal || signal.aborted) {
      return;
    }
    pending.current = true;
    setRetryingOpen(true);
    try {
      await adapter.openSession(openRecovery.threadId, signal, openRecovery.hostId);
      if (!signal.aborted) setOpenRecovery(null);
    } catch (reason: unknown) {
      if (!signal.aborted && !isAbortError(reason)) {
        recoveryRef.current?.focus();
      }
    } finally {
      pending.current = false;
      if (!signal.aborted) setRetryingOpen(false);
    }
  };

  const handleCopyRecoveryPath = async (cwd: string): Promise<void> => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    try {
      await copyText(cwd);
      setCopyFeedback("copied");
    } catch {
      setCopyFeedback("failed");
    }
    copyTimerRef.current = setTimeout(() => {
      setCopyFeedback("idle");
      copyTimerRef.current = null;
    }, 2_000);
  };

  const resetList = (): void => {
    setItems(null);
    setOffset(0);
    setStatusError(null);
    setActionError(null);
    setImportNotice(null);
    setOpenRecovery(null);
  };

  const refresh = (): void => {
    if (isLocked) return;
    forceRefresh.current = true;
    setSources(null);
    setItems(null);
    setStatusError(null);
    setActionError(null);
    setImportNotice(null);
    setOpenRecovery(null);
    setReload((current) => current + 1);
  };

  const selectHost = (hostId: string): void => {
    if (isLocked || hostId === selectedHostId) return;
    setSelectedHostId(hostId);
    setActive(null);
    setSources(null);
    setItems(null);
    setTotal(0);
    setOffset(0);
    setActionError(null);
    setImportNotice(null);
    setOpenRecovery(null);
    setStatusError(null);
  };

  const showHostSelector =
    hostSnapshot.hosts.length > 1 ||
    (hostSnapshot.hosts.length === 1 && hostSnapshot.hosts[0]?.id !== "local");
  const showHarnessTabs = sources !== null && (isDesktop ? sources.length > 0 : sources.length > 1);
  const harnessTabOptions = useMemo<SlidingTabOption<HarnessId>[]>(
    () =>
      (sources ?? []).map((source) => ({
        value: source.harnessId,
        label: source.name,
        icon: useRemoteIcons ? (
          <RemotePluginIcon
            id={source.harnessId}
            src={`/harness-icons/${encodeURIComponent(source.harnessId)}`}
            presentationUrl="/harness-icons/presentation.json"
            size={TAB_ICON_SIZE}
            fallback={<IconDataOutlineRegular size={TAB_ICON_SIZE} />}
          />
        ) : (
          <IconDataOutlineRegular size={TAB_ICON_SIZE} />
        ),
      })),
    [sources, useRemoteIcons],
  );
  const showSearch = sources !== null && sources.length > 0 && statusError === null;
  const isLoading =
    statusError === null && (sources === null || (active !== null && items === null));

  return (
    <div
      className={clsx(css.page, isDesktop && css.embedded)}
      data-session-import-page=""
      data-session-import-host={adapter.host}
    >
      <div className={css.inner}>
        <header className={css.header} data-window-drag={!isDesktop || undefined}>
          <h1 className={css.title}>{t("title")}</h1>
          <div className={css.subcopy}>
            <p className={css.subtitle}>
              {isDesktop ? t("import.desktopSubtitle") : t("subtitle")}
            </p>
            {isDesktop && <p className={css.note}>{t("import.availabilityNote")}</p>}
          </div>
          <div className={css.headerActions}>
            <Button
              variant="outline"
              size="sm"
              className={css.refresh}
              icon={<IconRefreshOutlineRegular size={14} />}
              disabled={isLocked || isLoading}
              onClick={refresh}
            >
              {t("refresh")}
            </Button>
          </div>
          {onClose !== undefined && (
            <div className={css.closeSlot}>
              <PanelCloseButton label={t("close")} onClose={onClose} />
            </div>
          )}
        </header>

        {showHostSelector && (
          <div className={css.selectorRow}>
            <span className={css.selectorLabel}>{t("import.host")}</span>
            <div className={css.tabs} role="group" aria-label={t("import.host")}>
              {hostSnapshot.hosts.map((host) => (
                <button
                  key={host.id}
                  type="button"
                  className={css.tab}
                  data-active={host.id === selectedHostId || undefined}
                  aria-pressed={host.id === selectedHostId}
                  disabled={isLocked}
                  onClick={() => selectHost(host.id)}
                >
                  {host.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {showHarnessTabs && (
          <SlidingTabs
            className={css.harnessTabs}
            variant="buttons"
            size="lg"
            kind="tabs"
            aria-label={t("sources")}
            disabled={isLocked}
            value={active ?? undefined}
            options={harnessTabOptions}
            onChange={(next) => {
              if (next === active) return;
              resetList();
              setActive(next);
            }}
          />
        )}

        {showSearch && (
          <div className={css.searchField} role="search">
            <IconSearchOutlineRegular size={16} className={css.searchIcon} />
            <input
              className={clsx(css.search, query !== "" && css.searchWithClear)}
              type="search"
              value={query}
              maxLength={4_096}
              aria-label={t("search")}
              placeholder={t("search")}
              disabled={isLocked}
              onCompositionStart={() => {
                composing.current = true;
                setIsComposing(true);
              }}
              onCompositionEnd={(event) => {
                composing.current = false;
                setIsComposing(false);
                setQuery(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !composing.current && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  const trimmed = query.trim();
                  if (trimmed !== submittedQuery) {
                    resetList();
                    setSubmittedQuery(trimmed);
                  }
                }
              }}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
            />
            {query !== "" && (
              <button
                type="button"
                className={css.searchClear}
                aria-label={t("import.clearSearch")}
                disabled={isLocked}
                onClick={() => {
                  setQuery("");
                  if (submittedQuery !== "") {
                    resetList();
                    setSubmittedQuery("");
                  }
                }}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            )}
          </div>
        )}

        {statusError !== null && statusError.kind === "select-host" && (
          <div role="status" className={css.statusCard}>
            {t("import.selectHost")}
          </div>
        )}

        {statusError !== null && statusError.kind === "unavailable" && (
          <div role="status" className={css.statusCard}>
            {t("import.unavailable")}
          </div>
        )}

        {statusError !== null && statusError.kind === "other" && (
          <div role="alert" className={css.callout} data-tone="error">
            <IconWarningOutlineRegular size={16} className={css.calloutIcon} />
            <span>
              {useProjectRecovery
                ? t("import.loadFailed")
                : t("error", { message: statusError.message })}
            </span>
          </div>
        )}

        {actionError !== null && (
          <div role="alert" className={css.callout} data-tone="error">
            <IconWarningOutlineRegular size={16} className={css.calloutIcon} />
            <span>{actionError}</span>
          </div>
        )}

        {importNotice !== null && (
          <div role="status" className={css.callout} data-tone="success">
            <IconCheckCircleOutlineRegular size={16} className={css.calloutIcon} />
            <span>{importNotice}</span>
          </div>
        )}

        {openRecovery !== null && (
          <section
            ref={recoveryRef}
            className={css.recovery}
            role="region"
            aria-label={t("import.imported")}
            tabIndex={-1}
          >
            <div className={css.recoveryCopy}>
              <strong className={css.recoveryTitle}>{t("import.imported")}</strong>
              <p className={css.recoveryDesc}>{t("import.openFailedProjectHint")}</p>
            </div>
            <div className={css.recoveryPath}>
              <code className={css.recoveryCode} title={openRecovery.candidate.cwd}>
                {openRecovery.candidate.cwd}
              </code>
              <Button
                variant="outline"
                size="sm"
                className={css.recoveryCopyBtn}
                icon={
                  copyFeedback === "copied" ? (
                    <IconCheckOutlineRegular size={14} />
                  ) : (
                    <IconCopyOutlineRegular size={14} />
                  )
                }
                disabled={retryingOpen}
                onClick={() => void handleCopyRecoveryPath(openRecovery.candidate.cwd)}
              >
                {copyFeedback === "copied"
                  ? t("import.pathCopied")
                  : copyFeedback === "failed"
                    ? t("import.pathCopyFailed")
                    : t("import.copyProjectPath")}
              </Button>
            </div>
            <div className={css.recoveryActions}>
              <Button
                variant="primary"
                size="sm"
                icon={<IconRefreshOutlineRegular size={14} />}
                disabled={retryingOpen}
                onClick={() => void retryOpen()}
              >
                {retryingOpen ? t("import.retrying") : t("import.retryOpen")}
              </Button>
            </div>
          </section>
        )}

        {statusError === null && sources !== null && sources.length === 0 && (
          <div className={css.status}>{t("noSources")}</div>
        )}

        {isLoading && (
          <div className={css.status}>
            <StateDot state="ongoing" />
            {t("loading")}
          </div>
        )}

        {statusError === null && openRecovery === null && items !== null && items.length === 0 && (
          <div className={css.empty}>
            <IconSearchOutlineRegular size={22} className={css.emptyIcon} />
            {submittedQuery !== "" ? t("import.noMatches") : t("empty")}
          </div>
        )}

        {statusError === null && openRecovery === null && items !== null && items.length > 0 && (
          <ul className={css.list}>
            {items.map((candidate) => {
              const threadId =
                active !== null
                  ? imported[
                      candidateKey(
                        selectedHostId,
                        active,
                        candidate.nativeSessionId,
                        candidate.sourceKey,
                      )
                    ]
                  : undefined;
              const isRunning = candidate.running === true;
              const isImporting = busy === candidate.nativeSessionId;
              return (
                <li
                  key={candidate.nativeSessionId}
                  className={css.row}
                  data-session-import-id={candidate.nativeSessionId}
                >
                  <div className={css.rowText}>
                    <div className={css.rowTitle}>{candidate.title ?? t("untitled")}</div>
                    <div className={css.rowMeta}>
                      <span className={css.metaItem} title={candidate.cwd}>
                        <IconFolderCloseRegular size={13} className={css.metaIcon} />
                        <span className={css.metaText}>{displayPath(candidate.cwd)}</span>
                      </span>
                      <span
                        className={clsx(css.metaItem, css.metaTime)}
                        title={fullTimestamp(candidate.updatedAt)}
                      >
                        <IconClockOutlineRegular size={13} className={css.metaIcon} />
                        <span>{relativeTime(candidate.updatedAt)}</span>
                      </span>
                      <span
                        className={clsx(css.metaItem, css.metaSessionId)}
                        title={`${t("import.sessionId")}: ${candidate.nativeSessionId}`}
                      >
                        <code>{shortSessionId(candidate.nativeSessionId)}</code>
                      </span>
                    </div>
                  </div>
                  <div className={css.rowAction}>
                    {isRunning && (
                      <span className={css.runningBadge} title={t("import.runningHint")}>
                        {t("import.running")}
                      </span>
                    )}
                    <Button
                      variant={threadId ? "outline" : "primary"}
                      size="sm"
                      className={css.action}
                      disabled={isLocked || isRunning}
                      onClick={() => void choose(candidate)}
                    >
                      {isImporting
                        ? t("importing")
                        : threadId
                          ? t("open")
                          : isDesktop && adapter.openSession
                            ? t("import.importAndOpen")
                            : t("import")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {statusError === null && active !== null && openRecovery === null && (
          <div className={css.footer}>
            <div className={css.pageSize}>
              <span>{t("pageSize")}</span>
              <SelectField
                size="sm"
                side="top"
                align="start"
                className={css.pageSizeSelect}
                menuClassName={css.pageSizeMenu}
                ariaLabel={t("pageSize")}
                value={String(pageSize)}
                disabled={isLocked}
                options={[20, 50, 100].map((size) => ({
                  value: String(size),
                  label: String(size),
                }))}
                onChange={(next) => {
                  resetList();
                  setPageSize(Number(next));
                }}
              />
            </div>
            <div className={css.pager}>
              {items !== null && (
                <span className={css.range}>
                  {t("range", {
                    start: String(total === 0 ? 0 : offset + 1),
                    end: String(offset + items.length),
                    total: String(total),
                  })}
                </span>
              )}
              <Button
                variant="outline"
                size="sm"
                className={css.pageButton}
                aria-label={t("previous")}
                title={t("previous")}
                disabled={isLocked || items === null || offset === 0}
                onClick={() => {
                  setItems(null);
                  setOffset(Math.max(0, offset - pageSize));
                }}
              >
                <IconChevronLeftOutlineRegular size={14} />
              </Button>
              <Button
                variant="outline"
                size="sm"
                className={css.pageButton}
                aria-label={t("next")}
                title={t("next")}
                disabled={isLocked || items === null || offset + pageSize >= total}
                onClick={() => {
                  setItems(null);
                  setOffset(offset + pageSize);
                }}
              >
                <IconChevronRightOutlineRegular size={14} />
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

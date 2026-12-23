/**
 * Compact host & workspace scope filter popover mounted in the sidebar section
 * header whenever at least one remote workspace exists.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, ChevronRight, Filter, Plus, Settings } from "lucide-react";
import {
  Checkbox,
  MenuSurface,
  SlidingListHighlight,
  SlidingTabs,
  type SlidingTabOption,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
  usePhoneSidebar,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import {
  countSelectedWorkspacesForHost,
  deriveAvailableHosts,
  hasRemoteWorkspaces,
  isHostScopeFiltered,
  isRemoteFallbackWorkspace,
  reconcileHostScopeFilter,
  reorderHostScopeHosts,
  resetHostWorkspaceFilters,
  selectHostScope,
  setHostSelectedWorkspaceIds,
  setHostWorkspaceScopeMode,
  toggleHostWorkspaceSelection,
  type HostScopeFilterState,
  type HostSummary,
} from "./host-scope-filter.ts";
import { HostScopeSortableList, HostScopeSortableRow } from "./HostScopeSortableList.tsx";
import css from "./HostScopeFilter.module.css";

const ADD_REMOTE_WORKSPACE_EVENT = "codexhost:open-add-remote-workspace";
const OPEN_REMOTE_PEERS_SETTINGS_EVENT = "codexhost:open-remote-peers-settings";
const SCROLL_FADE_CAP_PX = 20;
const POPOVER_EXIT_MS = 140;

type Translate = WorkspaceBrowserProps["t"];

export interface HostScopeFilterProps {
  workspaces: readonly WorkspaceView[];
  state: HostScopeFilterState;
  onChange: (next: HostScopeFilterState) => void;
  t: Translate;
}

function hostDisplayLabel(host: HostSummary, t: Translate): string {
  if (host.key === "local") return t("host.local");
  return host.displayName || host.hostId || host.key;
}

function hostStatusLabel(state: string | undefined, t: Translate): string {
  if (state === "connected") return t("host.connected");
  if (state === "connecting") return t("host.connecting");
  return t("host.disconnected");
}

function HostScopeWorkspacesEditor({
  host,
  state,
  onChange,
  t,
}: {
  host: HostSummary;
  state: HostScopeFilterState;
  onChange: (next: HostScopeFilterState) => void;
  t: Translate;
}) {
  const scope = state.perHost[host.key];
  const mode: "all" | "selected" = scope?.mode === "selected" ? "selected" : "all";
  const selectedIds = useMemo(
    () => new Set(scope?.mode === "selected" ? scope.workspaceIds : []),
    [scope],
  );
  const allHostWorkspaceIds = useMemo(
    () => host.workspaces.map((workspace) => workspace.workspaceId),
    [host.workspaces],
  );
  const scopeOptions = useMemo<SlidingTabOption<"all" | "selected">[]>(
    () => [
      { value: "all", label: t("hostScope.scope.allSessions") },
      { value: "selected", label: t("hostScope.scope.selectedWorkspaces") },
    ],
    [t],
  );
  const selectedCount = countSelectedWorkspacesForHost(host, scope);
  const hostName = hostDisplayLabel(host, t);

  return (
    <div className={css.scopeEditor}>
      <SlidingTabs
        className={css.scopeTabs}
        options={scopeOptions}
        value={mode}
        onChange={(nextMode) => {
          onChange(setHostWorkspaceScopeMode(state, host.key, nextMode, allHostWorkspaceIds));
        }}
        variant="tray"
        size="sm"
        kind="tabs"
        fullWidth
        aria-label={t("hostScope.scope.label")}
      />

      {mode === "selected" && (
        <div className={css.workspacePicker}>
          <div className={css.workspacePickerBar}>
            <span className={css.workspacePickerCount}>
              {t("hostScope.selectedCount", {
                selected: selectedCount,
                total: host.workspaceCount,
              })}
            </span>
            <span className={css.workspacePickerActions}>
              <button
                type="button"
                className={css.miniLink}
                disabled={host.workspaces.length === 0 || selectedCount === host.workspaces.length}
                onClick={() => {
                  onChange(setHostSelectedWorkspaceIds(state, host.key, allHostWorkspaceIds));
                }}
              >
                {t("hostScope.selectAll")}
              </button>
              <button
                type="button"
                className={css.miniLink}
                disabled={selectedCount === 0}
                onClick={() => {
                  onChange(setHostSelectedWorkspaceIds(state, host.key, []));
                }}
              >
                {t("hostScope.clear")}
              </button>
            </span>
          </div>
          {host.workspaces.length === 0 ? (
            <div className={css.noWorkspaces}>{t("hostScope.noHostWorkspaces")}</div>
          ) : (
            <div className={css.workspaceList}>
              {host.workspaces.map((workspace) => {
                const checked = selectedIds.has(workspace.workspaceId);
                const isFallback = isRemoteFallbackWorkspace(workspace);
                const label = isFallback ? t("group.remoteOtherSessions") : workspace.title;
                return (
                  <Checkbox
                    key={workspace.workspaceId}
                    className={css.workspaceOption}
                    size="sm"
                    truncate
                    checked={checked}
                    label={label}
                    title={isFallback ? `${hostName} · ${label}` : workspace.path || label}
                    onChange={() => {
                      onChange(
                        toggleHostWorkspaceSelection(
                          state,
                          host.key,
                          workspace.workspaceId,
                          allHostWorkspaceIds,
                        ),
                      );
                    }}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function FilterFunnelIcon() {
  return <Filter size={13} strokeWidth={1.7} aria-hidden="true" />;
}

export function HostScopeTabBar({ workspaces, state, onChange, t }: HostScopeFilterProps) {
  const hasRemote = useMemo(() => hasRemoteWorkspaces(workspaces), [workspaces]);
  const hosts = useMemo(
    () => deriveAvailableHosts(workspaces, state.hostOrder),
    [workspaces, state.hostOrder],
  );
  const effective = useMemo(() => reconcileHostScopeFilter(state, workspaces), [state, workspaces]);
  const tabOptions = useMemo<SlidingTabOption[]>(
    () => [
      { value: "all", label: t("hostScope.allShort") },
      ...hosts.map((host) => {
        const label = hostDisplayLabel(host, t);
        const title =
          host.hostId !== undefined ? `${label} · ${hostStatusLabel(host.state, t)}` : label;
        return {
          value: host.key,
          label,
          title,
          ...(host.hostId !== undefined
            ? {
                icon: (
                  <span
                    className={css.tabDot}
                    data-state={host.state ?? "disconnected"}
                    data-color={resolveRemotePeerColor(host.hostId, host.color)}
                    aria-hidden="true"
                  />
                ),
              }
            : {}),
        };
      }),
    ],
    [hosts, t],
  );

  if (!hasRemote) return null;

  return (
    <div className={css.tabBarRow}>
      <SlidingTabs
        className={css.tabBar}
        options={tabOptions}
        value={effective.selectedHost}
        onChange={(nextHost) => {
          onChange(selectHostScope(effective, nextHost));
        }}
        variant="ghost"
        size="sm"
        kind="tabs"
        itemMaxWidth={136}
        aria-label={t("hostScope.host.label")}
      />
      <span className={css.tabTrailing}>
        <HostScopeFilter
          workspaces={workspaces}
          state={state}
          onChange={onChange}
          t={t}
          variant="icon"
        />
      </span>
    </div>
  );
}

export function HostScopeFilter({
  workspaces,
  state,
  onChange,
  t,
  variant = "pill",
}: HostScopeFilterProps & { variant?: "pill" | "icon" }) {
  const [open, setOpen] = useState(false);
  const { mounted: popoverMounted, leaving: popoverLeaving } = usePresenceExit(
    open,
    POPOVER_EXIT_MS,
  );
  const [expandedHostKey, setExpandedHostKey] = useState<string | null>(null);
  const [draggingHost, setDraggingHost] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const lastPositionRef = useRef<CSSProperties | null>(null);
  const dialogId = useId();
  const phoneSidebar = usePhoneSidebar();

  const hasRemote = useMemo(() => hasRemoteWorkspaces(workspaces), [workspaces]);
  const hosts = useMemo(
    () => deriveAvailableHosts(workspaces, state.hostOrder),
    [workspaces, state.hostOrder],
  );
  const hostKeys = useMemo(() => hosts.map((host) => host.key), [hosts]);
  const effective = useMemo(() => reconcileHostScopeFilter(state, workspaces), [state, workspaces]);
  const filtered = useMemo(
    () => isHostScopeFiltered(effective, workspaces),
    [effective, workspaces],
  );

  const selectedHostSummary = useMemo(
    () =>
      effective.selectedHost === "all"
        ? undefined
        : hosts.find((host) => host.key === effective.selectedHost),
    [effective.selectedHost, hosts],
  );

  const position = useAnchoredPosition({
    open,
    anchorRef: triggerRef,
    panelRef,
    side: "bottom",
    align: "end",
    gap: 4,
    margin: 12,
  });
  if (position !== null) lastPositionRef.current = position;
  const effectivePosition = popoverLeaving ? lastPositionRef.current : position;

  // Cap popover height to the viewport space below the trigger so expanding
  // an inline workspace picker scrolls internally instead of pushing the whole
  // popover upward and shifting rows under the pointer.
  const popoverStyle = (() => {
    const base = effectivePosition ?? { visibility: "hidden" as const, left: 0, top: 0 };
    if (!popoverMounted || typeof window === "undefined") return base;
    const anchorRect = triggerRef.current?.getBoundingClientRect();
    if (!anchorRect) return base;
    const availableBelow = Math.floor(window.innerHeight - (anchorRect.bottom + 4) - 12);
    if (availableBelow < 200) return base;
    return { ...base, maxHeight: `${availableBelow}px` };
  })();

  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef);

  const updateScrollFades = useCallback(() => {
    const el = scrollAreaRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max <= 1) {
      el.style.setProperty("--ch-scope-fade-t", "0px");
      el.style.setProperty("--ch-scope-fade-b", "0px");
      return;
    }
    el.style.setProperty("--ch-scope-fade-t", `${Math.min(el.scrollTop, SCROLL_FADE_CAP_PX)}px`);
    el.style.setProperty(
      "--ch-scope-fade-b",
      `${Math.min(Math.max(max - el.scrollTop, 0), SCROLL_FADE_CAP_PX)}px`,
    );
  }, []);

  useLayoutEffect(() => {
    if (!popoverMounted) {
      setDraggingHost(false);
      setExpandedHostKey(null);
      lastPositionRef.current = null;
      return;
    }
    if (!open) return;
    const el = scrollAreaRef.current;
    if (!el) return;
    updateScrollFades();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(updateScrollFades);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => {
      ro.disconnect();
    };
  }, [popoverMounted, open, hosts.length, expandedHostKey, effective.perHost, updateScrollFades]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!hasRemote) return null;

  const triggerLabel = (() => {
    if (!filtered) return t("hostScope.allShort");
    if (selectedHostSummary !== undefined) {
      const base = hostDisplayLabel(selectedHostSummary, t);
      const scope = effective.perHost[selectedHostSummary.key];
      if (scope?.mode === "selected") {
        const count = countSelectedWorkspacesForHost(selectedHostSummary, scope);
        return `${base} · ${count}`;
      }
      return base;
    }
    return t("hostScope.filtered");
  })();

  const selectedOnlineRemoteHost =
    selectedHostSummary?.hostId !== undefined && selectedHostSummary.state === "connected"
      ? selectedHostSummary
      : undefined;

  const handleOpenAddRemoteWorkspace = (): void => {
    if (selectedOnlineRemoteHost?.hostId === undefined) return;
    setOpen(false);
    phoneSidebar?.close();
    const peerHostId = selectedOnlineRemoteHost.hostId.startsWith("remote-peer:")
      ? selectedOnlineRemoteHost.hostId
      : undefined;
    window.dispatchEvent(
      new CustomEvent(ADD_REMOTE_WORKSPACE_EVENT, {
        cancelable: true,
        detail:
          peerHostId !== undefined
            ? { hostId: peerHostId, preferRemote: true }
            : { preferRemote: true },
      }),
    );
  };

  const handleOpenRemotePeersSettings = (): void => {
    setOpen(false);
    window.dispatchEvent(new CustomEvent(OPEN_REMOTE_PEERS_SETTINGS_EVENT));
  };

  const handleDraggingChange = (dragging: boolean): void => {
    setDraggingHost(dragging);
    if (dragging) setExpandedHostKey(null);
  };

  const totalWorkspaceCount = workspaces.length;
  const hasWorkspaceSubsetFilter = hosts.some(
    (host) => effective.perHost[host.key]?.mode === "selected",
  );

  return (
    <span ref={rootRef} className={css.anchorRoot}>
      {variant === "icon" ? (
        <button
          ref={triggerRef}
          type="button"
          className={clsx(
            css.iconTrigger,
            hasWorkspaceSubsetFilter && css.iconTriggerActive,
            open && css.iconTriggerOpen,
          )}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? dialogId : undefined}
          aria-label={t("hostScope.trigger.aria", { current: triggerLabel })}
          title={t("hostScope.trigger.aria", { current: triggerLabel })}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((prev) => !prev);
          }}
        >
          <FilterFunnelIcon />
          {hasWorkspaceSubsetFilter && <span className={css.iconTriggerPip} aria-hidden="true" />}
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={clsx(css.trigger, filtered && css.triggerActive, open && css.triggerOpen)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? dialogId : undefined}
          aria-label={t("hostScope.trigger.aria", { current: triggerLabel })}
          title={t("hostScope.trigger.aria", { current: triggerLabel })}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((prev) => !prev);
          }}
        >
          {selectedHostSummary?.hostId !== undefined && (
            <span
              className={css.dot}
              data-state={selectedHostSummary.state ?? "disconnected"}
              data-color={resolveRemotePeerColor(
                selectedHostSummary.hostId,
                selectedHostSummary.color,
              )}
              aria-hidden="true"
            />
          )}
          <span className={css.triggerLabel}>{triggerLabel}</span>
          <ChevronDown
            size={12}
            strokeWidth={1.7}
            className={css.triggerChevron}
            aria-hidden="true"
          />
        </button>
      )}

      {popoverMounted &&
        createPortal(
          <MenuSurface
            ref={panelRef}
            id={dialogId}
            role="dialog"
            aria-label={t("hostScope.popover.aria")}
            className={css.popover}
            animateSide={effectivePosition !== null ? "bottom" : undefined}
            animateAlign="end"
            leaving={popoverLeaving}
            style={popoverStyle}
            onClick={(event) => {
              event.stopPropagation();
            }}
          >
            <div ref={scrollAreaRef} className={css.scrollArea} onScroll={updateScrollFades}>
              <div className={css.section}>
                <div className={css.sectionTitleRow}>
                  <span className={css.sectionTitle}>{t("hostScope.host.label")}</span>
                  {hasWorkspaceSubsetFilter && (
                    <button
                      type="button"
                      className={css.resetLink}
                      title={t("hostScope.resetWorkspaces.title")}
                      onClick={() => {
                        onChange(resetHostWorkspaceFilters(effective));
                      }}
                    >
                      {t("hostScope.resetWorkspaces")}
                    </button>
                  )}
                </div>

                <SlidingListHighlight
                  className={css.hostList}
                  disabled={draggingHost}
                  role="radiogroup"
                  aria-label={t("hostScope.host.label")}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={effective.selectedHost === "all"}
                    data-slide-item=""
                    title={`${t("hostScope.allHosts")} · ${t("hostScope.workspaceCountTooltip", { count: totalWorkspaceCount })}`}
                    className={clsx(
                      css.hostRow,
                      css.hostRowPinned,
                      effective.selectedHost === "all" && css.hostRowSelected,
                    )}
                    onClick={(event) => {
                      onChange(selectHostScope(effective, "all"));
                      setOpen(false);
                      if (event.detail === 0) triggerRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <span className={css.hostName}>{t("hostScope.allHosts")}</span>
                    <span className={css.checkSlot}>
                      {effective.selectedHost === "all" && (
                        <Check size={14} strokeWidth={1.7} aria-hidden="true" />
                      )}
                    </span>
                  </button>

                  <HostScopeSortableList
                    ids={hostKeys}
                    onDraggingChange={handleDraggingChange}
                    onReorder={(nextKeys) => {
                      onChange(reorderHostScopeHosts(effective, nextKeys));
                    }}
                  >
                    {hosts.map((host) => {
                      const selected = effective.selectedHost === host.key;
                      const expanded = expandedHostKey === host.key;
                      const scope = effective.perHost[host.key];
                      const isSubset = scope?.mode === "selected";
                      const shownCount = countSelectedWorkspacesForHost(host, scope);
                      const label = hostDisplayLabel(host, t);
                      const isRemote = host.hostId !== undefined;
                      const isOffline =
                        isRemote && host.state !== "connected" && host.state !== "connecting";
                      const isConnecting = isRemote && host.state === "connecting";
                      const countTooltip = t("hostScope.workspaceCountTooltip", {
                        count: host.workspaceCount,
                      });
                      const title = isRemote
                        ? `${label} · ${hostStatusLabel(host.state, t)} · ${countTooltip}`
                        : `${label} · ${countTooltip}`;
                      const expandTitle = isSubset
                        ? `${t("hostScope.filterWorkspaces", { host: label })} (${t("hostScope.selectedCount", { selected: shownCount, total: host.workspaceCount })})`
                        : t("hostScope.filterWorkspaces", { host: label });

                      return (
                        <HostScopeSortableRow
                          key={host.key}
                          id={host.key}
                          handleLabel={t("hostScope.reorderHost", { host: label })}
                          expandedContent={
                            expanded ? (
                              <div className={css.inlineScopeEditor}>
                                <HostScopeWorkspacesEditor
                                  host={host}
                                  state={effective}
                                  onChange={onChange}
                                  t={t}
                                />
                              </div>
                            ) : undefined
                          }
                        >
                          <button
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            data-offline={isOffline || undefined}
                            className={clsx(
                              css.hostRow,
                              css.hostRowSortable,
                              selected && css.hostRowSelected,
                            )}
                            title={title}
                            onClick={(event) => {
                              onChange(selectHostScope(effective, host.key));
                              setOpen(false);
                              if (event.detail === 0) {
                                triggerRef.current?.focus({ preventScroll: true });
                              }
                            }}
                          >
                            {isRemote && (
                              <span
                                className={css.dot}
                                data-state={host.state ?? "disconnected"}
                                data-color={resolveRemotePeerColor(host.hostId!, host.color)}
                                aria-hidden="true"
                              />
                            )}
                            <span className={css.hostName}>{label}</span>
                            {isOffline && (
                              <span className={css.hostStatusTag}>{t("host.offline")}</span>
                            )}
                            {isConnecting && (
                              <span className={css.hostStatusTag}>{t("host.connecting")}</span>
                            )}
                            <span className={css.checkSlot}>
                              {selected && <Check size={14} strokeWidth={1.7} aria-hidden="true" />}
                            </span>
                          </button>

                          <button
                            type="button"
                            className={clsx(
                              css.expandTrigger,
                              isSubset && css.expandTriggerFiltered,
                              expanded && css.expandTriggerOpen,
                            )}
                            aria-expanded={expanded}
                            aria-label={expandTitle}
                            title={expandTitle}
                            onClick={(event) => {
                              event.stopPropagation();
                              setExpandedHostKey((current) =>
                                current === host.key ? null : host.key,
                              );
                            }}
                          >
                            {isSubset && (
                              <span className={css.expandCountBadge}>
                                {`${shownCount}/${host.workspaceCount}`}
                              </span>
                            )}
                            <ChevronRight
                              size={12}
                              strokeWidth={1.7}
                              className={clsx(css.expandChevron, expanded && css.expandChevronOpen)}
                              aria-hidden="true"
                            />
                          </button>
                        </HostScopeSortableRow>
                      );
                    })}
                  </HostScopeSortableList>
                </SlidingListHighlight>
              </div>
            </div>

            <div className={css.footer}>
              <SlidingListHighlight className={css.footerList}>
                {selectedOnlineRemoteHost !== undefined && (
                  <button
                    type="button"
                    data-slide-item=""
                    className={css.footerAction}
                    onClick={handleOpenAddRemoteWorkspace}
                  >
                    <Plus
                      size={14}
                      strokeWidth={1.7}
                      className={css.footerIcon}
                      aria-hidden="true"
                    />
                    <span className={css.footerActionLabel}>
                      {t("hostScope.action.addWorkspaceOnHost", {
                        host: hostDisplayLabel(selectedOnlineRemoteHost, t),
                      })}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  data-slide-item=""
                  className={css.footerAction}
                  onClick={handleOpenRemotePeersSettings}
                >
                  <Settings
                    size={14}
                    strokeWidth={1.7}
                    className={css.footerIcon}
                    aria-hidden="true"
                  />
                  <span className={css.footerActionLabel}>
                    {t("hostScope.action.manageRemoteHosts")}
                  </span>
                </button>
              </SlidingListHighlight>
            </div>
          </MenuSurface>,
          document.body,
        )}
    </span>
  );
}

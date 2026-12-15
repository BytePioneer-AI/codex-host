/**
 * Sidebar shell: column geometry and global panel navigation.
 * Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. The bottom-pinned
 * settings control only fades. The workspace/session browsing region between
 * global panel rows and the foot is the `sidebar.workspaces` registrant's,
 * and the foot holds `sidebar.settings` plus `sidebar.footer.action`; the shell
 * hands them the wide flag (plus an expand request callback for the browser).
 *
 * The column also owns whether the scroll regions nested in it draw a
 * scrollbar at all: the shell tracks the pointer and rebinds ui-theme's
 * scrollbar indirection away while it is elsewhere, so a list the user is not
 * pointing at carries no bar.
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  IconNewChatOutlineMedium,
  IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular,
  isDarwinDesktop,
  ShortcutKeys,
  Tooltip,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { InjectFace, PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {
  SidebarPanelMetadata,
  SidebarRootComponentProps,
  SidebarRootInjected,
  SidebarSectionOwnerProps,
} from "./contract/slots.ts";
import {
  NavigationVisibilityContextMenu,
  SidebarPeekContextMenu,
} from "./NavigationVisibility.tsx";
import css from "./SidebarRoot.module.css";

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150;

/** Persisted expand/collapse preference for secondary navigation rows below New Session. */
const PANEL_GROUP_STORAGE_KEY = "codexhost.sidebar.panelsExpanded";

function readPanelsExpanded(): boolean {
  try {
    return window.localStorage.getItem(PANEL_GROUP_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

/**
 * How long the column's scrollbars stay drawn after the pointer leaves it.
 * The bar is a pointer affordance here, and hiding it on the leave event
 * itself makes it blink out while the pointer is only crossing the column's
 * edge — on the way to the conversation, or around a portalled menu.
 */
const SCROLLBAR_LINGER_MS = 2000;

/** Format complete-build metadata for the local brand badge. */
function localBuildVersion(): string | undefined {
  const version = process.env.DSH_CLIENT_VERSION;
  if (version === undefined) return undefined;
  const commit = process.env.DSH_CLIENT_COMMIT_HASH;
  return (
    version +
    (commit === undefined ? "" : `-${commit}`) +
    (process.env.DSH_CLIENT_GIT_DIRTY === "true" ? "-dirty" : "")
  );
}

type PanelRowProps = Pick<SidebarPanelMetadata, "id" | "label"> &
  Pick<SidebarSectionOwnerProps, "wide"> &
  Pick<PropsRuntime<"sidebar">, "usePanelInfo"> &
  Pick<InjectFace<SidebarRootInjected>, "selectPanel"> &
  PropsRenderSlots<"sidebar.panellist">;

function PanelNavigationRow({
  entryId,
  label,
  wide,
  active,
  icon,
  onClick,
}: {
  entryId: string;
  label: string;
  wide: boolean;
  active?: boolean;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <Tooltip label={label} delayMs={500} disabled={wide}>
      <button
        type="button"
        className={clsx(css.panelRow, active && css.panelActive)}
        data-sidebar-entry={entryId}
        aria-label={label}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
      >
        <span className={css.panelGlyph} aria-hidden="true">
          {icon}
        </span>
        {wide && <span className={clsx(css.panelTitle, css.wide)}>{label}</span>}
      </button>
    </Tooltip>
  );
}

/** Each panel row subscribes only to its own selection state. */
function PanelRow({ id, label, wide, usePanelInfo, selectPanel, renderSlot }: PanelRowProps) {
  const active = usePanelInfo((info) => info.activePanelId === id);
  return (
    <PanelNavigationRow
      entryId={id}
      label={label}
      wide={wide}
      active={active}
      icon={renderSlot("sidebar.panellist", { size: wide ? 16 : 18, active }, { only: id })}
      onClick={() => selectPanel(id)}
    />
  );
}

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  peeking = false,
  width,
  startSession,
  toggleSidebar,
  selectPanel,
  toggleHiddenEntry,
  toggleSidebarPeek,
  usePanels,
  usePrimaryActions,
  useHiddenEntries,
  useSidebarPeekEnabled,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
}: SidebarRootComponentProps) {
  const panels = usePanels((snapshot) => snapshot);
  const primaryActions = usePrimaryActions((snapshot) => snapshot);
  const hiddenEntries = useHiddenEntries((snapshot) => snapshot);
  const sidebarPeekEnabled = useSidebarPeekEnabled((enabled) => enabled);
  const navigationEntries = [...panels, ...primaryActions];
  const visiblePanels = panels.filter(({ id }) => !hiddenEntries.has(id));
  const visiblePrimaryActions = primaryActions.filter(({ id }) => !hiddenEntries.has(id));
  const hasVisibleNavEntries = visiblePanels.length > 0 || visiblePrimaryActions.length > 0;
  const phoneSidebar = usePhoneSidebar();
  const [contextMenuPoint, setContextMenuPoint] = useState<DOMRect | null>(null);
  const [toggleMenuPoint, setToggleMenuPoint] = useState<DOMRect | null>(null);
  const closeContextMenu = useCallback((): void => {
    setContextMenuPoint(null);
  }, []);
  const closeToggleMenu = useCallback((): void => {
    setToggleMenuPoint(null);
  }, []);
  const handleNavContextMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    if (phoneSidebar !== null) return;
    event.preventDefault();
    setToggleMenuPoint(null);
    setContextMenuPoint(new DOMRect(event.clientX, event.clientY, 0, 0));
  };
  const handleToggleContextMenu = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (phoneSidebar !== null) return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenuPoint(null);
    setToggleMenuPoint(new DOMRect(event.clientX, event.clientY, 0, 0));
  };
  useEffect(() => {
    if (phoneSidebar !== null && (contextMenuPoint !== null || toggleMenuPoint !== null)) {
      setContextMenuPoint(null);
      setToggleMenuPoint(null);
    }
  }, [phoneSidebar, contextMenuPoint, toggleMenuPoint]);
  const shortcut = useShortcuts((rows) => rows.find((row) => row.id === "sidebar.left.toggle"));
  const newShortcut = useShortcuts((rows) => rows.find((row) => row.id === "session.new"));
  const toggleLabel = collapsed ? t("toggle.open") : t("toggle.collapse");
  // Wide content stays mounted while the collapse animates (fading via
  // .collapsed .wide), unmounts at settle, and remounts right away on expand.
  // Hover Peek renders wide immediately while collapsed and returns straight to
  // the settled rail when peek closes (skipping the regular collapse crossfade).
  const effectiveCollapsed = collapsed && !peeking;
  const wasPeeking = useRef(peeking);
  const [settled, setSettled] = useState(effectiveCollapsed);
  const [panelsExpanded, setPanelsExpanded] = useState<boolean>(() => readPanelsExpanded());
  const togglePanelsExpanded = (): void => {
    setPanelsExpanded((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(PANEL_GROUP_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors in restricted environments.
      }
      return next;
    });
  };
  useEffect(() => {
    const exitingPeek = wasPeeking.current && !peeking && collapsed;
    wasPeeking.current = peeking;
    if (!effectiveCollapsed) {
      setSettled(false);
      return;
    }
    if (exitingPeek) {
      setSettled(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setSettled(true);
    }, COLLAPSE_SETTLE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [collapsed, effectiveCollapsed, peeking]);
  const windowsTitlebar = document.documentElement.hasAttribute("data-windows-titlebar");
  const wide = peeking
    ? true
    : windowsTitlebar
      ? !effectiveCollapsed
      : !effectiveCollapsed || !settled;
  // The Windows caption menus occupy the strip to the right of these controls
  // (that is what --dsh-windows-menu-start reserves), so a right-side bubble
  // lands under their text. Below the caption is the only clear side.
  const captionTooltipSide = windowsTitlebar ? "bottom" : "right";
  // Freeze the content at its expanded width while it fades out (effectiveCollapsed
  // && wide): the sliding column then clips it instead of reflowing it. The
  // rail layout (.collapsed styles) only applies once the fade settles.
  const lastWideWidth = useRef(width);
  if (!effectiveCollapsed) lastWideWidth.current = width;

  // Rail-in only crossfades a live collapse: a refresh straight into the
  // collapsed state (or exiting Hover Peek) renders the rail statically.
  const everWide = useRef(!collapsed);
  if (!collapsed) everWide.current = true;
  if (peeking) everWide.current = false;

  // Scrollbars in the column follow the pointer (.quietBars rebinds them
  // away): drawn while it is inside, and for SCROLLBAR_LINGER_MS after it
  // leaves. A pointer that returns within that window cancels the pending
  // hide rather than restarting from a hidden bar.
  const column = useRef<HTMLDivElement>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const lingerTimer = useRef<number | undefined>(undefined);
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return;
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined;
      setPointerInside(false);
    }, SCROLLBAR_LINGER_MS);
  };
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current);
    lingerTimer.current = undefined;
  };
  // Leaving is decided by the column's BOX, not by DOM containment, and only
  // while the bars are drawn. ui-settings renders its full-viewport panel as a
  // fixed-position DESCENDANT of this column, so a pointer moved onto that
  // panel — or onto the conversation once it closes — fires no `pointerleave`
  // here, and the bars would stay drawn over a column nobody is pointing at.
  // The element's own leave stays as the one signal geometry cannot give: a
  // pointer that leaves the window emits no further moves.
  useEffect(() => {
    if (!pointerInside) return;
    const onMove = (event: PointerEvent): void => {
      const rect = column.current?.getBoundingClientRect();
      /* v8 ignore next -- the listener only exists while the column is mounted and revealed. */
      if (rect === undefined) return;
      const inside =
        event.clientX >= rect.left &&
        event.clientX < rect.right &&
        event.clientY >= rect.top &&
        event.clientY < rect.bottom;
      if (inside) cancelLinger();
      else armLinger();
    };
    document.addEventListener("pointermove", onMove);
    return () => {
      document.removeEventListener("pointermove", onMove);
      cancelLinger();
    };
  }, [pointerInside]);

  const navRef = useRef<HTMLElement>(null);
  const navGlideRef = useRef<HTMLDivElement>(null);
  const navGlideActive = useRef(false);
  const navGlideTarget = useRef<HTMLElement | null>(null);

  const hideNavGlide = useCallback((): void => {
    navGlideTarget.current = null;
    navGlideActive.current = false;
    const nav = navRef.current;
    const pill = navGlideRef.current;
    if (nav !== null) delete nav.dataset.glideActive;
    if (pill !== null) {
      delete pill.dataset.visible;
      delete pill.dataset.instant;
    }
  }, []);

  const moveNavGlide = useCallback(
    (target: HTMLElement | null): void => {
      const nav = navRef.current;
      const pill = navGlideRef.current;
      if (nav === null || pill === null || target === null || !nav.contains(target)) {
        hideNavGlide();
        return;
      }
      if (navGlideTarget.current === target && navGlideActive.current) return;
      navGlideTarget.current = target;
      const x = target.offsetLeft;
      const y = target.offsetTop;
      const w = target.offsetWidth;
      const h = target.offsetHeight;
      if (w === 0 || h === 0) {
        hideNavGlide();
        return;
      }
      const applyGeometry = (): void => {
        pill.style.setProperty("--nav-glide-x", `${x}px`);
        pill.style.setProperty("--nav-glide-y", `${y}px`);
        pill.style.setProperty("--nav-glide-w", `${w}px`);
        pill.style.setProperty("--nav-glide-h", `${h}px`);
      };
      if (!navGlideActive.current) {
        pill.dataset.instant = "true";
        applyGeometry();
        void pill.offsetWidth;
        delete pill.dataset.instant;
        navGlideActive.current = true;
      } else {
        applyGeometry();
      }
      nav.dataset.glideActive = "true";
      pill.dataset.visible = "true";
    },
    [hideNavGlide],
  );

  const handleNavPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>): void => {
      if (event.pointerType !== "mouse" || event.buttons !== 0) return;
      const el = event.target instanceof Element ? event.target : null;
      const entry = el?.closest<HTMLElement>("[data-sidebar-entry]") ?? null;
      if (entry === null) {
        hideNavGlide();
        return;
      }
      moveNavGlide(entry);
    },
    [hideNavGlide, moveNavGlide],
  );

  const handleNavFocus = useCallback(
    (event: ReactFocusEvent<HTMLElement>): void => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const entry = target?.closest<HTMLElement>("[data-sidebar-entry]") ?? null;
      if (entry === null) return;
      let focusVisible = false;
      try {
        focusVisible = entry.matches(":focus-visible");
      } catch {
        focusVisible = true;
      }
      if (focusVisible) moveNavGlide(entry);
    },
    [moveNavGlide],
  );

  const handleNavBlur = useCallback(
    (event: ReactFocusEvent<HTMLElement>): void => {
      const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (next !== null && navRef.current?.contains(next)) return;
      hideNavGlide();
    },
    [hideNavGlide],
  );

  useEffect(() => {
    hideNavGlide();
  }, [wide, panelsExpanded, visiblePanels.length, visiblePrimaryActions.length, hideNavGlide]);

  const buildVersion = localBuildVersion();

  const darwinDesktop = isDarwinDesktop();
  // Expanded keeps the panel toggle at 16px; collapsed rail uses 18px to match the rail icons.
  const toggle = (
    <Tooltip
      label={toggleLabel}
      shortcutKeys={shortcut?.keys}
      delayMs={500}
      side={captionTooltipSide}
    >
      <button
        type="button"
        className={clsx(css.iconButton, css.toggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => {
          toggleSidebar();
        }}
        onContextMenu={handleToggleContextMenu}
      >
        <IconPanelLeftOutlineRegular
          className={css.panelIcon}
          size={wide || windowsTitlebar ? 16 : 18}
        />
        {!wide && renderSlot("sidebar.toggle.badge", {})}
      </button>
    </Tooltip>
  );

  return (
    <div
      ref={column}
      className={clsx(
        css.root,
        !wide && css.collapsed,
        !wide && everWide.current && css.railIn,
        effectiveCollapsed && wide && css.fading,
        !pointerInside && css.quietBars,
      )}
      style={wide ? { width: effectiveCollapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger();
        setPointerInside(true);
      }}
      onPointerLeave={() => {
        armLinger();
      }}
      data-sidebar-peeking={peeking ? "true" : undefined}
      data-cx-region="sidebar"
    >
      {/* macOS hiddenInset titlebar: the strip shares the row with the
          traffic lights and keeps the toggle at the sidebar's top-right. */}
      {darwinDesktop && (
        <div className={css.topStrip} data-window-drag>
          {toggle}
        </div>
      )}
      <div className={css.logoRow} data-window-drag>
        {/* Expanded, the brand doubles as a New Session shortcut — except on
            macOS, where it stays part of the logo row's window-drag surface
            (a button would subtract itself through the global no-drag rule);
            the collapsed rail's logo is the expand toggle below instead. */}
        {wide &&
          (() => {
            const identity = (
              <span className={css.brandIdentity} aria-hidden="true">
                <span className={css.brandName}>
                  {renderSlot(
                    "sidebar.brand.name",
                    {},
                    {
                      fallback:
                        buildVersion === undefined ? (
                          <span className={css.fallbackBrandName}>{t("brand.localBuild")}</span>
                        ) : (
                          <span className={css.localBuildBrand}>
                            <span className={css.localBuildTitle}>{t("brand.localBuild")}</span>
                            <span className={css.buildVersion}>{buildVersion}</span>
                          </span>
                        ),
                    },
                  )}
                </span>
              </span>
            );
            return darwinDesktop ? (
              <span className={clsx(css.brand, css.wide)}>{identity}</span>
            ) : (
              <button
                type="button"
                className={clsx(css.brand, css.wide)}
                aria-label={t("session.new.label")}
                aria-keyshortcuts={newShortcut?.aria}
                onClick={() => {
                  phoneSidebar?.close();
                  startSession();
                }}
              >
                {identity}
              </button>
            );
          })()}
        {!darwinDesktop && toggle}
      </div>

      {/* The label fades before the hover/focus shortcut, including on translucent backgrounds. */}
      <div
        className={clsx(
          css.newSessionRow,
          wide && (!panelsExpanded || !hasVisibleNavEntries) && css.newSessionRowCompact,
        )}
        onContextMenu={handleNavContextMenu}
      >
        <Tooltip
          label={t("session.new.label")}
          shortcutKeys={newShortcut?.keys}
          delayMs={500}
          side={captionTooltipSide}
          disabled={wide}
        >
          <button
            type="button"
            className={css.newSession}
            aria-label={t("session.new.label")}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={() => {
              phoneSidebar?.close();
              startSession();
            }}
          >
            <span className={css.newSessionLabelMask}>
              <span className={css.newSessionContent}>
                {wide ? (
                  <IconNewChatOutlineMedium size={18} />
                ) : (
                  <IconNewChatOutlineRegular size={windowsTitlebar ? 16 : 18} />
                )}
                {wide && (
                  <span className={clsx(css.newSessionLabel, css.wide)}>{t("session.new")}</span>
                )}
              </span>
            </span>
            {wide && newShortcut !== undefined && newShortcut.keys.length > 0 && (
              <span className={css.newSessionShortcut} aria-hidden="true">
                <ShortcutKeys keys={newShortcut.keys} />
              </span>
            )}
          </button>
        </Tooltip>
        {wide && (
          <Tooltip label={t("panels.label")} delayMs={350} side="right">
            <button
              type="button"
              className={css.panelToggleBtn}
              aria-label={t("panels.label")}
              aria-expanded={panelsExpanded}
              onClick={togglePanelsExpanded}
            >
              <svg
                className={clsx(
                  css.panelToggleChevron,
                  panelsExpanded && css.panelToggleChevronOpen,
                )}
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M3.75 5.5L7 8.75L10.25 5.5"
                  stroke="currentColor"
                  strokeWidth="1.45"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </Tooltip>
        )}
      </div>

      {hasVisibleNavEntries &&
        (wide ? (
          <div
            className={css.panelCollapse}
            data-open={panelsExpanded ? "true" : "false"}
            aria-hidden={!panelsExpanded || undefined}
          >
            <div className={css.panelCollapseInner}>
              <nav
                ref={navRef}
                className={css.panelList}
                aria-label={t("panels.label")}
                onContextMenu={handleNavContextMenu}
                onPointerMove={handleNavPointerMove}
                onPointerLeave={hideNavGlide}
                onFocus={handleNavFocus}
                onBlur={handleNavBlur}
              >
                <div ref={navGlideRef} className={css.navGlidePill} aria-hidden="true" />
                {visiblePanels.map(({ id, label }) => (
                  <PanelRow
                    key={id}
                    id={id}
                    label={label}
                    wide={wide}
                    usePanelInfo={usePanelInfo}
                    selectPanel={selectPanel}
                    renderSlot={renderSlot}
                  />
                ))}
                {visiblePrimaryActions.map(({ id }) => (
                  <Fragment key={id}>
                    {renderSlot(
                      "sidebar.primary.action",
                      {
                        size: 16,
                        renderAction: ({ label, icon, onClick, active }) => (
                          <PanelNavigationRow
                            entryId={id}
                            label={label}
                            icon={icon}
                            onClick={onClick}
                            active={active}
                            wide={wide}
                          />
                        ),
                      },
                      { only: id },
                    )}
                  </Fragment>
                ))}
              </nav>
            </div>
          </div>
        ) : (
          <nav
            ref={navRef}
            className={css.panelList}
            aria-label={t("panels.label")}
            onContextMenu={handleNavContextMenu}
            onPointerMove={handleNavPointerMove}
            onPointerLeave={hideNavGlide}
            onFocus={handleNavFocus}
            onBlur={handleNavBlur}
          >
            <div ref={navGlideRef} className={css.navGlidePill} aria-hidden="true" />
            {visiblePanels.map(({ id, label }) => (
              <PanelRow
                key={id}
                id={id}
                label={label}
                wide={wide}
                usePanelInfo={usePanelInfo}
                selectPanel={selectPanel}
                renderSlot={renderSlot}
              />
            ))}
            {visiblePrimaryActions.map(({ id }) => (
              <Fragment key={id}>
                {renderSlot(
                  "sidebar.primary.action",
                  {
                    size: 18,
                    renderAction: ({ label, icon, onClick, active }) => (
                      <PanelNavigationRow
                        entryId={id}
                        label={label}
                        icon={icon}
                        onClick={onClick}
                        active={active}
                        wide={wide}
                      />
                    ),
                  },
                  { only: id },
                )}
              </Fragment>
            ))}
          </nav>
        ))}
      <NavigationVisibilityContextMenu
        point={phoneSidebar === null ? contextMenuPoint : null}
        entries={navigationEntries}
        hidden={hiddenEntries}
        onToggle={toggleHiddenEntry}
        onClose={closeContextMenu}
        heading={t("panels.customizeHeading")}
        hoverPeek={{
          enabled: sidebarPeekEnabled,
          label: t("peek.toggle"),
          onToggle: toggleSidebarPeek,
        }}
      />
      <SidebarPeekContextMenu
        point={phoneSidebar === null ? toggleMenuPoint : null}
        enabled={sidebarPeekEnabled}
        label={t("peek.toggle")}
        onToggle={toggleSidebarPeek}
        onClose={closeToggleMenu}
      />

      {/* The browsing region fills the column between the controls and the
          foot in both states; its rail icon column rides the same slot. */}
      <div className={css.regionArea}>
        {renderSlot("sidebar.workspaces", {
          wide,
          expandSidebar: () => {
            if (collapsed) toggleSidebar();
          },
        })}
      </div>

      {/* Footer actions stack above Settings in both sidebar widths. */}
      <div className={css.footArea}>
        <div className={css.footerActions}>{renderSlot("sidebar.footer.action", { wide })}</div>
        <div className={css.settingsArea}>{renderSlot("sidebar.settings", { wide })}</div>
      </div>
    </div>
  );
}

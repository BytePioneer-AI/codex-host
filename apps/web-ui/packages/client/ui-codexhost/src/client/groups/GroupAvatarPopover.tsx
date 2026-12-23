/**
 * Anchored Top-Layer Group Chat avatar popover with sliding 3-tab picker (mosaic/stack, Otter Workshop, Minimal Studio).
 * Top-layer placement and directional transform-origin motion adapted from affectUI Popover (MIT):
 * https://affectui.com/components/popover
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  BUILTIN_GROUP_AVATAR_OTTER_IDS,
  BUILTIN_GROUP_AVATAR_STUDIO_IDS,
  resolveGroupRoomAvatar,
  type BuiltinGroupAvatarId,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupMember, GroupRoom, GroupRoomAvatar } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  groupAvatarUrl,
  IconCheckOutlineRegular,
  IconEditOutlineRegular,
  SegmentedTabs,
  Tooltip,
  useBackDismiss,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import type { GroupsLocaleKey } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupAvatarPopover.module.css";

type AvatarTab = "auto" | "otter" | "studio";
type PlacementSide = "bottom" | "top" | "left" | "right";
type PlacementAlign = "start" | "center" | "end";

const EXIT_DURATION_MS = 150;

const PRESET_LABEL_KEYS: Readonly<Record<BuiltinGroupAvatarId, GroupsLocaleKey>> = {
  "otter-core-dev": "settings.avatar.preset.coreDev",
  "otter-design-studio": "settings.avatar.preset.designStudio",
  "otter-architecture": "settings.avatar.preset.architecture",
  "otter-release-ops": "settings.avatar.preset.releaseOps",
  "otter-research": "settings.avatar.preset.research",
  "otter-brainstorm": "settings.avatar.preset.brainstorm",
  "otter-oncall-patrol": "settings.avatar.preset.oncallPatrol",
  "otter-qa-debug": "settings.avatar.preset.qaDebug",
  "otter-team-lounge": "settings.avatar.preset.teamLounge",
  "studio-core-dev": "settings.avatar.preset.coreDev",
  "studio-design-studio": "settings.avatar.preset.designStudio",
  "studio-architecture": "settings.avatar.preset.architecture",
  "studio-release-ops": "settings.avatar.preset.releaseOps",
  "studio-research": "settings.avatar.preset.research",
  "studio-brainstorm": "settings.avatar.preset.brainstorm",
  "studio-oncall-patrol": "settings.avatar.preset.oncallPatrol",
  "studio-qa-debug": "settings.avatar.preset.qaDebug",
  "studio-team-lounge": "settings.avatar.preset.teamLounge",
};

export function tabForGroupAvatar(avatar: GroupRoomAvatar): AvatarTab {
  if (avatar.startsWith("builtin:otter-")) return "otter";
  if (avatar.startsWith("builtin:studio-")) return "studio";
  return "auto";
}

function eventTargetsNode(event: Event, node: Node | null): boolean {
  if (node === null) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.includes(node)) return true;
  return event.target instanceof Node && node.contains(event.target);
}

function showTopLayer(el: HTMLElement): void {
  try {
    if (
      "showPopover" in el &&
      typeof el.showPopover === "function" &&
      !el.matches(":popover-open")
    ) {
      el.showPopover();
    }
  } catch {
    /* Fallback to fixed positioning when Popover API is unavailable (e.g. jsdom). */
  }
}

function hideTopLayer(el: HTMLElement): void {
  try {
    if (
      "hidePopover" in el &&
      typeof el.hidePopover === "function" &&
      el.isConnected &&
      el.matches(":popover-open")
    ) {
      el.hidePopover();
    }
  } catch {
    /* Ignore already-closed popover state. */
  }
}

function placePopover(
  el: HTMLElement,
  anchorRect: DOMRect,
  preferredSide: PlacementSide,
  preferredAlign: PlacementAlign,
  gap: number,
): void {
  const pad = 10;
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = window.innerHeight;
  el.style.maxHeight = "";
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const room: Record<PlacementSide, number> = {
    bottom: vh - anchorRect.bottom - gap - pad,
    top: anchorRect.top - gap - pad,
    right: vw - anchorRect.right - gap - pad,
    left: anchorRect.left - gap - pad,
  };
  const flip: Record<PlacementSide, PlacementSide> = {
    top: "bottom",
    bottom: "top",
    left: "right",
    right: "left",
  };

  let side = preferredSide;
  let align = preferredAlign;
  const needed = side === "top" || side === "bottom" ? h : w;
  if (room[side] < needed && room[flip[side]] > room[side]) {
    side = flip[side];
  }
  if ((side === "left" || side === "right") && room[side] < w) {
    side = room.bottom >= room.top ? "bottom" : "top";
  }

  let top: number;
  let left: number;
  if (side === "top" || side === "bottom") {
    const fit = Math.min(h, Math.max(160, room[side]));
    top = side === "bottom" ? anchorRect.bottom + gap : anchorRect.top - gap - fit;
    left =
      align === "start"
        ? anchorRect.left
        : align === "end"
          ? anchorRect.right - w
          : anchorRect.left + anchorRect.width / 2 - w / 2;
    if (align === "start" && left + w > vw - pad && anchorRect.right - w >= pad) {
      align = "end";
      left = anchorRect.right - w;
    } else if (align === "end" && left < pad && anchorRect.left + w <= vw - pad) {
      align = "start";
      left = anchorRect.left;
    }
    left = Math.min(Math.max(pad, left), Math.max(pad, vw - pad - w));
    if (h > fit) el.style.maxHeight = `${fit}px`;
  } else {
    left = side === "right" ? anchorRect.right + gap : anchorRect.left - gap - w;
    top =
      align === "start"
        ? anchorRect.top
        : align === "end"
          ? anchorRect.bottom - h
          : anchorRect.top + anchorRect.height / 2 - h / 2;
    if (align === "start" && top + h > vh - pad && anchorRect.bottom - h >= pad) {
      align = "end";
      top = anchorRect.bottom - h;
    } else if (align === "end" && top < pad && anchorRect.top + h <= vh - pad) {
      align = "start";
      top = anchorRect.top;
    }
    top = Math.min(Math.max(pad, top), Math.max(pad, vh - pad - h));
    if (h > vh - 2 * pad) el.style.maxHeight = `${vh - 2 * pad}px`;
  }

  el.style.top = `${Math.round(top)}px`;
  el.style.left = `${Math.round(left)}px`;
  el.dataset.side = side;
  el.dataset.align = align;
}

interface RoomAvatarListener {
  readonly onPendingChange: (avatar: GroupRoomAvatar | null) => void;
  readonly onSaved: () => void;
  readonly onError: (error: unknown) => void;
}

interface RoomAvatarQueueEntry {
  inFlight: boolean;
  seq: number;
  queued: { readonly avatar: GroupRoomAvatar; readonly seq: number } | null;
  pending: GroupRoomAvatar | null;
  readonly listeners: Set<RoomAvatarListener>;
}

const roomAvatarQueuesByStore = new WeakMap<GroupStore, Map<string, RoomAvatarQueueEntry>>();

function getRoomAvatarMap(groupStore: GroupStore): Map<string, RoomAvatarQueueEntry> {
  let map = roomAvatarQueuesByStore.get(groupStore);
  if (map === undefined) {
    map = new Map();
    roomAvatarQueuesByStore.set(groupStore, map);
  }
  return map;
}

function getOrCreateRoomAvatarEntry(groupStore: GroupStore, roomId: string): RoomAvatarQueueEntry {
  const map = getRoomAvatarMap(groupStore);
  const existing = map.get(roomId);
  if (existing !== undefined) return existing;
  const entry: RoomAvatarQueueEntry = {
    inFlight: false,
    seq: 0,
    queued: null,
    pending: null,
    listeners: new Set(),
  };
  map.set(roomId, entry);
  return entry;
}

function cleanupRoomAvatarEntryIfIdle(
  groupStore: GroupStore,
  roomId: string,
  entry: RoomAvatarQueueEntry,
): void {
  const map = roomAvatarQueuesByStore.get(groupStore);
  if (
    !entry.inFlight &&
    entry.queued === null &&
    entry.pending === null &&
    entry.listeners.size === 0 &&
    map?.get(roomId) === entry
  ) {
    map.delete(roomId);
  }
}

function drainRoomAvatarSave(
  groupStore: GroupStore,
  roomId: string,
  entry: RoomAvatarQueueEntry,
): void {
  if (entry.inFlight) return;
  const next = entry.queued;
  if (next === null) {
    cleanupRoomAvatarEntryIfIdle(groupStore, roomId, entry);
    return;
  }
  entry.queued = null;
  entry.inFlight = true;

  void groupStore
    .updateRoom({ roomId, avatar: next.avatar })
    .then(() => {
      if (entry.seq !== next.seq) return;
      entry.pending = null;
      for (const listener of entry.listeners) {
        listener.onPendingChange(null);
        listener.onSaved();
      }
    })
    .catch((err: unknown) => {
      if (entry.seq !== next.seq) return;
      entry.pending = null;
      for (const listener of entry.listeners) {
        listener.onPendingChange(null);
        listener.onError(err);
      }
    })
    .finally(() => {
      entry.inFlight = false;
      if (entry.queued !== null) {
        drainRoomAvatarSave(groupStore, roomId, entry);
      } else {
        cleanupRoomAvatarEntryIfIdle(groupStore, roomId, entry);
      }
    });
}

function enqueueRoomAvatarSave(
  groupStore: GroupStore,
  roomId: string,
  nextAvatar: GroupRoomAvatar,
): void {
  const entry = getOrCreateRoomAvatarEntry(groupStore, roomId);
  const seq = ++entry.seq;
  entry.pending = nextAvatar;
  entry.queued = { avatar: nextAvatar, seq };
  for (const listener of entry.listeners) {
    listener.onPendingChange(nextAvatar);
  }
  drainRoomAvatarSave(groupStore, roomId, entry);
}

export interface GroupAvatarPickerContentProps {
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly groupStore: GroupStore;
  readonly onSaved?: (() => void) | undefined;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

/** Standalone 3-tab group avatar picker body (reused inside mobile BottomSheet subview). */
export function GroupAvatarPickerContent({
  room,
  members,
  groupStore,
  onSaved,
  onNotify,
  t,
}: GroupAvatarPickerContentProps): ReactNode {
  const savedAvatar = resolveGroupRoomAvatar(room.avatar);
  const [activeTab, setActiveTab] = useState<AvatarTab>(() => tabForGroupAvatar(savedAvatar));
  const [hoveredPresetId, setHoveredPresetId] = useState<BuiltinGroupAvatarId | null>(null);
  const [pendingAvatar, setPendingAvatar] = useState<GroupRoomAvatar | null>(
    () => roomAvatarQueuesByStore.get(groupStore)?.get(room.roomId)?.pending ?? null,
  );
  const [errorText, setErrorText] = useState<string | null>(null);

  const tabsId = useId();
  const prevRoomIdRef = useRef(room.roomId);
  const translateRef = useRef(t);
  translateRef.current = t;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const selectedAvatar = pendingAvatar ?? savedAvatar;

  useEffect(() => {
    const entry = getOrCreateRoomAvatarEntry(groupStore, room.roomId);
    const listener: RoomAvatarListener = {
      onPendingChange: (avatar) => setPendingAvatar(avatar),
      onSaved: () => onSavedRef.current?.(),
      onError: (err) => {
        const msg = translateRef.current("settings.avatar.saveFailed", {
          message: err instanceof Error ? err.message : String(err),
        });
        setErrorText(msg);
        onNotifyRef.current(msg);
      },
    };
    entry.listeners.add(listener);
    setPendingAvatar(entry.pending);
    return () => {
      entry.listeners.delete(listener);
      cleanupRoomAvatarEntryIfIdle(groupStore, room.roomId, entry);
    };
  }, [groupStore, room.roomId]);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    prevRoomIdRef.current = room.roomId;
    setActiveTab(tabForGroupAvatar(resolveGroupRoomAvatar(room.avatar)));
    setHoveredPresetId(null);
    setErrorText(null);
  }, [room.roomId, room.avatar]);

  const selectAvatar = useCallback(
    (nextAvatar: GroupRoomAvatar): void => {
      if (nextAvatar === selectedAvatar) return;
      setErrorText(null);
      enqueueRoomAvatarSave(groupStore, room.roomId, nextAvatar);
    },
    [groupStore, room.roomId, selectedAvatar],
  );

  const renderPresetGrid = (
    ids: readonly BuiltinGroupAvatarId[],
    seriesLabel: string,
    seriesKey: "otter" | "studio",
  ): ReactNode => {
    const activeIdInSeries = ids.find((id) => selectedAvatar === `builtin:${id}`) ?? null;
    const captionId =
      hoveredPresetId !== null && ids.includes(hoveredPresetId)
        ? hoveredPresetId
        : activeIdInSeries;
    return (
      <div
        key={seriesKey}
        className={css.presetSection}
        onMouseLeave={() => setHoveredPresetId(null)}
      >
        <div
          className={css.presetGrid}
          role="group"
          aria-label={seriesLabel}
          data-group-avatar-series={seriesKey}
        >
          {ids.map((id) => {
            const ref: GroupRoomAvatar = `builtin:${id}`;
            const active = selectedAvatar === ref;
            const label = t(PRESET_LABEL_KEYS[id]);
            const src = groupAvatarUrl(ref);
            return (
              <button
                key={id}
                type="button"
                className={clsx(css.presetBtn, active && css.presetBtnActive)}
                aria-label={`${seriesLabel} · ${label}`}
                aria-pressed={active}
                data-group-avatar-option={ref}
                onMouseEnter={() => setHoveredPresetId(id)}
                onFocus={() => setHoveredPresetId(id)}
                onClick={() => selectAvatar(ref)}
              >
                <img
                  src={src}
                  alt=""
                  className={css.presetImg}
                  draggable={false}
                  loading="lazy"
                  decoding="async"
                />
                {active && (
                  <span className={css.presetCheck} aria-hidden="true">
                    <IconCheckOutlineRegular size={9} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className={css.presetCaption} aria-live="polite">
          <span>
            {captionId !== null
              ? `${seriesLabel} · ${t(PRESET_LABEL_KEYS[captionId])}`
              : t("settings.avatar.pickHint")}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div data-group-avatar-picker="embedded">
      <div className={css.tabsWrap}>
        <SegmentedTabs<AvatarTab>
          label={t("settings.avatar")}
          value={activeTab}
          onChange={(next) => {
            setHoveredPresetId(null);
            setActiveTab(next);
          }}
          className={css.tabs}
          items={[
            {
              value: "auto",
              id: `${tabsId}-auto`,
              panelId: `${tabsId}-panel-auto`,
              label: t("settings.avatar.tab.auto"),
            },
            {
              value: "otter",
              id: `${tabsId}-otter`,
              panelId: `${tabsId}-panel-otter`,
              label: t("settings.avatar.tab.otter"),
            },
            {
              value: "studio",
              id: `${tabsId}-studio`,
              panelId: `${tabsId}-panel-studio`,
              label: t("settings.avatar.tab.studio"),
            },
          ]}
        />
      </div>

      <div
        id={`${tabsId}-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`${tabsId}-${activeTab}`}
        className={css.panelBody}
      >
        {activeTab === "auto" ? (
          <div
            key="auto"
            className={css.modeList}
            role="group"
            aria-label={t("settings.avatar.group.auto")}
            data-group-avatar-series="auto"
          >
            <button
              type="button"
              className={clsx(css.modeCard, selectedAvatar === "mosaic" && css.modeCardActive)}
              aria-pressed={selectedAvatar === "mosaic"}
              data-group-avatar-option="mosaic"
              onClick={() => selectAvatar("mosaic")}
            >
              <span className={css.modePreview}>
                <GroupAvatarStack members={members} avatar="mosaic" size="lg" />
              </span>
              <span className={css.modeCopy}>
                <span className={css.modeTitle}>{t("settings.avatar.mode.mosaic")}</span>
                <span className={css.modeDesc}>{t("settings.avatar.mode.mosaicDesc")}</span>
              </span>
              {selectedAvatar === "mosaic" && (
                <span className={css.modeCheck} aria-hidden="true">
                  <IconCheckOutlineRegular size={12} />
                </span>
              )}
            </button>

            <button
              type="button"
              className={clsx(css.modeCard, selectedAvatar === "stack" && css.modeCardActive)}
              aria-pressed={selectedAvatar === "stack"}
              data-group-avatar-option="stack"
              onClick={() => selectAvatar("stack")}
            >
              <span className={css.modePreview}>
                <GroupAvatarStack members={members} avatar="stack" size="sm" />
              </span>
              <span className={css.modeCopy}>
                <span className={css.modeTitle}>{t("settings.avatar.mode.stack")}</span>
                <span className={css.modeDesc}>{t("settings.avatar.mode.stackDesc")}</span>
              </span>
              {selectedAvatar === "stack" && (
                <span className={css.modeCheck} aria-hidden="true">
                  <IconCheckOutlineRegular size={12} />
                </span>
              )}
            </button>
          </div>
        ) : activeTab === "otter" ? (
          renderPresetGrid(
            BUILTIN_GROUP_AVATAR_OTTER_IDS,
            t("settings.avatar.group.otter"),
            "otter",
          )
        ) : (
          renderPresetGrid(
            BUILTIN_GROUP_AVATAR_STUDIO_IDS,
            t("settings.avatar.group.studio"),
            "studio",
          )
        )}

        {errorText !== null && (
          <div className={css.errorText} role="alert" data-group-avatar-error="">
            {errorText}
          </div>
        )}
      </div>
    </div>
  );
}

export interface GroupAvatarPopoverProps {
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly groupStore: GroupStore;
  readonly variant: "header" | "inline";
  readonly side?: PlacementSide | undefined;
  readonly align?: PlacementAlign | undefined;
  /** Optional controlled open state (used when an external label link toggles the same popover). */
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly onSaved?: (() => void) | undefined;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupAvatarPopover({
  room,
  members,
  groupStore,
  variant,
  side = "bottom",
  align = "start",
  open: controlledOpen,
  onOpenChange,
  onSaved,
  onNotify,
  t,
}: GroupAvatarPopoverProps): ReactNode {
  const savedAvatar = resolveGroupRoomAvatar(room.avatar);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const [mounted, setMounted] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [activeTab, setActiveTab] = useState<AvatarTab>(() => tabForGroupAvatar(savedAvatar));
  const [hoveredPresetId, setHoveredPresetId] = useState<BuiltinGroupAvatarId | null>(null);
  const [pendingAvatar, setPendingAvatar] = useState<GroupRoomAvatar | null>(
    () => roomAvatarQueuesByStore.get(groupStore)?.get(room.roomId)?.pending ?? null,
  );
  const [errorText, setErrorText] = useState<string | null>(null);

  const tabsId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const prevOpenRef = useRef(open);
  const prevRoomIdRef = useRef(room.roomId);
  const isControlledRef = useRef(controlledOpen !== undefined);
  isControlledRef.current = controlledOpen !== undefined;
  const translateRef = useRef(t);
  translateRef.current = t;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const selectedAvatar = pendingAvatar ?? savedAvatar;

  useEffect(() => {
    const entry = getOrCreateRoomAvatarEntry(groupStore, room.roomId);
    const listener: RoomAvatarListener = {
      onPendingChange: (avatar) => setPendingAvatar(avatar),
      onSaved: () => onSavedRef.current?.(),
      onError: (err) => {
        const msg = translateRef.current("settings.avatar.saveFailed", {
          message: err instanceof Error ? err.message : String(err),
        });
        setErrorText(msg);
        onNotifyRef.current(msg);
      },
    };
    entry.listeners.add(listener);
    setPendingAvatar(entry.pending);
    return () => {
      entry.listeners.delete(listener);
      cleanupRoomAvatarEntryIfIdle(groupStore, room.roomId, entry);
    };
  }, [groupStore, room.roomId]);

  const setOpenState = useCallback((next: boolean): void => {
    if (!isControlledRef.current) setUncontrolledOpen(next);
    onOpenChangeRef.current?.(next);
  }, []);

  const clearExitTimer = useCallback((): void => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  const closePopover = useCallback((): void => {
    setOpenState(false);
  }, [setOpenState]);

  const togglePopover = useCallback((): void => {
    if (!open) {
      setActiveTab(tabForGroupAvatar(selectedAvatar));
      setHoveredPresetId(null);
      setErrorText(null);
    }
    setOpenState(!open);
  }, [open, selectedAvatar, setOpenState]);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    prevRoomIdRef.current = room.roomId;
    clearExitTimer();
    setOpenState(false);
    setMounted(false);
    setLeaving(false);
    setHoveredPresetId(null);
    setErrorText(null);
  }, [room.roomId, clearExitTimer, setOpenState]);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open) {
      clearExitTimer();
      if (!wasOpen) {
        setActiveTab(tabForGroupAvatar(selectedAvatar));
        setHoveredPresetId(null);
        setErrorText(null);
      }
      setMounted(true);
      setLeaving(false);
      return;
    }
    if (!mounted) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      if (panelRef.current) hideTopLayer(panelRef.current);
      setMounted(false);
      setLeaving(false);
      return;
    }
    setLeaving(true);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      if (panelRef.current) hideTopLayer(panelRef.current);
      setMounted(false);
      setLeaving(false);
    }, EXIT_DURATION_MS);
  }, [open, mounted, clearExitTimer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => clearExitTimer(), [clearExitTimer]);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!mounted || !el) return;
    showTopLayer(el);
    const update = (): void => {
      const anchor = triggerRef.current;
      if (anchor) placePopover(el, anchor.getBoundingClientRect(), side, align, 8);
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      ro?.disconnect();
      hideTopLayer(el);
    };
  }, [mounted, side, align]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (
        !eventTargetsNode(event, panelRef.current) &&
        !eventTargetsNode(event, triggerRef.current)
      ) {
        // Ignore clicks on an external toggle button carrying data-group-avatar-external-toggle
        const path = typeof event.composedPath === "function" ? event.composedPath() : [];
        if (
          path.some(
            (node) =>
              node instanceof Element && node.hasAttribute("data-group-avatar-external-toggle"),
          )
        ) {
          return;
        }
        closePopover();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover();
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, closePopover]);

  useBackDismiss(panelRef, open, closePopover);

  const selectAvatar = useCallback(
    (nextAvatar: GroupRoomAvatar): void => {
      if (nextAvatar === selectedAvatar) return;
      setErrorText(null);
      enqueueRoomAvatarSave(groupStore, room.roomId, nextAvatar);
    },
    [groupStore, room.roomId, selectedAvatar],
  );

  const renderPresetGrid = (
    ids: readonly BuiltinGroupAvatarId[],
    seriesLabel: string,
    seriesKey: "otter" | "studio",
  ): ReactNode => {
    const activeIdInSeries = ids.find((id) => selectedAvatar === `builtin:${id}`) ?? null;
    const captionId =
      hoveredPresetId !== null && ids.includes(hoveredPresetId)
        ? hoveredPresetId
        : activeIdInSeries;
    return (
      <div
        key={seriesKey}
        className={css.presetSection}
        onMouseLeave={() => setHoveredPresetId(null)}
      >
        <div
          className={css.presetGrid}
          role="group"
          aria-label={seriesLabel}
          data-group-avatar-series={seriesKey}
        >
          {ids.map((id) => {
            const ref: GroupRoomAvatar = `builtin:${id}`;
            const active = selectedAvatar === ref;
            const label = t(PRESET_LABEL_KEYS[id]);
            const src = groupAvatarUrl(ref);
            return (
              <button
                key={id}
                type="button"
                className={clsx(css.presetBtn, active && css.presetBtnActive)}
                aria-label={`${seriesLabel} · ${label}`}
                aria-pressed={active}
                data-group-avatar-option={ref}
                onMouseEnter={() => setHoveredPresetId(id)}
                onFocus={() => setHoveredPresetId(id)}
                onClick={() => selectAvatar(ref)}
              >
                <img
                  src={src}
                  alt=""
                  className={css.presetImg}
                  draggable={false}
                  loading="lazy"
                  decoding="async"
                />
                {active && (
                  <span className={css.presetCheck} aria-hidden="true">
                    <IconCheckOutlineRegular size={9} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className={css.presetCaption} aria-live="polite">
          <span>
            {captionId !== null
              ? `${seriesLabel} · ${t(PRESET_LABEL_KEYS[captionId])}`
              : t("settings.avatar.pickHint")}
          </span>
        </div>
      </div>
    );
  };

  const isStack = selectedAvatar === "stack";
  const triggerSize = variant === "header" ? "md" : isStack ? "xs" : "md";

  return (
    <span className={css.anchorWrap}>
      <Tooltip label={t("settings.avatar.change")} side={variant === "header" ? "bottom" : "top"}>
        <button
          ref={triggerRef}
          type="button"
          className={clsx(
            css.trigger,
            variant === "header" ? css.triggerHeader : css.triggerInline,
            isStack && css.triggerWide,
            open && css.triggerActive,
          )}
          aria-label={t("settings.avatar.change")}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-group-avatar-trigger={variant}
          onClick={(event) => {
            event.stopPropagation();
            togglePopover();
          }}
        >
          <GroupAvatarStack members={members} avatar={selectedAvatar} size={triggerSize} />
          <span
            className={clsx(
              css.triggerEditBadge,
              variant === "header" && css.triggerEditBadgeHoverOnly,
            )}
            aria-hidden="true"
          >
            <IconEditOutlineRegular size={8} />
          </span>
        </button>
      </Tooltip>

      {mounted && (
        <div
          ref={panelRef}
          popover="manual"
          role="dialog"
          aria-label={t("settings.avatar")}
          className={css.popover}
          data-leaving={leaving ? "" : undefined}
          data-group-avatar-picker=""
          onClick={(event) => event.stopPropagation()}
        >
          <div className={css.tabsWrap}>
            <SegmentedTabs<AvatarTab>
              label={t("settings.avatar")}
              value={activeTab}
              onChange={(next) => {
                setHoveredPresetId(null);
                setActiveTab(next);
              }}
              className={css.tabs}
              items={[
                {
                  value: "auto",
                  id: `${tabsId}-auto`,
                  panelId: `${tabsId}-panel-auto`,
                  label: t("settings.avatar.tab.auto"),
                },
                {
                  value: "otter",
                  id: `${tabsId}-otter`,
                  panelId: `${tabsId}-panel-otter`,
                  label: t("settings.avatar.tab.otter"),
                },
                {
                  value: "studio",
                  id: `${tabsId}-studio`,
                  panelId: `${tabsId}-panel-studio`,
                  label: t("settings.avatar.tab.studio"),
                },
              ]}
            />
          </div>

          <div
            id={`${tabsId}-panel-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`${tabsId}-${activeTab}`}
            className={css.panelBody}
          >
            {activeTab === "auto" ? (
              <div
                key="auto"
                className={css.modeList}
                role="group"
                aria-label={t("settings.avatar.group.auto")}
                data-group-avatar-series="auto"
              >
                <button
                  type="button"
                  className={clsx(css.modeCard, selectedAvatar === "mosaic" && css.modeCardActive)}
                  aria-pressed={selectedAvatar === "mosaic"}
                  data-group-avatar-option="mosaic"
                  onClick={() => selectAvatar("mosaic")}
                >
                  <span className={css.modePreview}>
                    <GroupAvatarStack members={members} avatar="mosaic" size="lg" />
                  </span>
                  <span className={css.modeCopy}>
                    <span className={css.modeTitle}>{t("settings.avatar.mode.mosaic")}</span>
                    <span className={css.modeDesc}>{t("settings.avatar.mode.mosaicDesc")}</span>
                  </span>
                  {selectedAvatar === "mosaic" && (
                    <span className={css.modeCheck} aria-hidden="true">
                      <IconCheckOutlineRegular size={12} />
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  className={clsx(css.modeCard, selectedAvatar === "stack" && css.modeCardActive)}
                  aria-pressed={selectedAvatar === "stack"}
                  data-group-avatar-option="stack"
                  onClick={() => selectAvatar("stack")}
                >
                  <span className={css.modePreview}>
                    <GroupAvatarStack members={members} avatar="stack" size="sm" />
                  </span>
                  <span className={css.modeCopy}>
                    <span className={css.modeTitle}>{t("settings.avatar.mode.stack")}</span>
                    <span className={css.modeDesc}>{t("settings.avatar.mode.stackDesc")}</span>
                  </span>
                  {selectedAvatar === "stack" && (
                    <span className={css.modeCheck} aria-hidden="true">
                      <IconCheckOutlineRegular size={12} />
                    </span>
                  )}
                </button>
              </div>
            ) : activeTab === "otter" ? (
              renderPresetGrid(
                BUILTIN_GROUP_AVATAR_OTTER_IDS,
                t("settings.avatar.group.otter"),
                "otter",
              )
            ) : (
              renderPresetGrid(
                BUILTIN_GROUP_AVATAR_STUDIO_IDS,
                t("settings.avatar.group.studio"),
                "studio",
              )
            )}

            {errorText !== null && (
              <div className={css.errorText} role="alert" data-group-avatar-error="">
                {errorText}
              </div>
            )}
          </div>
        </div>
      )}
    </span>
  );
}

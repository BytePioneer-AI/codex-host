/**
 * Anchored Top-Layer Group Chat avatar popover with sliding picker tabs
 * (Auto mosaic/stack, Otter Workshop, Minimal Studio, and local Custom image upload/crop).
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
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  BUILTIN_GROUP_AVATAR_OTTER_IDS,
  BUILTIN_GROUP_AVATAR_STUDIO_IDS,
  resolveGroupRoomAvatar,
  type BuiltinGroupAvatarId,
  type CustomGroupAvatar,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupMember, GroupRoom, GroupRoomAvatar } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  groupAvatarUrl,
  IconCheckOutlineRegular,
  IconEditOutlineRegular,
  IconPlusOutlineRegular,
  SegmentedTabs,
  StateDot,
  Tooltip,
  useBackDismiss,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  computeCropPreviewLayout,
  extractGroupAvatarFile,
  GROUP_AVATAR_MAX_ZOOM,
  GROUP_AVATAR_MIN_ZOOM,
  GroupAvatarUploadError,
  isGroupAvatarUploadEnabled,
  prepareCustomGroupAvatarBlob,
  uploadGroupAvatar,
  validateGroupAvatarSourceFile,
} from "./avatar-api.ts";
import { GroupAvatarStack } from "./GroupAvatarStack.tsx";
import type { GroupsLocaleKey } from "./locales.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupAvatarPopover.module.css";

export type AvatarTab = "auto" | "otter" | "studio" | "custom";
type PlacementSide = "bottom" | "top" | "left" | "right";
type PlacementAlign = "start" | "center" | "end";

const EXIT_DURATION_MS = 150;
const CROP_FRAME_PX = 148;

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

export function tabForGroupAvatar(avatar: GroupRoomAvatar, allowCustom = true): AvatarTab {
  if (avatar.startsWith("custom:")) return allowCustom ? "custom" : "auto";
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

interface StagedAvatarDraft {
  readonly file: File;
  readonly objectUrl: string;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}

interface CropDragOrigin {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startPanX: number;
  readonly startPanY: number;
}

function formatUploadError(error: unknown, t: TranslateNS<"codexhostGroups">): string {
  if (error instanceof GroupAvatarUploadError) {
    if (error.code === "invalid-type") return t("settings.avatar.custom.invalidType");
    if (error.code === "too-large") return t("settings.avatar.custom.tooLarge");
    if (error.code === "decode") return t("settings.avatar.custom.decodeFailed");
    return t("settings.avatar.custom.uploadFailed", { message: error.message });
  }
  return t("settings.avatar.custom.uploadFailed", {
    message: error instanceof Error ? error.message : String(error),
  });
}

interface GroupAvatarPickerBodyProps {
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly selectedAvatar: GroupRoomAvatar;
  readonly activeTab: AvatarTab;
  readonly onActiveTabChange: (tab: AvatarTab) => void;
  readonly onSelectAvatar: (avatar: GroupRoomAvatar) => void;
  readonly errorText: string | null;
  readonly onErrorTextChange: (message: string | null) => void;
  readonly onNotify: (message: string) => void;
  readonly pasteActive: boolean;
  readonly t: TranslateNS<"codexhostGroups">;
}

/** Shared tab bar & panel content used by both the desktop popover and mobile bottom sheet. */
function GroupAvatarPickerBody({
  room,
  members,
  selectedAvatar,
  activeTab,
  onActiveTabChange,
  onSelectAvatar,
  errorText,
  onErrorTextChange,
  onNotify,
  pasteActive,
  t,
}: GroupAvatarPickerBodyProps): ReactNode {
  const canUploadCustom = room.remote === undefined && isGroupAvatarUploadEnabled();
  const effectiveTab: AvatarTab = activeTab === "custom" && !canUploadCustom ? "auto" : activeTab;

  const [hoveredPresetId, setHoveredPresetId] = useState<BuiltinGroupAvatarId | null>(null);
  const [recentCustomAvatar, setRecentCustomAvatar] = useState<CustomGroupAvatar | null>(() =>
    selectedAvatar.startsWith("custom:") ? (selectedAvatar as CustomGroupAvatar) : null,
  );
  const [draft, setDraft] = useState<StagedAvatarDraft | null>(null);
  const [panX, setPanX] = useState(0);
  const [panY, setPanY] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);

  const tabsId = useId();
  const zoomInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewImgRef = useRef<HTMLImageElement | null>(null);
  const cropDragRef = useRef<CropDragOrigin | null>(null);
  const draftRef = useRef<StagedAvatarDraft | null>(null);
  const uploadGenRef = useRef(0);
  const prevRoomIdRef = useRef(room.roomId);
  const translateRef = useRef(t);
  translateRef.current = t;
  const onErrorRef = useRef(onErrorTextChange);
  onErrorRef.current = onErrorTextChange;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const clearDraft = useCallback((): void => {
    uploadGenRef.current += 1;
    cropDragRef.current = null;
    if (draftRef.current !== null) {
      URL.revokeObjectURL(draftRef.current.objectUrl);
      draftRef.current = null;
    }
    setDraft(null);
    setPanX(0);
    setPanY(0);
    setZoom(1);
    setDragOver(false);
    setUploading(false);
  }, []);

  useEffect(() => {
    if (selectedAvatar.startsWith("custom:")) {
      setRecentCustomAvatar(selectedAvatar as CustomGroupAvatar);
    }
  }, [selectedAvatar]);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    prevRoomIdRef.current = room.roomId;
    clearDraft();
    setHoveredPresetId(null);
    setRecentCustomAvatar(
      selectedAvatar.startsWith("custom:") ? (selectedAvatar as CustomGroupAvatar) : null,
    );
  }, [room.roomId, selectedAvatar, clearDraft]);

  useEffect(() => () => clearDraft(), [clearDraft]);

  const stageFile = useCallback(
    (file: File): void => {
      if (!canUploadCustom) return;
      onErrorRef.current(null);
      try {
        validateGroupAvatarSourceFile(file);
      } catch (error: unknown) {
        onErrorRef.current(formatUploadError(error, translateRef.current));
        return;
      }
      const nextUrl = URL.createObjectURL(file);
      const gen = ++uploadGenRef.current;
      const probe = new Image();
      probe.decoding = "async";
      probe.onload = () => {
        if (uploadGenRef.current !== gen || probe.naturalWidth <= 0 || probe.naturalHeight <= 0) {
          URL.revokeObjectURL(nextUrl);
          if (uploadGenRef.current === gen) {
            setUploading(false);
            onErrorRef.current(translateRef.current("settings.avatar.custom.decodeFailed"));
          }
          return;
        }
        if (draftRef.current !== null) {
          URL.revokeObjectURL(draftRef.current.objectUrl);
        }
        const nextDraft: StagedAvatarDraft = {
          file,
          objectUrl: nextUrl,
          naturalWidth: probe.naturalWidth,
          naturalHeight: probe.naturalHeight,
        };
        draftRef.current = nextDraft;
        cropDragRef.current = null;
        setDraft(nextDraft);
        setPanX(0);
        setPanY(0);
        setZoom(1);
        setUploading(false);
      };
      probe.onerror = () => {
        URL.revokeObjectURL(nextUrl);
        if (uploadGenRef.current === gen) {
          setUploading(false);
          onErrorRef.current(translateRef.current("settings.avatar.custom.decodeFailed"));
        }
      };
      probe.src = nextUrl;
    },
    [canUploadCustom],
  );

  useEffect(() => {
    if (!pasteActive || !canUploadCustom || effectiveTab !== "custom") return;
    const onPaste = (event: ClipboardEvent): void => {
      const file = extractGroupAvatarFile(event.clipboardData);
      if (file === null) return;
      event.preventDefault();
      event.stopPropagation();
      stageFile(file);
    };
    window.addEventListener("paste", onPaste, true);
    return () => window.removeEventListener("paste", onPaste, true);
  }, [pasteActive, canUploadCustom, effectiveTab, stageFile]);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    stageFile(file);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!canUploadCustom) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    if (!canUploadCustom) return;
    const file = extractGroupAvatarFile(event.dataTransfer);
    if (file !== null) stageFile(file);
  };

  const handleCropPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (draft === null || uploading || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    cropDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: panX,
      startPanY: panY,
    };
  };

  const handleCropPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = cropDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId || draft === null) return;
    const layout = computeCropPreviewLayout(
      draft.naturalWidth,
      draft.naturalHeight,
      CROP_FRAME_PX,
      { panX: drag.startPanX, panY: drag.startPanY, zoom },
    );
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    const nextPanX =
      layout.maxOffsetX > 0
        ? Math.min(1, Math.max(-1, drag.startPanX + dx / layout.scale / layout.maxOffsetX))
        : 0;
    const nextPanY =
      layout.maxOffsetY > 0
        ? Math.min(1, Math.max(-1, drag.startPanY + dy / layout.scale / layout.maxOffsetY))
        : 0;
    setPanX(nextPanX);
    setPanY(nextPanY);
  };

  const handleCropPointerEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (cropDragRef.current?.pointerId === event.pointerId) {
      cropDragRef.current = null;
    }
  };

  const handleCropKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (draft === null || uploading) return;
    const step = event.shiftKey ? 0.25 : 0.1;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPanX((prev) => Math.max(-1, prev - step));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPanX((prev) => Math.min(1, prev + step));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setPanY((prev) => Math.max(-1, prev - step));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setPanY((prev) => Math.min(1, prev + step));
    } else if (event.key === "0" || event.key === "Home") {
      event.preventDefault();
      setPanX(0);
      setPanY(0);
    }
  };

  const selectAvatarAndCancelUpload = (next: GroupRoomAvatar): void => {
    uploadGenRef.current += 1;
    setUploading(false);
    onSelectAvatar(next);
  };

  const handleApplyDraft = async (): Promise<void> => {
    if (draft === null || uploading) return;
    const gen = ++uploadGenRef.current;
    onErrorRef.current(null);
    setUploading(true);
    try {
      const source =
        previewImgRef.current !== null && previewImgRef.current.naturalWidth > 0
          ? previewImgRef.current
          : draft.file;
      const prepared = await prepareCustomGroupAvatarBlob(source, { panX, panY, zoom });
      if (uploadGenRef.current !== gen) return;
      const uploaded = await uploadGroupAvatar(prepared.blob, prepared.mime);
      if (uploadGenRef.current !== gen) return;
      setRecentCustomAvatar(uploaded.avatar);
      clearDraft();
      onSelectAvatar(uploaded.avatar);
    } catch (error: unknown) {
      if (uploadGenRef.current !== gen) return;
      setUploading(false);
      const message = formatUploadError(error, translateRef.current);
      onErrorRef.current(message);
      onNotifyRef.current(message);
    }
  };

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
                onClick={() => selectAvatarAndCancelUpload(ref)}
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

  const renderCustomTab = (): ReactNode => {
    const cropLayout =
      draft !== null
        ? computeCropPreviewLayout(draft.naturalWidth, draft.naturalHeight, CROP_FRAME_PX, {
            panX,
            panY,
            zoom,
          })
        : null;
    const currentCustom = selectedAvatar.startsWith("custom:")
      ? (selectedAvatar as CustomGroupAvatar)
      : recentCustomAvatar;

    return (
      <div
        key="custom"
        className={css.customSection}
        role="group"
        aria-label={t("settings.avatar.group.custom")}
        data-group-avatar-series="custom"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className={css.fileInput}
          data-group-avatar-file-input=""
          onChange={handleFileChange}
        />

        {draft !== null && cropLayout !== null ? (
          <div className={css.cropStage} data-group-avatar-crop="">
            <div
              className={css.cropViewport}
              style={{ width: CROP_FRAME_PX, height: CROP_FRAME_PX }}
              tabIndex={uploading ? -1 : 0}
              role="application"
              aria-label={t("settings.avatar.custom.cropHint")}
              onPointerDown={handleCropPointerDown}
              onPointerMove={handleCropPointerMove}
              onPointerUp={handleCropPointerEnd}
              onPointerCancel={handleCropPointerEnd}
              onKeyDown={handleCropKeyDown}
            >
              <img
                ref={previewImgRef}
                src={draft.objectUrl}
                alt=""
                draggable={false}
                className={css.cropImage}
                style={{
                  width: cropLayout.width,
                  height: cropLayout.height,
                  left: cropLayout.left,
                  top: cropLayout.top,
                }}
              />
            </div>

            <div className={css.cropControls}>
              <label htmlFor={zoomInputId} className={css.cropZoomLabel}>
                <span>{t("settings.avatar.custom.zoom")}</span>
                <span className={css.cropZoomValue}>{`${zoom.toFixed(1)}×`}</span>
              </label>
              <input
                id={zoomInputId}
                type="range"
                min={GROUP_AVATAR_MIN_ZOOM}
                max={GROUP_AVATAR_MAX_ZOOM}
                step={0.1}
                value={zoom}
                disabled={uploading}
                className={css.cropZoomSlider}
                onChange={(event) => setZoom(Number(event.target.value))}
              />
              <span className={css.cropHint}>{t("settings.avatar.custom.cropHint")}</span>
            </div>

            <div className={css.cropActions}>
              <button
                type="button"
                className={css.secondaryBtn}
                disabled={uploading}
                onClick={clearDraft}
              >
                {t("settings.avatar.custom.cancel")}
              </button>
              <button
                type="button"
                className={css.primaryBtn}
                disabled={uploading}
                data-group-avatar-apply=""
                onClick={() => void handleApplyDraft()}
              >
                {uploading ? (
                  <>
                    <StateDot state="ongoing" />
                    <span>{t("settings.avatar.custom.applying")}</span>
                  </>
                ) : (
                  <span>{t("settings.avatar.custom.apply")}</span>
                )}
              </button>
            </div>
          </div>
        ) : (
          <>
            {currentCustom !== null && (
              <div className={css.customCurrentCard} data-group-avatar-custom-current="">
                <button
                  type="button"
                  className={clsx(
                    css.customCurrentPick,
                    selectedAvatar === currentCustom && css.customCurrentPickActive,
                  )}
                  aria-pressed={selectedAvatar === currentCustom}
                  data-group-avatar-option={currentCustom}
                  onClick={() => selectAvatarAndCancelUpload(currentCustom)}
                >
                  <GroupAvatarStack
                    members={members}
                    avatar={currentCustom}
                    hostId={room.remote?.hostId}
                    size="lg"
                  />
                  <span className={css.customCurrentMeta}>
                    <span className={css.modeTitle}>{t("settings.avatar.custom.current")}</span>
                  </span>
                  {selectedAvatar === currentCustom && (
                    <span className={css.modeCheck} aria-hidden="true">
                      <IconCheckOutlineRegular size={12} />
                    </span>
                  )}
                </button>
                <div className={css.customCurrentActions}>
                  <button
                    type="button"
                    className={css.secondaryBtn}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {t("settings.avatar.custom.replace")}
                  </button>
                  <button
                    type="button"
                    className={css.secondaryBtn}
                    data-group-avatar-reset=""
                    onClick={() => selectAvatarAndCancelUpload("mosaic")}
                  >
                    {t("settings.avatar.custom.reset")}
                  </button>
                </div>
              </div>
            )}

            <button
              type="button"
              className={clsx(css.dropZone, dragOver && css.dropZoneActive)}
              data-group-avatar-dropzone=""
              onClick={() => fileInputRef.current?.click()}
            >
              <span className={css.dropIcon} aria-hidden="true">
                <IconPlusOutlineRegular size={16} />
              </span>
              <span className={css.dropTitle}>{t("settings.avatar.custom.dropTitle")}</span>
              <span className={css.dropHint}>{t("settings.avatar.custom.dropHint")}</span>
            </button>
          </>
        )}
      </div>
    );
  };

  const autoTab = {
    value: "auto" as const,
    id: `${tabsId}-auto`,
    panelId: `${tabsId}-panel-auto`,
    label: t("settings.avatar.tab.auto"),
  };
  const otterTab = {
    value: "otter" as const,
    id: `${tabsId}-otter`,
    panelId: `${tabsId}-panel-otter`,
    label: t("settings.avatar.tab.otter"),
  };
  const studioTab = {
    value: "studio" as const,
    id: `${tabsId}-studio`,
    panelId: `${tabsId}-panel-studio`,
    label: t("settings.avatar.tab.studio"),
  };
  const tabItems = canUploadCustom
    ? ([
        autoTab,
        otterTab,
        studioTab,
        {
          value: "custom" as const,
          id: `${tabsId}-custom`,
          panelId: `${tabsId}-panel-custom`,
          label: t("settings.avatar.tab.custom"),
        },
      ] as const)
    : ([autoTab, otterTab, studioTab] as const);

  return (
    <>
      <div className={css.tabsWrap}>
        <SegmentedTabs<AvatarTab>
          label={t("settings.avatar")}
          value={effectiveTab}
          onChange={(next) => {
            setHoveredPresetId(null);
            onActiveTabChange(next);
          }}
          className={css.tabs}
          items={tabItems}
        />
      </div>

      <div
        id={`${tabsId}-panel-${effectiveTab}`}
        role="tabpanel"
        aria-labelledby={`${tabsId}-${effectiveTab}`}
        className={css.panelBody}
      >
        {effectiveTab === "auto" ? (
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
              onClick={() => selectAvatarAndCancelUpload("mosaic")}
            >
              <span className={css.modePreview}>
                <GroupAvatarStack
                  members={members}
                  avatar="mosaic"
                  hostId={room.remote?.hostId}
                  size="lg"
                />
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
              onClick={() => selectAvatarAndCancelUpload("stack")}
            >
              <span className={css.modePreview}>
                <GroupAvatarStack
                  members={members}
                  avatar="stack"
                  hostId={room.remote?.hostId}
                  size="sm"
                />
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
        ) : effectiveTab === "otter" ? (
          renderPresetGrid(
            BUILTIN_GROUP_AVATAR_OTTER_IDS,
            t("settings.avatar.group.otter"),
            "otter",
          )
        ) : effectiveTab === "studio" ? (
          renderPresetGrid(
            BUILTIN_GROUP_AVATAR_STUDIO_IDS,
            t("settings.avatar.group.studio"),
            "studio",
          )
        ) : (
          renderCustomTab()
        )}

        {errorText !== null && (
          <div className={css.errorText} role="alert" data-group-avatar-error="">
            {errorText}
          </div>
        )}
      </div>
    </>
  );
}

export interface GroupAvatarPickerContentProps {
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly groupStore: GroupStore;
  readonly onSaved?: (() => void) | undefined;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

/** Standalone group avatar picker body (reused inside mobile BottomSheet subview). */
export function GroupAvatarPickerContent({
  room,
  members,
  groupStore,
  onSaved,
  onNotify,
  t,
}: GroupAvatarPickerContentProps): ReactNode {
  const canUploadCustom = room.remote === undefined && isGroupAvatarUploadEnabled();
  const savedAvatar = resolveGroupRoomAvatar(room.avatar);
  const [activeTab, setActiveTab] = useState<AvatarTab>(() =>
    tabForGroupAvatar(savedAvatar, canUploadCustom),
  );
  const [pendingAvatar, setPendingAvatar] = useState<GroupRoomAvatar | null>(
    () => roomAvatarQueuesByStore.get(groupStore)?.get(room.roomId)?.pending ?? null,
  );
  const [errorText, setErrorText] = useState<string | null>(null);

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
    setActiveTab(tabForGroupAvatar(resolveGroupRoomAvatar(room.avatar), canUploadCustom));
    setErrorText(null);
  }, [room.roomId, room.avatar, canUploadCustom]);

  const selectAvatar = useCallback(
    (nextAvatar: GroupRoomAvatar): void => {
      if (nextAvatar === selectedAvatar) return;
      setErrorText(null);
      enqueueRoomAvatarSave(groupStore, room.roomId, nextAvatar);
    },
    [groupStore, room.roomId, selectedAvatar],
  );

  return (
    <div data-group-avatar-picker="embedded">
      <GroupAvatarPickerBody
        room={room}
        members={members}
        selectedAvatar={selectedAvatar}
        activeTab={activeTab}
        onActiveTabChange={setActiveTab}
        onSelectAvatar={selectAvatar}
        errorText={errorText}
        onErrorTextChange={setErrorText}
        onNotify={onNotify}
        pasteActive
        t={t}
      />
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
  const canUploadCustom = room.remote === undefined && isGroupAvatarUploadEnabled();
  const savedAvatar = resolveGroupRoomAvatar(room.avatar);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const [mounted, setMounted] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [activeTab, setActiveTab] = useState<AvatarTab>(() =>
    tabForGroupAvatar(savedAvatar, canUploadCustom),
  );
  const [pendingAvatar, setPendingAvatar] = useState<GroupRoomAvatar | null>(
    () => roomAvatarQueuesByStore.get(groupStore)?.get(room.roomId)?.pending ?? null,
  );
  const [errorText, setErrorText] = useState<string | null>(null);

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
      setActiveTab(tabForGroupAvatar(selectedAvatar, canUploadCustom));
      setErrorText(null);
    }
    setOpenState(!open);
  }, [open, selectedAvatar, canUploadCustom, setOpenState]);

  useEffect(() => {
    if (prevRoomIdRef.current === room.roomId) return;
    prevRoomIdRef.current = room.roomId;
    clearExitTimer();
    setOpenState(false);
    setMounted(false);
    setLeaving(false);
    setErrorText(null);
  }, [room.roomId, clearExitTimer, setOpenState]);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open) {
      clearExitTimer();
      if (!wasOpen) {
        setActiveTab(tabForGroupAvatar(selectedAvatar, canUploadCustom));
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
          <GroupAvatarStack
            members={members}
            avatar={selectedAvatar}
            hostId={room.remote?.hostId}
            size={triggerSize}
          />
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
          <GroupAvatarPickerBody
            room={room}
            members={members}
            selectedAvatar={selectedAvatar}
            activeTab={activeTab}
            onActiveTabChange={setActiveTab}
            onSelectAvatar={selectAvatar}
            errorText={errorText}
            onErrorTextChange={setErrorText}
            onNotify={onNotify}
            pasteActive={open}
            t={t}
          />
        </div>
      )}
    </span>
  );
}

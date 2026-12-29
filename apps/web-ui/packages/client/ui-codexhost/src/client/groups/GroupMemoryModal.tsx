/** Fallback docked side panel & expandable wide sheet wrapping `GroupSharedMemoryView` for hosts without `ui-sidebar-right` (such as Codex Desktop). */
import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import clsx from "clsx";
import { GROUP_MEMORY_MAX_BYTES } from "@codexhost/shared-contracts/group-chat";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupSharedMemoryView } from "./GroupSharedMemoryView.tsx";
import type { SessionCatalogLookup } from "../chat-links.ts";
import type { GroupStore } from "./store.ts";
import css from "./GroupMemoryModal.module.css";

const PANEL_WIDTH_STORAGE_KEY = "codexhost.groupMemory.panelWidth";
const DEFAULT_PANEL_WIDTH = 420;
const MIN_PANEL_WIDTH = 320;
const MAX_PANEL_WIDTH = 640;

function readStoredPanelWidth(): number {
  try {
    if (typeof localStorage === "undefined") return DEFAULT_PANEL_WIDTH;
    const raw = localStorage.getItem(PANEL_WIDTH_STORAGE_KEY);
    if (raw === null) return DEFAULT_PANEL_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_PANEL_WIDTH;
    return Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, Math.round(parsed)));
  } catch {
    return DEFAULT_PANEL_WIDTH;
  }
}

function writeStoredPanelWidth(width: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    /* ignore storage quota/private mode errors */
  }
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
  readonly onJumpThread?: ((threadId: string, fallbackThreadId?: string) => void) | undefined;
  readonly onOpenExternalLink?: ((href: string) => void) | undefined;
  readonly sessionCatalog?: SessionCatalogLookup | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupMemoryModal(props: GroupMemoryModalProps): ReactNode {
  if (!props.open) return null;
  return <GroupMemoryFallbackSurface {...props} />;
}

function GroupMemoryFallbackSurface({
  open,
  roomId,
  roomMemoryVersion,
  roomMemoryMaxBytes = GROUP_MEMORY_MAX_BYTES,
  canConfigureMaxBytes = false,
  groupStore,
  onClose,
  onNotify,
  onJumpThread,
  onOpenExternalLink,
  sessionCatalog,
  t,
}: GroupMemoryModalProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number>(() => readStoredPanelWidth());
  const [resizing, setResizing] = useState(false);
  const dragOriginRef = useRef<{ readonly x: number; readonly width: number } | null>(null);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || expanded) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = { x: event.clientX, width: panelWidth };
    setResizing(true);
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const origin = dragOriginRef.current;
    if (origin === null || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const delta = origin.x - event.clientX;
    const nextWidth = Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, origin.width + delta));
    setPanelWidth(Math.round(nextWidth));
  };

  const handleResizePointerEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const origin = dragOriginRef.current;
    if (origin === null) return;
    dragOriginRef.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const delta = origin.x - event.clientX;
    const finalWidth = Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, origin.width + delta));
    setPanelWidth(Math.round(finalWidth));
    writeStoredPanelWidth(finalWidth);
  };

  const view = (
    <GroupSharedMemoryView
      open={open}
      roomId={roomId}
      roomMemoryVersion={roomMemoryVersion}
      roomMemoryMaxBytes={roomMemoryMaxBytes}
      canConfigureMaxBytes={canConfigureMaxBytes}
      groupStore={groupStore}
      onNotify={onNotify}
      onJumpThread={onJumpThread}
      onOpenExternalLink={onOpenExternalLink}
      sessionCatalog={sessionCatalog}
      surface={expanded ? "modal" : "panel"}
      wide={expanded}
      expanded={expanded}
      onToggleExpand={() => setExpanded((prev) => !prev)}
      onClose={onClose}
      t={t}
    />
  );

  if (expanded) {
    return (
      <Modal
        open={open}
        headless
        onClose={onClose}
        title={t("memory.title")}
        className={css.expandedModal}
      >
        <div className={css.expandedSurface} data-group-memory-expanded="">
          {view}
        </div>
      </Modal>
    );
  }

  return (
    <aside
      className={clsx(css.dockedPanel, resizing && css.dockedPanelResizing)}
      style={{ width: `${panelWidth}px` }}
      aria-label={t("memory.title")}
      data-group-memory-panel=""
    >
      <div
        className={css.resizeHandle}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("memory.resizeAria")}
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={handleResizePointerEnd}
        onPointerCancel={handleResizePointerEnd}
      />
      <div className={css.dockedCard}>{view}</div>
    </aside>
  );
}

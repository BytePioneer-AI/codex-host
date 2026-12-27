/** Responsive layout tier, drawer toggling, and shortcut wiring for ArtifactViewer. */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ViewerLayoutTier } from "./ArtifactViewerBar.tsx";

function tierFromWidth(width: number, surface: "sidebar" | "main" | "sheet"): ViewerLayoutTier {
  if (surface === "sheet" || width < 460) return "narrow";
  if (width >= 1040) return "wide";
  return "medium";
}

export function useArtifactViewerChrome(options: {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly surface: "sidebar" | "main" | "sheet";
  readonly artifactId: string;
  readonly requestSeq: number;
  readonly mode: ArtifactViewerMode;
  readonly headingsCount: number;
  readonly canEdit: boolean;
  readonly onEnterEdit: () => void;
}) {
  const { rootRef, surface, artifactId, requestSeq, mode, headingsCount, canEdit, onEnterEdit } =
    options;
  const autoOpenedTocRef = useRef(false);
  const [containerWidth, setContainerWidth] = useState(
    surface === "sheet" ? 390 : surface === "main" ? 1120 : 600,
  );
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareAnchorEl, setShareAnchorEl] = useState<HTMLElement | null>(null);

  const layoutTier = tierFromWidth(containerWidth, surface);
  const canSplitEdit = containerWidth >= 900;

  useEffect(() => {
    const el = rootRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rootRef]);

  useEffect(() => {
    autoOpenedTocRef.current = false;
    setSelectedCommentId(null);
    setShareOpen(false);
  }, [artifactId, requestSeq]);

  useEffect(() => {
    if (
      !autoOpenedTocRef.current &&
      layoutTier === "wide" &&
      mode === "read" &&
      headingsCount >= 2
    ) {
      autoOpenedTocRef.current = true;
      setOutlineOpen(true);
    }
  }, [headingsCount, layoutTier, mode]);

  useEffect(() => {
    if (!canEdit || mode !== "read") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "e") return;
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (rootRef.current !== null && target !== null && !rootRef.current.contains(target)) return;
      event.preventDefault();
      onEnterEdit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canEdit, mode, onEnterEdit, rootRef]);

  const toggleDrawer = useCallback(
    (which: "outline" | "history" | "comments") => {
      if (which === "outline") {
        setOutlineOpen((prev) => {
          const next = !prev;
          if (next && layoutTier !== "wide") {
            setHistoryOpen(false);
            setCommentsOpen(false);
          }
          return next;
        });
      } else if (which === "history") {
        setHistoryOpen((prev) => {
          const next = !prev;
          if (next) {
            setCommentsOpen(false);
            if (layoutTier !== "wide") setOutlineOpen(false);
          }
          return next;
        });
      } else {
        setCommentsOpen((prev) => {
          const next = !prev;
          if (next) {
            setHistoryOpen(false);
            if (layoutTier !== "wide") setOutlineOpen(false);
          }
          return next;
        });
      }
    },
    [layoutTier],
  );

  const openCommentInDrawer = useCallback((id: string) => {
    setSelectedCommentId(id);
    setCommentsOpen(true);
    setHistoryOpen(false);
  }, []);

  return {
    containerWidth,
    layoutTier,
    canSplitEdit,
    outlineOpen,
    setOutlineOpen,
    historyOpen,
    setHistoryOpen,
    commentsOpen,
    setCommentsOpen,
    selectedCommentId,
    setSelectedCommentId,
    shareOpen,
    setShareOpen,
    shareAnchorEl,
    setShareAnchorEl,
    toggleDrawer,
    openCommentInDrawer,
  };
}

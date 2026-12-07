/** Compact glassmorphic popover previewing and copying an AI Role prompt. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconSparkleRegular,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { copyText } from "../api.ts";
import css from "./RolePromptPopover.module.css";

export interface RolePromptPopoverProps {
  readonly kind: "create" | "optimize";
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerLabel: string;
  readonly triggerClassName?: string | undefined;
  readonly triggerIconSize?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly preferredSide: "bottom" | "top";
  readonly preferredAlign: "start" | "end";
  readonly guide: string;
  readonly promptText: string;
  readonly copyLabel: string;
  readonly copiedLabel: string;
  readonly closeLabel: string;
  readonly copyFailedLabel: string;
  readonly onCopyError?: ((message: string) => void) | undefined;
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
  readonly ready: boolean;
}

const VIEWPORT_MARGIN = 12;
const TRIGGER_GAP = 8;

export function RolePromptPopover({
  kind,
  open,
  onOpenChange,
  triggerLabel,
  triggerClassName,
  triggerIconSize = 13,
  disabled = false,
  preferredSide,
  preferredAlign,
  guide,
  promptText,
  copyLabel,
  copiedLabel,
  closeLabel,
  copyFailedLabel,
  onCopyError,
}: RolePromptPopoverProps): ReactNode {
  const portalContainer = usePortalContainer();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [copied, setCopied] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords>({ top: 0, left: 0, ready: false });

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setCopied(false);
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    }
  }, [open]);

  useEffect(() => {
    setCopied(false);
  }, [promptText]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    const rect = trigger.getBoundingClientRect();
    const panelRect = popover.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(panelRect.width || 368, vw - VIEWPORT_MARGIN * 2);
    const height = panelRect.height || 240;

    const idealLeft = preferredAlign === "end" ? rect.right - width : rect.left;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(idealLeft, vw - width - VIEWPORT_MARGIN));

    const spaceBelow = vh - rect.bottom - TRIGGER_GAP - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - TRIGGER_GAP - VIEWPORT_MARGIN;
    let side = preferredSide;
    if (side === "top" && spaceAbove < height && spaceBelow > spaceAbove) {
      side = "bottom";
    } else if (side === "bottom" && spaceBelow < height && spaceAbove > spaceBelow) {
      side = "top";
    }

    const rawTop = side === "top" ? rect.top - TRIGGER_GAP - height : rect.bottom + TRIGGER_GAP;
    const top = Math.max(VIEWPORT_MARGIN, Math.min(rawTop, vh - height - VIEWPORT_MARGIN));
    setCoords({ top: Math.round(top), left: Math.round(left), ready: true });
  }, [preferredAlign, preferredSide]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onRelayout = () => updatePosition();
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
    };
  }, [open, updatePosition, guide, promptText]);

  useEffect(() => {
    if (!open) return;
    const doc = triggerRef.current?.ownerDocument ?? document;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      if (
        (popoverRef.current !== null && path.includes(popoverRef.current)) ||
        (triggerRef.current !== null && path.includes(triggerRef.current))
      ) {
        return;
      }
      const targetNode = event.target as Node | null;
      if (!targetNode) return;
      if (popoverRef.current?.contains(targetNode) || triggerRef.current?.contains(targetNode)) {
        return;
      }
      onOpenChange(false);
    };
    doc.addEventListener("keydown", onKeyDown, true);
    doc.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, onOpenChange]);

  const handleCopy = async () => {
    try {
      await copyText(promptText);
      setCopied(true);
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 2_000);
    } catch {
      onCopyError?.(copyFailedLabel);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={clsx(triggerClassName, open && css.triggerActive)}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        data-role-prompt-trigger={kind}
        onClick={() => onOpenChange(!open)}
      >
        <IconSparkleRegular size={triggerIconSize} />
        <span>{triggerLabel}</span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className={clsx(css.popover, coords.ready && css.popoverReady)}
            style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
            role="dialog"
            aria-label={triggerLabel}
            data-menu-popup=""
            data-role-prompt-popover={kind}
          >
            <div className={css.guideRow}>
              <p className={css.guideText}>{guide}</p>
              <button
                type="button"
                className={css.closeButton}
                aria-label={closeLabel}
                onClick={() => onOpenChange(false)}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            </div>

            <div className={css.previewBox}>
              <pre className={css.previewText}>{promptText}</pre>
            </div>

            <div className={css.footer}>
              <button
                type="button"
                className={clsx(css.copyButton, copied && css.copyButtonCopied)}
                data-role-prompt-copy={kind}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <IconCheckOutlineRegular size={13} />
                ) : (
                  <IconCopyOutlineRegular size={13} />
                )}
                <span>{copied ? copiedLabel : copyLabel}</span>
              </button>
            </div>
          </div>,
          portalContainer,
        )}
    </>
  );
}

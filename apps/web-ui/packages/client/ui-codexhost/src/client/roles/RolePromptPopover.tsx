/** Dimensional collectible-studio popover previewing and copying an AI Role prompt. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  focusWithoutRing,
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
  readonly accent?: string | undefined;
  readonly onCopyError?: ((message: string) => void) | undefined;
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
  readonly side: "top" | "bottom";
  readonly ready: boolean;
}

const VIEWPORT_MARGIN = 12;
const TRIGGER_GAP = 10;
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';

function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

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
  accent,
  onCopyError,
}: RolePromptPopoverProps): ReactNode {
  const portalContainer = usePortalContainer();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const promptTextRef = useRef(promptText);
  promptTextRef.current = promptText;
  const copyRequestIdRef = useRef(0);
  const wasOpenRef = useRef(false);
  const skipReturnFocusRef = useRef(false);

  const [copied, setCopied] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords>({
    top: 0,
    left: 0,
    side: preferredSide,
    ready: false,
  });

  useEffect(() => {
    return () => {
      copyRequestIdRef.current += 1;
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      copyRequestIdRef.current += 1;
      setCopied(false);
      setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    }
  }, [open]);

  useEffect(() => {
    copyRequestIdRef.current += 1;
    setCopied(false);
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, [promptText]);

  useLayoutEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      skipReturnFocusRef.current = false;
      const popover = popoverRef.current;
      if (popover !== null) {
        const doc = popover.ownerDocument;
        if (!popover.contains(deepActiveElement(doc))) {
          focusWithoutRing(popover, { preventScroll: true });
        }
      }
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const shouldSkip = skipReturnFocusRef.current;
    skipReturnFocusRef.current = false;
    if (!shouldSkip && triggerRef.current !== null && triggerRef.current.isConnected) {
      focusWithoutRing(triggerRef.current, { preventScroll: true });
    }
  }, [open]);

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
    setCoords({ top: Math.round(top), left: Math.round(left), side, ready: true });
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
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        return;
      }
      if (event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return;
      const popover = popoverRef.current;
      if (popover === null) return;
      const items = [...popover.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (item) => !item.closest("[inert], [hidden]"),
      );
      if (items.length === 0) {
        event.preventDefault();
        event.stopPropagation();
        popover.focus({ preventScroll: true });
        return;
      }
      const active = deepActiveElement(doc);
      const first = items[0]!;
      const last = items.at(-1)!;
      if (active === popover || !popover.contains(active)) {
        event.preventDefault();
        event.stopPropagation();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        event.stopPropagation();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        event.stopPropagation();
        first.focus();
      }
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
      const targetElement = targetNode instanceof Element ? targetNode : targetNode.parentElement;
      skipReturnFocusRef.current = targetElement?.closest(FOCUSABLE_SELECTOR) !== null;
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
    const requestId = ++copyRequestIdRef.current;
    const textToCopy = promptText;
    try {
      await copyText(textToCopy);
      if (
        copyRequestIdRef.current !== requestId ||
        !openRef.current ||
        promptTextRef.current !== textToCopy
      ) {
        return;
      }
      setCopied(true);
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 2_000);
    } catch {
      if (
        copyRequestIdRef.current !== requestId ||
        !openRef.current ||
        promptTextRef.current !== textToCopy
      ) {
        return;
      }
      onCopyError?.(copyFailedLabel);
    }
  };

  const accentStyle: CSSProperties | undefined =
    accent !== undefined
      ? ({ ["--popover-accent" as string]: accent } as CSSProperties)
      : undefined;

  const popoverStyle: CSSProperties = {
    top: `${coords.top}px`,
    left: `${coords.left}px`,
    ...(accent !== undefined ? { ["--popover-accent" as string]: accent } : {}),
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={clsx(triggerClassName, open && css.triggerActive)}
        style={accentStyle}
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
            tabIndex={-1}
            className={clsx(css.popover, coords.ready && css.popoverReady)}
            style={popoverStyle}
            role="dialog"
            aria-label={triggerLabel}
            data-menu-popup=""
            data-role-prompt-popover={kind}
            data-side={coords.side}
            data-align={preferredAlign}
          >
            <div className={css.surfaceClip} aria-hidden="true">
              <div className={css.auraWash} />
              <div className={css.dotGrid} />
              <div className={css.innerRim} />
            </div>

            <div className={css.header}>
              <div className={css.headerTop}>
                <div className={css.titleGroup}>
                  <span className={css.titleBadge} aria-hidden="true">
                    <IconSparkleRegular size={13} />
                  </span>
                  <span className={css.title}>{triggerLabel}</span>
                </div>
                <button
                  type="button"
                  className={css.closeButton}
                  aria-label={closeLabel}
                  onClick={() => onOpenChange(false)}
                >
                  <IconCloseOutlineRegular size={12} />
                </button>
              </div>
              <p className={css.guideText}>{guide}</p>
            </div>

            <div className={css.body}>
              <div className={css.previewBox}>
                <pre className={css.previewText}>{promptText}</pre>
              </div>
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

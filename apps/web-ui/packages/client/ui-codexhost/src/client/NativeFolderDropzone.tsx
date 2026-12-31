/**
 * Native desktop-shell dashed folder dropzone card and smooth `grid-template-rows`
 * disclosure container used inside `RemoteWorkspaceDialog`.
 */
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type TransitionEvent,
} from "react";
import clsx from "clsx";
import { IconProjectAddOutlineRegular, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import css from "./RemoteWorkspaceDialog.module.css";

type DisclosurePhase = "closed" | "entering" | "open" | "closing";

const DISCLOSURE_CLOSE_FALLBACK_MS = 240;

function shouldSkipDisclosureMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface NativeFolderDropzoneProps {
  readonly disabled: boolean;
  readonly picking: boolean;
  readonly dragActive: boolean;
  readonly dropSupported: boolean;
  readonly onClick: () => void;
  readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  readonly t: TranslateNS<"codexhostImport">;
}

/**
 * Full-card clickable dashed hairline picker zone shown on local desktop-shell hosts.
 * Supports clicking, keyboard activation, native picking indicator, and folder drag-and-drop.
 */
export function NativeFolderDropzone({
  disabled,
  picking,
  dragActive,
  dropSupported,
  onClick,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  t,
}: NativeFolderDropzoneProps): ReactNode {
  return (
    <button
      type="button"
      className={css.nativeDropzone}
      disabled={disabled}
      aria-busy={picking || undefined}
      data-create-workspace-add-folder=""
      data-native-dropzone=""
      data-drag-active={dragActive ? "true" : undefined}
      data-picking={picking ? "true" : undefined}
      onClick={onClick}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <span className={css.nativeDropBadge} aria-hidden="true">
        {picking ? (
          <StateDot state="ongoing" size={18} inheritColor />
        ) : (
          <IconProjectAddOutlineRegular size={20} className={css.nativeDropIcon} />
        )}
      </span>
      <span className={css.nativeDropCopy}>
        <span className={css.nativeDropTitle}>
          {picking
            ? t("createWorkspace.choosingFolder")
            : dragActive
              ? t("createWorkspace.dropFolderActive")
              : t("createWorkspace.chooseFolder")}
        </span>
        {dropSupported && !picking && (
          <span className={css.nativeDropHint} data-native-drop-hint="">
            {t("createWorkspace.dropFolderHint")}
          </span>
        )}
      </span>
    </button>
  );
}

export interface BrowserDisclosureProps {
  readonly open: boolean;
  /** Changing this key immediately resets the disclosure without running an exit animation. */
  readonly resetKey: string;
  readonly children: ReactNode;
}

/**
 * Smooth `grid-template-rows` + `opacity` disclosure wrapper for the inline
 * `WorkspaceDirectoryBrowser` fallback panel. Honors `prefers-reduced-motion`.
 */
export function BrowserDisclosure({ open, resetKey, children }: BrowserDisclosureProps): ReactNode {
  const [phase, setPhase] = useState<DisclosurePhase>(() => (open ? "open" : "closed"));
  const [prevOpen, setPrevOpen] = useState(open);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const retainedChildrenRef = useRef<ReactNode>(open ? children : null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  let effectivePhase = phase;
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPrevOpen(open);
    effectivePhase = open ? "open" : "closed";
    retainedChildrenRef.current = open ? children : null;
    if (phase !== effectivePhase) setPhase(effectivePhase);
  } else if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      effectivePhase = shouldSkipDisclosureMotion() ? "open" : "entering";
      retainedChildrenRef.current = children;
    } else if (shouldSkipDisclosureMotion() || retainedChildrenRef.current === null) {
      effectivePhase = "closed";
      retainedChildrenRef.current = null;
    } else {
      effectivePhase = "closing";
    }
    if (phase !== effectivePhase) setPhase(effectivePhase);
  } else if (open) {
    retainedChildrenRef.current = children;
  }

  useEffect(() => {
    if (effectivePhase === "entering") {
      let innerFrame = 0;
      const outerFrame = requestAnimationFrame(() => {
        panelRef.current?.getBoundingClientRect();
        innerFrame = requestAnimationFrame(() => {
          setPhase("open");
        });
      });
      return () => {
        cancelAnimationFrame(outerFrame);
        cancelAnimationFrame(innerFrame);
      };
    }

    if (effectivePhase === "closing") {
      const timer = window.setTimeout(() => {
        retainedChildrenRef.current = null;
        setPhase("closed");
      }, DISCLOSURE_CLOSE_FALLBACK_MS);
      return () => {
        window.clearTimeout(timer);
      };
    }

    return undefined;
  }, [effectivePhase]);

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>): void => {
    if (
      effectivePhase !== "closing" ||
      event.target !== event.currentTarget ||
      event.propertyName !== "grid-template-rows"
    ) {
      return;
    }
    retainedChildrenRef.current = null;
    setPhase("closed");
  };

  if (effectivePhase === "closed") return null;

  const isClosing = effectivePhase === "closing";
  const content = isClosing ? retainedChildrenRef.current : children;
  if (content === null || content === undefined) return null;

  return (
    <div
      ref={panelRef}
      className={clsx(css.browserDisclosure, isClosing && css.browserDisclosureClosing)}
      data-phase={effectivePhase}
      data-browser-disclosure=""
      aria-hidden={isClosing || undefined}
      inert={isClosing || undefined}
      onTransitionEnd={handleTransitionEnd}
    >
      <div className={css.browserDisclosureInner}>{content}</div>
    </div>
  );
}

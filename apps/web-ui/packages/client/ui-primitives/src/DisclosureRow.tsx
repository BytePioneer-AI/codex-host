import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type TransitionEvent,
} from "react";
import clsx from "clsx";
import { IconChevronDownOutlineRegular } from "./icons/index.tsx";
import { TextShimmer } from "./TextShimmer.tsx";
import css from "./DisclosureRow.module.css";

type DisclosurePhase = "closed" | "entering" | "open" | "closing";

const CLOSE_FALLBACK_MS = 230;

function prefersReducedMotion(): boolean {
  const shimmerActive = shimmer ?? running;
  const hasTrailingMeta = hasRenderableContent(trailingMeta);

  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function hasRenderableContent(node: ReactNode): boolean {
  return node !== null && node !== undefined && node !== false;
}

/** Shared 24px process row: tertiary text and icons, secondary on hover. */
export interface DisclosureRowProps {
  icon: ReactNode;
  title: string;
  open: boolean;
  expandable: boolean;
  onToggle: () => void;
  /** Whether the owning operation is running. */
  running?: boolean | undefined;
  /**
   * Whether to animate the header with TextShimmer. Decoupled from `running` so
   * multi-row views can grant shimmer to one active focus row; defaults to `running`.
   */
  shimmer?: boolean | undefined;
  /** Static trailing metadata rendered outside TextShimmer (never swept by shimmer). */
  trailingMeta?: ReactNode | undefined;
  /** Makes the complete title row the disclosure target. */
  expandOnRowClick?: boolean | undefined;
  /** Replaces the collapsed icon with a chevron while the row is hovered. */
  previewChevron?: boolean | undefined;
  /** Keeps `collapsedContent` inline while open. */
  keepContentWhenOpen?: boolean | undefined;
  collapsedContent?: ReactNode;
  children?: ReactNode;
  className?: string | undefined;
  rowClassName?: string | undefined;
  /** Sizing class for the header text area, beside the leading icon. */
  contentClassName?: string | undefined;
  /** Layout class shared by the header text and its decorative copy. */
  contentLayoutClassName?: string | undefined;
  leadingClassName?: string | undefined;
  chevronClassName?: string | undefined;
  titleClassName?: string | undefined;
}

/**
 * Render one disclosure header and its controlled expanded content.
 * Shallow prop comparison requires stable callbacks and React nodes to skip unchanged renders.
 * @param props - Visual content, controlled state, and interaction policy.
 * @returns the disclosure row.
 */
export const DisclosureRow = memo(function DisclosureRow({
  icon,
  title,
  open,
  expandable,
  onToggle,
  running = false,
  shimmer,
  trailingMeta,
  expandOnRowClick = false,
  previewChevron = expandable,
  keepContentWhenOpen = false,
  collapsedContent,
  children,
  className,
  rowClassName,
  contentClassName,
  contentLayoutClassName,
  leadingClassName,
  chevronClassName,
  titleClassName,
}: DisclosureRowProps) {
  const [phase, setPhase] = useState<DisclosurePhase>(() => (open ? "open" : "closed"));
  const prevOpenRef = useRef(open);
  const retainedChildrenRef = useRef<ReactNode>(open ? children : null);
  const panelRef = useRef<HTMLDivElement>(null);

  if (open && hasRenderableContent(children)) {
    retainedChildrenRef.current = children;
  }

  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open === wasOpen) return;

    if (open) {
      if (prefersReducedMotion() || !hasRenderableContent(children)) {
        setPhase("open");
      } else {
        setPhase("entering");
      }
      return;
    }

    if (prefersReducedMotion() || !hasRenderableContent(retainedChildrenRef.current)) {
      retainedChildrenRef.current = null;
      setPhase("closed");
    } else {
      setPhase("closing");
    }
  }, [open, children]);

  useEffect(() => {
    if (phase === "entering") {
      let innerFrame = 0;
      const outerFrame = requestAnimationFrame(() => {
        // Force style flush on the 0fr entering state before advancing to 1fr.
        panelRef.current?.getBoundingClientRect();
        innerFrame = requestAnimationFrame(() => {
          setPhase("open");
        });
      });
      const shimmerActive = shimmer ?? running;
      const hasTrailingMeta = hasRenderableContent(trailingMeta);

      return () => {
        cancelAnimationFrame(outerFrame);
        cancelAnimationFrame(innerFrame);
      };
    }

    if (phase === "closing") {
      const timer = setTimeout(() => {
        retainedChildrenRef.current = null;
        setPhase("closed");
      }, CLOSE_FALLBACK_MS);
      const shimmerActive = shimmer ?? running;
      const hasTrailingMeta = hasRenderableContent(trailingMeta);

      return () => {
        clearTimeout(timer);
      };
    }

    return undefined;
  }, [phase]);

  const handlePanelTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (
      phase !== "closing" ||
      event.target !== event.currentTarget ||
      event.propertyName !== "grid-template-rows"
    ) {
      return;
    }
    retainedChildrenRef.current = null;
    setPhase("closed");
  };

  const rowExpands = expandable && expandOnRowClick;
  const toggleFromLeading = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onToggle();
  };
  const toggleFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!rowExpands || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    onToggle();
  };

  const leading = expandable ? (
    <>
      <span className={css.iconIdle}>{icon}</span>
      <IconChevronDownOutlineRegular
        className={clsx(chevronClassName, css.chevron)}
        aria-hidden="true"
      />
    </>
  ) : (
    icon
  );

  const panelContent = phase === "closing" ? retainedChildrenRef.current : children;
  const showPanel = phase !== "closed" && hasRenderableContent(panelContent);
  const isClosing = phase === "closing";

  const shimmerActive = shimmer ?? running;
  const hasTrailingMeta = hasRenderableContent(trailingMeta);

  return (
    <div
      className={clsx(css.root, className)}
      data-open={open || undefined}
      data-preview-chevron={(expandable && previewChevron) || undefined}
    >
      <div
        className={clsx(css.row, rowClassName)}
        data-disclosure-row
        data-expandable={rowExpands || undefined}
        role={rowExpands ? "button" : undefined}
        tabIndex={rowExpands ? 0 : undefined}
        aria-expanded={rowExpands ? open : undefined}
        onClick={rowExpands ? onToggle : undefined}
        onKeyDown={rowExpands ? toggleFromKeyboard : undefined}
      >
        {expandable && !rowExpands ? (
          <button
            type="button"
            className={clsx(css.leading, leadingClassName)}
            aria-label={title}
            aria-expanded={open}
            onClick={toggleFromLeading}
          >
            {leading}
          </button>
        ) : (
          <span className={clsx(css.leading, leadingClassName)}>{leading}</span>
        )}
        <TextShimmer
          active={shimmerActive}
          className={clsx(css.content, contentClassName)}
          contentClassName={contentLayoutClassName}
        >
          <TextShimmer className={clsx(css.title, titleClassName)}>{title}</TextShimmer>
          {(keepContentWhenOpen || !open) && collapsedContent}
        </TextShimmer>
        {hasTrailingMeta && <span className={css.trailingMeta}>{trailingMeta}</span>}
      </div>
      {showPanel && (
        <div
          ref={panelRef}
          className={css.panel}
          data-phase={phase}
          aria-hidden={isClosing || undefined}
          inert={isClosing || undefined}
          onTransitionEnd={handlePanelTransitionEnd}
        >
          <div className={css.panelInner}>{panelContent}</div>
        </div>
      )}
    </div>
  );
});

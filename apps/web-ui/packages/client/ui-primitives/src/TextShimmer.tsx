/** Text activity animation shared by a row and its nested text fragments. */
import { createContext, memo, useContext, type ReactNode } from "react";
import clsx from "clsx";
import css from "./TextShimmer.module.css";

const InsideTextShimmer = createContext(false);

/** Text and activity supplied by the owning row. */
export interface TextShimmerProps {
  /** Text or presentational children with text in nested TextShimmer instances. */
  children: ReactNode;
  /** Whether to animate; nested instances share the containing row's activity. */
  active?: boolean | undefined;
  className?: string | undefined;
  /** Layout class applied to the content wrapper. */
  contentClassName?: string | undefined;
}

function TextContent({ children, className }: Pick<TextShimmerProps, "children" | "className">) {
  return <span className={clsx(css.text, className)}>{children}</span>;
}

/**
 * Render text with a stepped compositor opacity cadence while retaining selectable,
 * accessible content. Nested instances inherit the outer animation so a row pulses
 * as one unit alongside any `[data-shimmer-decoration]` separators inside it.
 * @param props - localized text, running state, and owner styling.
 * @returns retained text with optional stepped activity pulse.
 */
export const TextShimmer = memo(function TextShimmer({
  children,
  active = false,
  className,
  contentClassName,
}: TextShimmerProps) {
  const nested = useContext(InsideTextShimmer);
  if (nested) return <TextContent className={className}>{children}</TextContent>;
  const content = typeof children === "string" ? <TextContent>{children}</TextContent> : children;
  return (
    <span className={clsx(css.root, className)} data-shimmer={active || undefined}>
      <InsideTextShimmer.Provider value>
        <span className={clsx(css.content, contentClassName)}>{content}</span>
      </InsideTextShimmer.Provider>
    </span>
  );
});

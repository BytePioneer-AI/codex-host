/** Text activity animation shared by a row and its nested text fragments. */
import { createContext, memo, useContext, type ReactNode } from "react";
import clsx from "clsx";
import css from "./TextShimmer.module.css";

type TextShimmerContextMode = "none" | "base" | "overlay";

const TextShimmerMode = createContext<TextShimmerContextMode>("none");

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

function TextContent({
  children,
  className,
  overlay = false,
}: Pick<TextShimmerProps, "children" | "className"> & { readonly overlay?: boolean }) {
  if (overlay && (typeof children === "string" || typeof children === "number")) {
    return <span className={clsx(css.text, className)} data-shimmer-text={String(children)} />;
  }
  return <span className={clsx(css.text, className)}>{children}</span>;
}

/**
 * Render text with a GPU-composited horizontal shimmer sweep while retaining
 * selectable, accessible content. Nested instances inherit the outer shimmer state
 * while leaving `[data-shimmer-decoration]` separators crisp and unobscured.
 *
 * Active rows render an inert `aria-hidden` overlay whose opposing `transform`
 * animations slide a static mask across pseudo-element text (`attr(data-shimmer-text)`),
 * avoiding main-thread `background-position` repaints and duplicated `textContent`.
 * @param props - localized text, running state, and owner styling.
 * @returns retained text with optional GPU-composited horizontal shimmer sweep.
 */
export const TextShimmer = memo(function TextShimmer({
  children,
  active = false,
  className,
  contentClassName,
}: TextShimmerProps) {
  const mode = useContext(TextShimmerMode);
  if (mode !== "none") {
    return (
      <TextContent className={className} overlay={mode === "overlay"}>
        {children}
      </TextContent>
    );
  }
  const isPrimitiveText = typeof children === "string" || typeof children === "number";
  const baseContent = isPrimitiveText ? <TextContent>{children}</TextContent> : children;
  const overlayContent = isPrimitiveText ? <TextContent overlay>{children}</TextContent> : children;
  return (
    <span className={clsx(css.root, className)} data-shimmer={active || undefined}>
      <TextShimmerMode.Provider value="base">
        <span className={clsx(css.content, contentClassName)}>{baseContent}</span>
      </TextShimmerMode.Provider>
      {active ? (
        <span className={css.decoration} aria-hidden="true" inert>
          <span className={css.sweep}>
            <span className={css.highlight}>
              <TextShimmerMode.Provider value="overlay">
                <span className={clsx(css.content, contentClassName)}>{overlayContent}</span>
              </TextShimmerMode.Provider>
            </span>
          </span>
        </span>
      ) : null}
    </span>
  );
});

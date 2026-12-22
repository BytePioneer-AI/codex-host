/**
 * Shared settings page layout primitives: SettingsPage, SettingsGroup, SettingsRow.
 * Enforces the centered 680px column, hairline-elevated group cards, compact row
 * rhythm, and full-bleed expanded subform continuation zones across settings pages.
 */

import { useId, type HTMLAttributes, type ReactNode } from "react";
import clsx from "clsx";
import css from "./SettingsLayout.module.css";

/** Page shell with centered content column (660px default or 820px wide) and title/description header. */
export interface SettingsPageProps {
  /** Page heading (20px/600). */
  title: ReactNode;
  /** Optional subtitle below the title (13px secondary). */
  description?: ReactNode;
  /** Optional trailing header actions. */
  actions?: ReactNode;
  /** Content column width tier: `"default"` (660px) or `"wide"` (820px). */
  width?: "default" | "wide" | undefined;
  /** Page sections (typically SettingsGroup children). */
  children: ReactNode;
  /** Optional class on the outer page container. */
  className?: string | undefined;
}

/**
 * Render a centered settings page column with title, optional description, and grouped sections.
 */
export function SettingsPage({
  title,
  description,
  actions,
  width = "default",
  children,
  className,
}: SettingsPageProps) {
  return (
    <div className={clsx(css.page, width === "wide" && css.pageWide, className)}>
      <header className={css.pageHeader}>
        <div className={css.pageHeading}>
          <h2 className={css.pageTitle}>{title}</h2>
          {description != null && <p className={css.pageDescription}>{description}</p>}
        </div>
        {actions != null && <div className={css.pageActions}>{actions}</div>}
      </header>
      <div className={css.pageBody}>{children}</div>
    </div>
  );
}

/** Grouped settings card with optional heading above and optional caption below. */
export interface SettingsGroupProps {
  /** Optional group title above the card (14px/500). */
  title?: ReactNode;
  /** Optional explanatory note below the card (12px tertiary). */
  description?: ReactNode;
  /** Accessible label when title is omitted. */
  "aria-label"?: string | undefined;
  /** Rows inside the card (SettingsRow elements or slot wrappers). */
  children: ReactNode;
  /** Optional class on the outer section element. */
  className?: string | undefined;
  /** Optional class on the card container. */
  cardClassName?: string | undefined;
}

/**
 * Render a settings group section with hairline-elevated card and inset row dividers.
 */
export function SettingsGroup({
  title,
  description,
  "aria-label": ariaLabel,
  children,
  className,
  cardClassName,
}: SettingsGroupProps) {
  const titleId = useId();
  return (
    <section
      className={clsx(css.group, className)}
      aria-labelledby={title != null ? titleId : undefined}
      aria-label={title == null ? ariaLabel : undefined}
    >
      {title != null && (
        <h3 className={css.groupTitle} id={titleId}>
          {title}
        </h3>
      )}
      <div className={clsx(css.card, cardClassName)}>{children}</div>
      {description != null && <p className={css.groupDescription}>{description}</p>}
    </section>
  );
}

/** Single settings row with title, optional description, right control slot, and optional expanded panel. */
export interface SettingsRowProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "title" | "children"
> {
  /** Primary row label (13px/500). */
  title: ReactNode;
  /** Optional id for the title element (for aria-labelledby bindings). */
  titleId?: string | undefined;
  /** Optional inline badge or metadata rendered beside the title. */
  titleAccessory?: ReactNode;
  /** Optional secondary description below the title (12px tertiary). */
  description?: ReactNode;
  /** Optional id for the description element (for aria-describedby bindings). */
  descriptionId?: string | undefined;
  /** Visual tone for the description text. */
  descriptionTone?: "default" | "error" | undefined;
  /** Optional ARIA role on the description element (e.g. "alert" or "status"). */
  descriptionRole?: "alert" | "status" | undefined;
  /** Right-side control slot (dropdown trigger, button, Switch, segmented control). */
  control?: ReactNode;
  /** Row layout: 'horizontal' (default) aligns control beside text; 'vertical' stacks children below header. */
  layout?: "horizontal" | "vertical" | undefined;
  /** Optional content rendered inside the main row (below text/header in vertical layout, or full-width footer notice). */
  children?: ReactNode;
  /** Optional full-bleed continuation panel below the row with top hairline and subtle subpanel fill. */
  expanded?: ReactNode;
  /** When true, omits default padding on the expanded container for animated collapse wrappers. */
  expandedFlush?: boolean | undefined;
  /** Optional class on the main row container. */
  mainClassName?: string | undefined;
  /** Optional class on the right control slot container. */
  controlClassName?: string | undefined;
  /** Optional class on the expanded continuation container. */
  expandedClassName?: string | undefined;
}

/**
 * Render one settings row inside a SettingsGroup card.
 */
export function SettingsRow({
  title,
  titleId,
  titleAccessory,
  description,
  descriptionId,
  descriptionTone = "default",
  descriptionRole,
  control,
  layout = "horizontal",
  children,
  expanded,
  expandedFlush = false,
  className,
  mainClassName,
  controlClassName,
  expandedClassName,
  onClick,
  ...rest
}: SettingsRowProps) {
  const textNode = (
    <div className={css.rowText}>
      {titleAccessory != null ? (
        <div className={css.rowTitleLine}>
          <div className={css.rowTitle} id={titleId}>
            {title}
          </div>
          {titleAccessory}
        </div>
      ) : (
        <div className={css.rowTitle} id={titleId}>
          {title}
        </div>
      )}
      {description != null && description !== "" && (
        <div
          className={clsx(
            css.rowDescription,
            descriptionTone === "error" && css.rowDescriptionError,
          )}
          id={descriptionId}
          role={descriptionRole}
        >
          {description}
        </div>
      )}
    </div>
  );

  return (
    <div className={clsx(css.row, layout === "vertical" && css.rowVertical, className)} {...rest}>
      <div className={clsx(css.rowMain, mainClassName)} onClick={onClick}>
        {layout === "vertical" ? (
          <>
            {control != null ? (
              <div className={css.rowHeader}>
                {textNode}
                <div className={clsx(css.rowControl, controlClassName)}>{control}</div>
              </div>
            ) : (
              textNode
            )}
            {children != null && <div className={css.rowBody}>{children}</div>}
          </>
        ) : (
          <>
            {textNode}
            {control != null && (
              <div className={clsx(css.rowControl, controlClassName)}>{control}</div>
            )}
            {children}
          </>
        )}
      </div>
      {expanded != null && (
        <div
          className={clsx(
            css.rowExpanded,
            expandedFlush && css.rowExpandedFlush,
            expandedClassName,
          )}
        >
          {expanded}
        </div>
      )}
    </div>
  );
}

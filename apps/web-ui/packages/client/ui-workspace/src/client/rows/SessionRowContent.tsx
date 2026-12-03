/** Identity and single-line title shared by sidebar rows and lightweight session navigation. */
import type { MouseEventHandler, ReactNode } from "react";
import css from "./Rows.module.css";

export function SessionRowContent({
  identity,
  ambient,
  titlePrefix,
  title,
  onIdentityClick,
  identityLabel,
  identityControls,
  identityExpanded,
  children,
}: {
  identity: ReactNode;
  ambient?: ReactNode;
  titlePrefix?: ReactNode;
  title: string;
  /** Set on rows that fold: the icon then toggles instead of opening the session. */
  onIdentityClick?: MouseEventHandler<HTMLElement>;
  identityLabel?: string | undefined;
  identityControls?: string | undefined;
  identityExpanded?: boolean | undefined;
  children?: ReactNode;
}) {
  const content = (
    <>
      {identity}
      <span className={css.statusOverlay}>{ambient}</span>
    </>
  );
  return (
    <>
      {onIdentityClick ? (
        <button
          type="button"
          className={`${css.slot} ${css.identityButton}`}
          onClick={onIdentityClick}
          data-thread-icon-toggle
          aria-label={identityLabel}
          title={identityLabel}
          aria-expanded={identityExpanded}
          aria-controls={identityControls}
        >
          {content}
          <span className={css.foldChevron} aria-hidden="true" />
        </button>
      ) : (
        <span className={css.slot}>{content}</span>
      )}
      <span className={css.titleGroup}>
        {titlePrefix}
        <span data-session-title className={css.title}>
          <span className={css.titleText}>{title}</span>
        </span>
      </span>
      {children}
    </>
  );
}

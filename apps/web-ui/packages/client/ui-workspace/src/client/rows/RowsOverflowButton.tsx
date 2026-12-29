import type { ReactNode } from "react";
import css from "./WorkspaceBrowser.module.css";

type Props = {
  /** Stable row key; callers also set it as the element's React key. */
  rowKey: string;
  label: ReactNode;
  onClick: () => void;
};

/** The shared "show every row" control that closes a windowed sidebar list (Workspaces, native sections). */
export function RowsOverflowButton({ rowKey, label, onClick }: Props) {
  return (
    <button
      type="button"
      className={css.sessionOverflowButton}
      data-row-key={rowKey}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/** File/change switch and the historical diff body for a Chat-originated file open. */
import type { ReactNode } from "react";
import {
  DiffBlock,
  SegmentedControl,
  type DiffBlockLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceFileChangeEvidence } from "@deepseek-ai/dsh-api-workspace-files/client";
import type { SidebarDocumentPreviewKey } from "../locales.ts";
import css from "./ChangeView.module.css";

type SidebarTranslate = (
  key: SidebarDocumentPreviewKey,
  params?: Record<string, unknown>,
) => string;

/** Which document presentation the Sidebar is showing. */
export type FileViewMode = "file" | "changes";

/** Switch between the current file and the originating Chat card's diff. */
export function FileChangeTabs({
  id,
  value,
  onChange,
  t,
}: {
  readonly id: string;
  readonly value: FileViewMode;
  readonly onChange: (value: FileViewMode) => void;
  readonly t: SidebarTranslate;
}): ReactNode {
  return (
    <SegmentedControl<FileViewMode>
      id={id}
      value={value}
      options={[
        { value: "file", label: t("view.file") },
        { value: "changes", label: t("view.changes") },
      ]}
      onChange={onChange}
      label={t("view.label")}
      className={css.switch}
    />
  );
}

/** Render the same hunks the originating Chat card holds. */
export function FileChangeDiffView({
  change,
  t,
}: {
  readonly change: WorkspaceFileChangeEvidence;
  readonly t: SidebarTranslate;
}): ReactNode {
  const labels: DiffBlockLabels = {
    codeLabel: t("diff.code"),
    wrapLabel: t("diff.wrap"),
    unwrapLabel: t("diff.unwrap"),
    copy: t("diff.copy"),
    copied: t("diff.copied"),
    collapseAria: t("diff.collapseAria"),
    expandAria: (count) => t("diff.expandAria", { count }),
    collapse: t("diff.collapse"),
    expand: (count) => t("diff.expand", { count }),
  };
  return (
    <div
      className={css.body}
      data-textpreview-change-origin={change.origin.kind}
      data-textpreview-change-id={
        change.origin.kind === "turn" ? change.origin.turn : change.origin.callId
      }
    >
      <DiffBlock
        diffs={[...change.diffs]}
        labels={labels}
        maxLines={Infinity}
        className={css.diff}
      />
    </div>
  );
}

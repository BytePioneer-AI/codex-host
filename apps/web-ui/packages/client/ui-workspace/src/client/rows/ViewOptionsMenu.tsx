import { useRef, useState } from "react";
import clsx from "clsx";
import {
  ArchiveIcon,
  ArchiveOffIcon,
  ArchiveRestoreIcon,
  ArrowUpDownIcon,
  CircleDotIcon,
  Clock01Icon,
  Clock02Icon,
  DragDropVerticalIcon,
  Folder01Icon,
  FolderOffIcon,
  GitBranchIcon,
  HierarchyFilesIcon,
  HistoryIcon,
  Layers01Icon,
  LeftToRightListNumberIcon,
  MessageMultiple01Icon,
  SlidersHorizontalIcon,
} from "@hugeicons/core-free-icons";
import {
  focusWithoutRing,
  Menu,
  Tooltip,
  UiIcon,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import type { ProjectOrderBy } from "../stores.ts";
import type { ArchivedFilter, SessionOrderBy } from "../tree.ts";
import { useThreadTreeStyleSave } from "../ThreadTreeStyleOptions.tsx";
import { useThreadTreeView } from "./ThreadTreeView.tsx";
import treeStyleCss from "../ThreadTreeStyle.module.css";
import css from "./WorkspaceBrowser.module.css";

/** Sidebar view preferences; own open state so it resets with the wide chrome. */
export function ViewOptionsMenu({
  orderBy,
  projectOrderBy,
  unassignedRecentsOnly,
  archivedFilter,
  onOrderPick,
  onProjectOrderPick,
  onUnassignedRecentsOnlyPick,
  onArchivedFilterPick,
  t,
}: {
  orderBy: SessionOrderBy;
  projectOrderBy: ProjectOrderBy;
  unassignedRecentsOnly: boolean;
  archivedFilter: ArchivedFilter;
  onOrderPick: (mode: SessionOrderBy) => void;
  onProjectOrderPick: (mode: ProjectOrderBy) => void;
  onUnassignedRecentsOnlyPick: (only: boolean) => void;
  onArchivedFilterPick: (filter: ArchivedFilter) => void;
  t: WorkspaceBrowserProps["t"];
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const phoneSidebar = usePhoneSidebar();
  const { collapseStyle, setCollapseStyle } = useThreadTreeView();
  const { busy, failed, save } = useThreadTreeStyleSave(setCollapseStyle);
  const projectOrderLabel =
    projectOrderBy === "activity" ? t("projectOrderBy.activity") : t("projectOrderBy.default");
  const orderLabel = orderBy === "manual" ? t("orderBy.manual") : t("orderBy.updated");
  const archivedLabel = {
    default: t("viewOptions.hideArchived"),
    show: t("viewOptions.showArchived"),
    only: t("viewOptions.onlyArchived"),
  }[archivedFilter];
  const treeStyleLabel =
    collapseStyle === "ring" ? t("threadTree.style.ring") : t("threadTree.style.summary");
  return (
    <Menu
      phoneSidebarTitle={t("viewOptions.label")}
      open={open}
      onClose={() => {
        setOpen(false);
      }}
      items={[
        {
          id: "project-order-by",
          label: t("projectOrderBy.label"),
          value: projectOrderLabel,
          icon: <UiIcon icon={Folder01Icon} size={14} />,
          submenu: [
            {
              id: "project-default",
              label: t("projectOrderBy.default"),
              icon: <UiIcon icon={DragDropVerticalIcon} size={14} />,
            },
            {
              id: "project-activity",
              label: t("projectOrderBy.activity"),
              icon: <UiIcon icon={Clock01Icon} size={14} />,
            },
          ],
        },
        {
          id: "order-by",
          label: t("orderBy.label"),
          value: orderLabel,
          icon: <UiIcon icon={ArrowUpDownIcon} size={14} />,
          submenu: [
            {
              id: "manual",
              label: t("orderBy.manual"),
              icon: <UiIcon icon={LeftToRightListNumberIcon} size={14} />,
            },
            {
              id: "updated",
              label: t("orderBy.updated"),
              icon: <UiIcon icon={Clock02Icon} size={14} />,
            },
          ],
        },
        {
          id: "recents",
          label: t("recents.label"),
          value: unassignedRecentsOnly ? t("recents.unassignedShort") : t("recents.allShort"),
          icon: <UiIcon icon={HistoryIcon} size={14} />,
          submenu: [
            {
              id: "recents-all",
              label: t("recents.all"),
              icon: <UiIcon icon={MessageMultiple01Icon} size={14} />,
            },
            {
              id: "recents-unassigned",
              label: t("recents.unassigned"),
              icon: <UiIcon icon={FolderOffIcon} size={14} />,
            },
          ],
        },
        {
          id: "filter-by",
          label: t("filterBy.label"),
          value: archivedLabel,
          icon: <UiIcon icon={ArchiveIcon} size={14} />,
          submenu: [
            {
              id: "hide-archived",
              label: t("viewOptions.hideArchived"),
              icon: <UiIcon icon={ArchiveOffIcon} size={14} />,
            },
            {
              id: "show-archived",
              label: t("viewOptions.showArchived"),
              icon: <UiIcon icon={Layers01Icon} size={14} />,
            },
            {
              id: "only-archived",
              label: t("viewOptions.onlyArchived"),
              icon: <UiIcon icon={ArchiveRestoreIcon} size={14} />,
            },
          ],
        },
        {
          id: "thread-tree-style",
          label: t("threadTree.style.title"),
          value: treeStyleLabel,
          icon: <UiIcon icon={GitBranchIcon} size={14} />,
          submenu: [
            {
              id: "summary",
              label: t("threadTree.style.summary"),
              icon: <UiIcon icon={HierarchyFilesIcon} size={14} />,
              disabled: busy,
            },
            {
              id: "ring",
              label: t("threadTree.style.ring"),
              icon: <UiIcon icon={CircleDotIcon} size={14} />,
              disabled: busy,
            },
          ],
        },
      ]}
      selectedIds={[
        `project-${projectOrderBy}`,
        orderBy,
        unassignedRecentsOnly ? "recents-unassigned" : "recents-all",
        { default: "hide-archived", show: "show-archived", only: "only-archived" }[archivedFilter],
        collapseStyle,
      ]}
      onSelect={(id) => {
        if (id === "summary" || id === "ring") {
          void save(id).then((saved) => {
            if (saved) {
              setOpen(false);
              if (triggerRef.current) focusWithoutRing(triggerRef.current);
            }
          });
          return;
        }
        if (id === "manual" || id === "updated") onOrderPick(id);
        else if (id === "project-default") onProjectOrderPick("default");
        else if (id === "project-activity") onProjectOrderPick("activity");
        else if (id === "recents-all" || id === "recents-unassigned")
          onUnassignedRecentsOnlyPick(id === "recents-unassigned");
        else if (id === "hide-archived") onArchivedFilterPick("default");
        else if (id === "show-archived") onArchivedFilterPick("show");
        else if (id === "only-archived") onArchivedFilterPick("only");
        setOpen(false);
      }}
      align="end"
      dense
      listClassName={css.viewOptionsMenu}
      // Portal: the section header clips overflow, so an in-place list would
      // be cut off at the header's bounds.
      portal
      anchor={
        <Tooltip label={t("viewOptions.label")} side="bottom" delayMs={500}>
          <button
            type="button"
            ref={triggerRef}
            className={clsx(css.iconButton, css.wide)}
            aria-label={t("viewOptions.label")}
            data-phone-sidebar-return={phoneSidebar !== null || undefined}
            onClick={() => {
              setOpen((v) => !v);
            }}
          >
            <UiIcon icon={SlidersHorizontalIcon} size={14} />
          </button>
        </Tooltip>
      }
    >
      {failed && (
        <div className={treeStyleCss.error} role="alert">
          {t("threadTree.style.error")}
        </div>
      )}
    </Menu>
  );
}

/** Menu entry builders for ArtifactViewerBar (versions, kind-aware export, and overflow menu). */
import { createElement } from "react";
import {
  ArrowUpRight01Icon,
  Clock02Icon,
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  LeftToRightListBulletIcon,
  PencilEdit01Icon,
  Share01Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactKind, ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import { UiIcon, type MenuEntry } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import { isSvgDiagramPath } from "./diagram-utils.ts";

export function buildVersionMenuItems(
  versions: readonly ArtifactVersionSummary[],
  headVersion: number,
  t: ArtifactsTranslate,
): readonly MenuEntry[] {
  const ordered =
    versions.length > 0
      ? [...versions].sort((a, b) => b.version - a.version)
      : [{ version: headVersion }];
  return ordered.map((item) => ({
    id: String(item.version),
    label:
      item.version === headVersion
        ? `${t("version.label", { version: item.version })} · ${t("history.current")}`
        : t("version.label", { version: item.version }),
  }));
}

export function buildExportMenuItems(
  kind: ArtifactKind,
  entryPath: string,
  exporting: boolean,
  t: ArtifactsTranslate,
): readonly MenuEntry[] {
  if (kind === "diagram") {
    const items: MenuEntry[] = [];
    if (!isSvgDiagramPath(entryPath)) {
      items.push({
        id: "export-mmd",
        label: t("action.exportMmd"),
        icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
        disabled: exporting,
      });
    }
    items.push(
      {
        id: "export-svg",
        label: t("action.exportSvg"),
        icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
        disabled: exporting,
      },
      {
        id: "export-png",
        label: t("action.exportPng"),
        icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
        disabled: exporting,
      },
    );
    return items;
  }
  if (kind === "web") {
    return [
      {
        id: "export-zip",
        label: t("action.exportZip"),
        icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
        disabled: exporting,
      },
    ];
  }
  return [
    {
      id: "export-md",
      label: t("action.exportMd"),
      icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
      disabled: exporting,
    },
    {
      id: "copy-md",
      label: t("action.copyMarkdown"),
      icon: createElement(UiIcon, { icon: Copy01Icon, size: 14 }),
    },
    {
      id: "export-html",
      label: t("action.exportHtml"),
      icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
      disabled: exporting,
    },
  ];
}

export function buildOverflowMenuItems(options: {
  readonly isNarrow: boolean;
  readonly isDeleted: boolean;
  readonly showOutlineToggle: boolean;
  readonly canOpenOriginSession?: boolean | undefined;
  readonly commentsCount: number;
  readonly exportItems: readonly MenuEntry[];
  readonly t: ArtifactsTranslate;
}): readonly MenuEntry[] {
  const {
    isNarrow,
    isDeleted,
    showOutlineToggle,
    canOpenOriginSession = false,
    commentsCount,
    exportItems,
    t,
  } = options;
  const items: MenuEntry[] = [];
  if (isNarrow) {
    if (canOpenOriginSession) {
      items.push({
        id: "open-origin-session",
        label: t("action.goToOriginSession"),
        icon: createElement(UiIcon, { icon: ArrowUpRight01Icon, size: 14 }),
      });
    }
    if (showOutlineToggle) {
      items.push({
        id: "outline",
        label: t("action.outline"),
        icon: createElement(UiIcon, { icon: LeftToRightListBulletIcon, size: 14 }),
      });
    }
    if (!isDeleted) {
      items.push({
        id: "share",
        label: t("share.button"),
        icon: createElement(UiIcon, { icon: Share01Icon, size: 14 }),
      });
    }
    items.push(
      {
        id: "comments",
        label:
          commentsCount > 0
            ? `${t("annotations.title")} (${commentsCount})`
            : t("annotations.title"),
        icon: createElement(UiIcon, { icon: Comment01Icon, size: 14 }),
      },
      {
        id: "history",
        label: t("action.history"),
        icon: createElement(UiIcon, { icon: Clock02Icon, size: 14 }),
      },
      ...exportItems,
      { type: "separator", id: "sep-narrow" },
    );
  }
  if (!isDeleted) {
    items.push(
      {
        id: "rename",
        label: t("action.rename"),
        icon: createElement(UiIcon, { icon: PencilEdit01Icon, size: 14 }),
      },
      { type: "separator", id: "sep-danger" },
      {
        id: "delete",
        label: t("action.delete"),
        icon: createElement(UiIcon, { icon: Delete02Icon, size: 14 }),
        danger: true,
      },
    );
  }
  return items;
}

/** Menu entry builders for ArtifactViewerBar (versions, kind-aware export, and overflow menu). */
import { createElement } from "react";
import {
  ArrowUpRight01Icon,
  BrowserIcon,
  Clock02Icon,
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
  Doc01Icon,
  Download01Icon,
  File02Icon,
  FileZipIcon,
  FolderLinksIcon,
  FolderOpenIcon,
  Image01Icon,
  Image02Icon,
  LeftToRightListBulletIcon,
  LinkSquare02Icon,
  Pdf01Icon,
  PencilEdit01Icon,
  Share01Icon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactKind, ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import { UiIcon, type MenuEntry } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import { classifyDocumentEntry } from "./artifact-binary-reader.ts";
import { isSvgDiagramPath } from "./diagram-utils.ts";
import { isExcalidrawPath } from "./excalidraw-scene.ts";

function entryExtensionValue(entryPath: string): string | undefined {
  const clean = entryPath.trim().split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  if (clean.endsWith(".excalidraw.json")) return ".excalidraw";
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = lastSlash === -1 ? clean : clean.slice(lastSlash + 1);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return undefined;
  return base.slice(dotIdx);
}

export function buildVersionMenuItems(
  versions: readonly ArtifactVersionSummary[],
  headVersion: number,
  t: ArtifactsTranslate,
  options?: {
    readonly includeHistoryAction?: boolean | undefined;
  },
): readonly MenuEntry[] {
  const ordered =
    versions.length > 0
      ? [...versions].sort((a, b) => b.version - a.version)
      : [{ version: headVersion }];
  const items: MenuEntry[] = ordered.map((item) => ({
    id: String(item.version),
    label: t("version.label", { version: item.version }),
    ...(item.version === headVersion ? { value: t("history.current") } : {}),
  }));
  if (options?.includeHistoryAction !== false) {
    items.push(
      { type: "separator", id: "sep-version-history" },
      {
        id: "open-history",
        label: t("history.title"),
        icon: createElement(UiIcon, { icon: Clock02Icon, size: 14 }),
      },
    );
  }
  return items;
}

export function buildExportMenuItems(
  kind: ArtifactKind,
  entryPath: string,
  exporting: boolean,
  t: ArtifactsTranslate,
  options?: {
    readonly showBindWorkspace?: boolean | undefined;
    readonly projectName?: string | null | undefined;
    readonly canOpenLocal?: boolean | undefined;
  },
): readonly MenuEntry[] {
  const canOpenLocal = options?.canOpenLocal === true;
  const localOpenPrefix: MenuEntry[] = canOpenLocal
    ? [
        {
          id: "open-local",
          label: t("action.openLocal"),
          icon: createElement(UiIcon, { icon: LinkSquare02Icon, size: 14 }),
          disabled: exporting,
        },
        {
          id: "reveal-local",
          label: t("action.revealLocal"),
          icon: createElement(UiIcon, { icon: FolderOpenIcon, size: 14 }),
          disabled: exporting,
        },
        { type: "separator", id: "sep-local-open" },
      ]
    : [];
  const heading: MenuEntry = {
    type: "label",
    id: "export-heading",
    text: t("action.exportAs"),
  };
  const bindWorkspaceEntry: MenuEntry | null = options?.showBindWorkspace
    ? {
        id: "bind-workspace",
        label: t("sync.bindButton"),
        ...(options.projectName ? { value: options.projectName } : {}),
        icon: createElement(UiIcon, { icon: FolderLinksIcon, size: 14 }),
      }
    : null;

  if (kind === "diagram") {
    const items: MenuEntry[] = [...localOpenPrefix, heading];
    if (isExcalidrawPath(entryPath)) {
      items.push({
        id: "download-original",
        label: t("action.exportExcalidraw"),
        value: ".excalidraw",
        icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
        disabled: exporting,
      });
    } else if (!isSvgDiagramPath(entryPath)) {
      items.push({
        id: "export-mmd",
        label: t("action.exportMmd"),
        value: ".mmd",
        icon: createElement(UiIcon, { icon: WorkflowSquare01Icon, size: 14 }),
        disabled: exporting,
      });
    }
    items.push(
      {
        id: "export-svg",
        label: t("action.exportSvg"),
        value: ".svg",
        icon: createElement(UiIcon, { icon: Image01Icon, size: 14 }),
        disabled: exporting,
      },
      {
        id: "export-png",
        label: t("action.exportPng"),
        value: ".png",
        icon: createElement(UiIcon, { icon: Image02Icon, size: 14 }),
        disabled: exporting,
      },
    );
    if (bindWorkspaceEntry !== null) {
      items.push({ type: "separator", id: "sep-export-actions" }, bindWorkspaceEntry);
    }
    return items;
  }

  if (kind === "web") {
    const items: MenuEntry[] = [
      ...localOpenPrefix,
      heading,
      {
        id: "export-zip",
        label: t("action.exportZip"),
        value: ".zip",
        icon: createElement(UiIcon, { icon: FileZipIcon, size: 14 }),
        disabled: exporting,
      },
    ];
    if (bindWorkspaceEntry !== null) {
      items.push({ type: "separator", id: "sep-export-actions" }, bindWorkspaceEntry);
    }
    return items;
  }

  const docFormat = kind === "document" ? classifyDocumentEntry(entryPath) : null;
  if (kind === "data" || kind === "image" || (docFormat !== null && docFormat !== "markdown")) {
    const ext = entryExtensionValue(entryPath);
    const items: MenuEntry[] = [
      ...localOpenPrefix,
      heading,
      {
        id: "download-original",
        label: canOpenLocal ? t("action.downloadCopy") : t("action.downloadOriginal"),
        ...(ext !== undefined ? { value: ext } : {}),
        icon: createElement(UiIcon, { icon: Download01Icon, size: 14 }),
        disabled: exporting,
      },
    ];
    if (bindWorkspaceEntry !== null) {
      items.push({ type: "separator", id: "sep-export-actions" }, bindWorkspaceEntry);
    }
    return items;
  }

  const items: MenuEntry[] = [
    ...localOpenPrefix,
    heading,
    {
      id: "export-docx",
      label: t("action.exportDocx"),
      value: ".docx",
      icon: createElement(UiIcon, { icon: Doc01Icon, size: 14 }),
      disabled: exporting,
    },
    {
      id: "export-pdf",
      label: t("action.exportPdf"),
      value: ".pdf",
      icon: createElement(UiIcon, { icon: Pdf01Icon, size: 14 }),
      disabled: exporting,
    },
    {
      id: "export-md",
      label: t("action.exportMd"),
      value: ".md",
      icon: createElement(UiIcon, { icon: File02Icon, size: 14 }),
      disabled: exporting,
    },
    {
      id: "export-html",
      label: t("action.exportHtml"),
      value: ".html",
      icon: createElement(UiIcon, { icon: BrowserIcon, size: 14 }),
      disabled: exporting,
    },
    { type: "separator", id: "sep-export-actions" },
    ...(bindWorkspaceEntry !== null ? [bindWorkspaceEntry] : []),
    {
      id: "copy-md",
      label: t("action.copyMarkdown"),
      icon: createElement(UiIcon, { icon: Copy01Icon, size: 14 }),
    },
  ];
  return items;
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
        label: t("history.title"),
        icon: createElement(UiIcon, { icon: Clock02Icon, size: 14 }),
      },
      { type: "separator", id: "sep-narrow-export" },
      ...exportItems,
      { type: "separator", id: "sep-narrow" },
    );
  } else {
    items.push({
      id: "history",
      label: t("history.title"),
      icon: createElement(UiIcon, { icon: Clock02Icon, size: 14 }),
    });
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

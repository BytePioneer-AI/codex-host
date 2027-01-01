/** Menu entry builders for ArtifactViewerBar (versions, kind-aware export, and overflow menu). */
import { createElement } from "react";
import {
  ArrowRightUpIcon,
  ChatRoundIcon,
  ClockCircleIcon,
  CopyIcon,
  DocumentTextIcon,
  DownloadIcon,
  FileIcon,
  FileZipIcon,
  FolderOpenIcon,
  FolderPathConnectIcon,
  GalleryIcon,
  GalleryMinimalisticIcon,
  LinkSquareIcon,
  ListUnorderedIcon,
  Pen2Icon,
  ShareIcon,
  TrashBinTrashIcon,
  WorkflowIcon,
} from "@solar-icons/react/linear";
import type { ArtifactKind, ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import {
  BrowserWindowIcon,
  PdfFileIcon,
  UiIcon,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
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
        icon: createElement(UiIcon, { icon: ClockCircleIcon, size: 14 }),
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
          icon: createElement(UiIcon, { icon: LinkSquareIcon, size: 14 }),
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
        icon: createElement(UiIcon, { icon: FolderPathConnectIcon, size: 14 }),
      }
    : null;

  const html: MenuEntry = {
    id: "export-html",
    label: t("action.exportHtml"),
    value: ".html",
    icon: createElement(UiIcon, { icon: BrowserWindowIcon, size: 14 }),
    disabled: exporting,
  };
  const png: MenuEntry = {
    id: "export-png",
    label: t("action.exportPng"),
    value: ".png",
    icon: createElement(UiIcon, { icon: GalleryMinimalisticIcon, size: 14 }),
    disabled: exporting,
  };

  if (kind === "diagram") {
    const items: MenuEntry[] = [...localOpenPrefix, heading];
    if (isExcalidrawPath(entryPath)) {
      items.push({
        id: "download-original",
        label: t("action.exportExcalidraw"),
        value: ".excalidraw",
        icon: createElement(UiIcon, { icon: DownloadIcon, size: 14 }),
        disabled: exporting,
      });
    } else if (!isSvgDiagramPath(entryPath)) {
      items.push({
        id: "export-mmd",
        label: t("action.exportMmd"),
        value: ".mmd",
        icon: createElement(UiIcon, { icon: WorkflowIcon, size: 14 }),
        disabled: exporting,
      });
    }
    items.push(
      {
        id: "export-svg",
        label: t("action.exportSvg"),
        value: ".svg",
        icon: createElement(UiIcon, { icon: GalleryIcon, size: 14 }),
        disabled: exporting,
      },
      png,
      html,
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
      html,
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
        icon: createElement(UiIcon, { icon: DownloadIcon, size: 14 }),
        disabled: exporting,
      },
    ];
    if (kind === "data" && ext !== ".xls") items.push(html);
    if (kind === "image") {
      if (ext === ".jpg" || ext === ".jpeg" || ext === ".webp") items.push(png);
      if (ext === ".png" || ext === ".webp") {
        items.push({
          id: "export-jpg",
          label: t("action.exportJpg"),
          value: ".jpg",
          icon: createElement(UiIcon, { icon: GalleryIcon, size: 14 }),
          disabled: exporting,
        });
      }
    }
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
      icon: createElement(UiIcon, { icon: DocumentTextIcon, size: 14 }),
      disabled: exporting,
    },
    {
      id: "export-pdf",
      label: t("action.exportPdf"),
      value: ".pdf",
      icon: createElement(UiIcon, { icon: PdfFileIcon, size: 14 }),
      disabled: exporting,
    },
    {
      id: "export-md",
      label: t("action.exportMd"),
      value: ".md",
      icon: createElement(UiIcon, { icon: FileIcon, size: 14 }),
      disabled: exporting,
    },
    html,
    { type: "separator", id: "sep-export-actions" },
    ...(bindWorkspaceEntry !== null ? [bindWorkspaceEntry] : []),
    {
      id: "copy-md",
      label: t("action.copyMarkdown"),
      icon: createElement(UiIcon, { icon: CopyIcon, size: 14 }),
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
        icon: createElement(UiIcon, { icon: ArrowRightUpIcon, size: 14 }),
      });
    }
    if (showOutlineToggle) {
      items.push({
        id: "outline",
        label: t("action.outline"),
        icon: createElement(UiIcon, { icon: ListUnorderedIcon, size: 14 }),
      });
    }
    if (!isDeleted) {
      items.push({
        id: "share",
        label: t("share.button"),
        icon: createElement(UiIcon, { icon: ShareIcon, size: 14 }),
      });
    }
    items.push(
      {
        id: "comments",
        label:
          commentsCount > 0
            ? `${t("annotations.title")} (${commentsCount})`
            : t("annotations.title"),
        icon: createElement(UiIcon, { icon: ChatRoundIcon, size: 14 }),
      },
      {
        id: "history",
        label: t("history.title"),
        icon: createElement(UiIcon, { icon: ClockCircleIcon, size: 14 }),
      },
      { type: "separator", id: "sep-narrow-export" },
      ...exportItems,
      { type: "separator", id: "sep-narrow" },
    );
  } else {
    items.push({
      id: "history",
      label: t("history.title"),
      icon: createElement(UiIcon, { icon: ClockCircleIcon, size: 14 }),
    });
  }
  if (!isDeleted) {
    items.push(
      {
        id: "rename",
        label: t("action.rename"),
        icon: createElement(UiIcon, { icon: Pen2Icon, size: 14 }),
      },
      { type: "separator", id: "sep-danger" },
      {
        id: "delete",
        label: t("action.delete"),
        icon: createElement(UiIcon, { icon: TrashBinTrashIcon, size: 14 }),
        danger: true,
      },
    );
  }
  return items;
}

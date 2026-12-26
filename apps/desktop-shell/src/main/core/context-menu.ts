import {
  BrowserWindow,
  Menu,
  clipboard,
  shell,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import { localizer } from "./localize.js";

export interface NativeContextMenuActions {
  undo(): void;
  redo(): void;
  cut(): void;
  copy(): void;
  paste(): void;
  selectAll(): void;
  writeClipboardText(text: string): void;
  openExternal(url: string): void;
  copyImageAt(x: number, y: number): void;
  saveImage(url: string): void;
}

export interface NativeContextMenuBuildOptions {
  locale: string;
  allowSaveImage?: boolean;
  canSaveImageUrl?: (srcUrl: string) => boolean;
}

export interface NativeContextMenuOptions {
  getLocale: () => string;
  allowSaveImage?: boolean;
  canSaveImageUrl?: (srcUrl: string) => boolean;
  onSaveImage?: (srcUrl: string) => void | Promise<void>;
  openExternal?: (url: string) => void | Promise<void>;
  writeClipboardText?: (text: string) => void;
}

function isHttpUrl(raw: string | undefined | null): raw is string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export type ContextMenuParamsLike = Pick<
  ContextMenuParams,
  "isEditable" | "selectionText" | "linkURL" | "mediaType" | "srcURL" | "x" | "y"
> & {
  editFlags?: Partial<ContextMenuParams["editFlags"]>;
};

/**
 * Builds a localized Electron context menu template for editable inputs, selected text,
 * HTTP(S) links, and images. Returns an empty array on blank non-editable areas so callers
 * skip popping up a native menu (preserving macOS blank-area `show_page_menu`).
 */
export function buildNativeContextMenuTemplate(
  params: ContextMenuParamsLike,
  actions: NativeContextMenuActions,
  options: NativeContextMenuBuildOptions,
): MenuItemConstructorOptions[] {
  const label = localizer(options.locale);
  const flags = params.editFlags ?? {};
  const items: MenuItemConstructorOptions[] = [];

  const pushSeparatorIfNeeded = () => {
    if (items.length > 0) {
      items.push({ type: "separator" });
    }
  };

  if (params.isEditable) {
    items.push(
      {
        id: "undo",
        label: label("撤销", "Undo", "Deshacer"),
        enabled: Boolean(flags.canUndo),
        click: () => actions.undo(),
      },
      {
        id: "redo",
        label: label("重做", "Redo", "Rehacer"),
        enabled: Boolean(flags.canRedo),
        click: () => actions.redo(),
      },
      { type: "separator" },
      {
        id: "cut",
        label: label("剪切", "Cut", "Cortar"),
        enabled: Boolean(flags.canCut),
        click: () => actions.cut(),
      },
      {
        id: "copy",
        label: label("复制", "Copy", "Copiar"),
        enabled: Boolean(flags.canCopy),
        click: () => actions.copy(),
      },
      {
        id: "paste",
        label: label("粘贴", "Paste", "Pegar"),
        enabled: Boolean(flags.canPaste),
        click: () => actions.paste(),
      },
      {
        id: "select-all",
        label: label("全选", "Select All", "Seleccionar todo"),
        enabled: Boolean(flags.canSelectAll),
        click: () => actions.selectAll(),
      },
    );
  } else if (typeof params.selectionText === "string" && params.selectionText.trim().length > 0) {
    items.push({
      id: "copy",
      label: label("复制", "Copy", "Copiar"),
      enabled: flags.canCopy !== false,
      click: () => actions.copy(),
    });
  }

  if (isHttpUrl(params.linkURL)) {
    const linkUrl = params.linkURL;
    pushSeparatorIfNeeded();
    items.push(
      {
        id: "copy-link",
        label: label("复制链接地址", "Copy Link Address", "Copiar dirección del enlace"),
        click: () => actions.writeClipboardText(linkUrl),
      },
      {
        id: "open-link",
        label: label("在浏览器中打开", "Open Link in Browser", "Abrir enlace en el navegador"),
        click: () => actions.openExternal(linkUrl),
      },
    );
  }

  if (params.mediaType === "image") {
    pushSeparatorIfNeeded();
    items.push({
      id: "copy-image",
      label: label("复制图片", "Copy Image", "Copiar imagen"),
      click: () => actions.copyImageAt(params.x, params.y),
    });
    if (isHttpUrl(params.srcURL)) {
      const imageUrl = params.srcURL;
      items.push({
        id: "copy-image-address",
        label: label("复制图片地址", "Copy Image Address", "Copiar dirección de la imagen"),
        click: () => actions.writeClipboardText(imageUrl),
      });
    }
    if (options.allowSaveImage && typeof params.srcURL === "string" && params.srcURL.length > 0) {
      const imageUrl = params.srcURL;
      const canSave = options.canSaveImageUrl
        ? options.canSaveImageUrl(imageUrl)
        : isHttpUrl(imageUrl);
      if (canSave) {
        items.push({
          id: "save-image",
          label: label("另存为图片…", "Save Image As…", "Guardar imagen como…"),
          click: () => actions.saveImage(imageUrl),
        });
      }
    }
  }

  return items;
}

/**
 * Attaches a native Electron `context-menu` handler to `webContents`.
 * Blank non-editable regions produce no popup so custom page menus do not collide.
 */
export function attachNativeContextMenu(
  webContents: WebContents,
  options: NativeContextMenuOptions,
): () => void {
  const writeText = options.writeClipboardText ?? ((text: string) => clipboard.writeText(text));
  const openExternal = options.openExternal ?? ((url: string) => void shell.openExternal(url));
  const saveImage =
    options.onSaveImage ??
    ((url: string) => {
      if (!webContents.isDestroyed()) {
        webContents.downloadURL(url);
      }
    });

  const actions: NativeContextMenuActions = {
    undo: () => {
      if (!webContents.isDestroyed()) webContents.undo();
    },
    redo: () => {
      if (!webContents.isDestroyed()) webContents.redo();
    },
    cut: () => {
      if (!webContents.isDestroyed()) webContents.cut();
    },
    copy: () => {
      if (!webContents.isDestroyed()) webContents.copy();
    },
    paste: () => {
      if (!webContents.isDestroyed()) webContents.paste();
    },
    selectAll: () => {
      if (!webContents.isDestroyed()) webContents.selectAll();
    },
    writeClipboardText: (text) => writeText(text),
    openExternal: (url) => {
      void Promise.resolve(openExternal(url)).catch(() => {});
    },
    copyImageAt: (x, y) => {
      if (!webContents.isDestroyed()) webContents.copyImageAt(x, y);
    },
    saveImage: (url) => {
      void Promise.resolve(saveImage(url)).catch(() => {});
    },
  };

  const onContextMenu = (_event: Electron.Event, params: ContextMenuParams) => {
    if (webContents.isDestroyed()) {
      return;
    }
    const template = buildNativeContextMenuTemplate(params, actions, {
      locale: options.getLocale() || "en",
      allowSaveImage: options.allowSaveImage,
      canSaveImageUrl: options.canSaveImageUrl,
    });
    if (template.length === 0) {
      return;
    }
    const menu = Menu.buildFromTemplate(template);
    const ownerWindow =
      typeof BrowserWindow.fromWebContents === "function"
        ? BrowserWindow.fromWebContents(webContents)
        : null;
    if (ownerWindow && !ownerWindow.isDestroyed()) {
      menu.popup({ window: ownerWindow });
    } else {
      menu.popup();
    }
  };

  webContents.on("context-menu", onContextMenu);
  return () => {
    if (typeof webContents.removeListener === "function") {
      webContents.removeListener("context-menu", onContextMenu);
    }
  };
}

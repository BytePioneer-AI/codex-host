import {
  BrowserWindow,
  Menu,
  clipboard,
  shell,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";

import { isSameWebBlob, isSameWebOrigin, originString } from "./security.js";

/** Custom DOM event dispatched to delegate native Copy/Save menu clicks to an active ImageLightbox. */
export const LIGHTBOX_IMAGE_CONTEXT_ACTION_EVENT = "codexhost:lightbox-image-context-action";

/** Resolution returned by the renderer for a desktop image context-menu Copy/Save action. */
export type LightboxImageContextActionOutcome = "handled" | "cancel" | "fallback";

function buildLightboxContextActionScript(
  action: "copy" | "save",
  srcUrl: string,
  x?: number,
  y?: number,
): string {
  const detail = JSON.stringify({
    action,
    srcUrl,
    ...(typeof x === "number" ? { x } : {}),
    ...(typeof y === "number" ? { y } : {}),
  }).replace(/[\u2028\u2029<]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `(() => { const detail = ${detail}; const ev = new CustomEvent(${JSON.stringify(LIGHTBOX_IMAGE_CONTEXT_ACTION_EVENT)}, { cancelable: true, detail }); window.dispatchEvent(ev); if (detail.outcome === "handled" || detail.outcome === "cancel" || detail.outcome === "fallback") return detail.outcome; return ev.defaultPrevented ? "handled" : "fallback"; })()`;
}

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
  delegateLightboxImageActions?: boolean;
  onCopyImage?: (x: number, y: number, srcUrl: string) => void | Promise<void>;
  onSaveImage?: (srcUrl: string) => void | Promise<void>;
  openExternal?: (url: string) => void | Promise<void>;
  writeClipboardText?: (text: string) => void;
}

/**
 * Matches the desktop shell's `will-download` origin policy: allows saving images from
 * the active Web document's own origin (`http:`/`https:`, same-origin `blob:`, or `data:`).
 */
export function isPermittedWebImageSaveUrl(
  documentOrigin: string | null | undefined,
  imageUrl: string | null | undefined,
): boolean {
  const baseOrigin = originString(documentOrigin);
  if (!baseOrigin || typeof imageUrl !== "string" || imageUrl.trim().length === 0) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(imageUrl);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return isSameWebOrigin(parsed, baseOrigin);
  }
  if (parsed.protocol === "blob:") {
    return isSameWebBlob(parsed, baseOrigin);
  }
  return parsed.protocol === "data:";
}

async function tryDispatchLightboxImageContextAction(
  webContents: WebContents,
  action: "copy" | "save",
  srcUrl: string,
  coords?: { readonly x: number; readonly y: number },
): Promise<LightboxImageContextActionOutcome> {
  if (webContents.isDestroyed()) {
    return "cancel";
  }
  if (typeof webContents.executeJavaScript !== "function") {
    return "fallback";
  }
  try {
    const result = await webContents.executeJavaScript(
      buildLightboxContextActionScript(
        action,
        typeof srcUrl === "string" ? srcUrl : "",
        coords?.x,
        coords?.y,
      ),
      true,
    );
    if (result === true || result === "handled") return "handled";
    if (result === "cancel") return "cancel";
    return "fallback";
  } catch {
    return webContents.isDestroyed() ? "cancel" : "fallback";
  }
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
  const zh = options.locale.toLowerCase().startsWith("zh");
  const label = (zhText: string, enText: string) => (zh ? zhText : enText);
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
        label: label("撤销", "Undo"),
        enabled: Boolean(flags.canUndo),
        click: () => actions.undo(),
      },
      {
        id: "redo",
        label: label("重做", "Redo"),
        enabled: Boolean(flags.canRedo),
        click: () => actions.redo(),
      },
      { type: "separator" },
      {
        id: "cut",
        label: label("剪切", "Cut"),
        enabled: Boolean(flags.canCut),
        click: () => actions.cut(),
      },
      {
        id: "copy",
        label: label("复制", "Copy"),
        enabled: Boolean(flags.canCopy),
        click: () => actions.copy(),
      },
      {
        id: "paste",
        label: label("粘贴", "Paste"),
        enabled: Boolean(flags.canPaste),
        click: () => actions.paste(),
      },
      {
        id: "select-all",
        label: label("全选", "Select All"),
        enabled: Boolean(flags.canSelectAll),
        click: () => actions.selectAll(),
      },
    );
  } else if (typeof params.selectionText === "string" && params.selectionText.trim().length > 0) {
    items.push({
      id: "copy",
      label: label("复制", "Copy"),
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
        label: label("复制链接地址", "Copy Link Address"),
        click: () => actions.writeClipboardText(linkUrl),
      },
      {
        id: "open-link",
        label: label("在浏览器中打开", "Open Link in Browser"),
        click: () => actions.openExternal(linkUrl),
      },
    );
  }

  if (params.mediaType === "image") {
    pushSeparatorIfNeeded();
    items.push({
      id: "copy-image",
      label: label("复制图片", "Copy Image"),
      click: () => actions.copyImageAt(params.x, params.y),
    });
    if (isHttpUrl(params.srcURL)) {
      const imageUrl = params.srcURL;
      items.push({
        id: "copy-image-address",
        label: label("复制图片地址", "Copy Image Address"),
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
          label: label("另存为图片…", "Save Image As…"),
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
  const fallbackCopyImage =
    options.onCopyImage ??
    ((x: number, y: number) => {
      if (!webContents.isDestroyed()) {
        webContents.copyImageAt(x, y);
      }
    });
  const fallbackSaveImage =
    options.onSaveImage ??
    ((url: string) => {
      if (!webContents.isDestroyed()) {
        webContents.downloadURL(url);
      }
    });

  let contextMenuSeq = 0;

  const onContextMenu = (_event: Electron.Event, params: ContextMenuParams) => {
    if (webContents.isDestroyed()) {
      return;
    }
    const menuSeq = ++contextMenuSeq;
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
        void (async () => {
          if (menuSeq !== contextMenuSeq) return;
          if (options.delegateLightboxImageActions) {
            const outcome = await tryDispatchLightboxImageContextAction(
              webContents,
              "copy",
              params.srcURL,
              { x, y },
            );
            if (menuSeq !== contextMenuSeq || outcome !== "fallback") return;
          }
          await fallbackCopyImage(x, y, params.srcURL);
        })().catch(() => {});
      },
      saveImage: (url) => {
        void (async () => {
          if (menuSeq !== contextMenuSeq) return;
          if (options.delegateLightboxImageActions) {
            const outcome = await tryDispatchLightboxImageContextAction(webContents, "save", url, {
              x: params.x,
              y: params.y,
            });
            if (menuSeq !== contextMenuSeq || outcome !== "fallback") return;
          }
          await fallbackSaveImage(url);
        })().catch(() => {});
      },
    };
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

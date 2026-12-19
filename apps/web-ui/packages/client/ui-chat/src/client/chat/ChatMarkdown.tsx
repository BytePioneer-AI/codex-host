import { useCallback, useState } from "react";
import {
  IconBrowseOutlineMedium,
  IconDownloadOutlineRegular,
  IconFolderOpenOutlineMedium,
  IconLinkOutlineMedium,
  IconRightUpOutlineMedium,
  LinkIconMedium,
  MarkdownDelegateProvider,
  Menu,
  MenuItemButton,
  Toast,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  MarkdownDelegateProviderProps,
  MarkdownLinkMenuTarget,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps, OpenFileOptions } from "../contract/slots.ts";
import { retainWideTableFlowExemption } from "./use-chat-viewport.ts";
import css from "./ChatMarkdown.module.css";

type ChatMarkdownProps = Omit<MarkdownDelegateProviderProps, "onLinkContextMenu" | "openFile"> & {
  readonly openFile: (path: string, options?: OpenFileOptions) => void;
  readonly openLinkInSidebar?: ChatViewSlotProps["openLinkInSidebar"] | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly saveFileAs?: ChatViewSlotProps["saveFileAs"];
  readonly t: ChatViewSlotProps["t"];
};

export function ChatMarkdown({
  children,
  openFile,
  openLinkInSidebar,
  hideLocalFileActions = false,
  saveFileAs,
  registerWideTable,
  t,
  ...delegate
}: ChatMarkdownProps) {
  const [target, setTarget] = useState<MarkdownLinkMenuTarget | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const closeMenu = useCallback(() => setTarget(null), []);
  const getAnchorRect = useCallback(() => target?.position ?? null, [target]);
  const expandCodeLabel = useCallback((count: number) => t("codeBlock.expand", { count }), [t]);
  const collapseCodeLabel = t("codeBlock.collapse");

  return (
    <>
      <MarkdownDelegateProvider
        collapsibleCodeBlocks
        expandCodeLabel={expandCodeLabel}
        collapseCodeLabel={collapseCodeLabel}
        {...delegate}
        registerWideTable={registerWideTable ?? retainWideTableFlowExemption}
        openFile={openFile}
        onLinkContextMenu={setTarget}
      >
        {children}
      </MarkdownDelegateProvider>
      <Menu
        anchor={null}
        open={target !== null}
        portal
        compact
        autoFocus
        listClassName={css.linkMenu}
        getAnchorRect={getAnchorRect}
        focusReturnTarget={target?.trigger}
        onClose={closeMenu}
      >
        {target !== null && (
          <>
            {(target.kind === "file" || openLinkInSidebar !== undefined) && (
              <MenuItemButton
                icon={
                  target.kind === "file" ? (
                    <LinkIconMedium kind="document" />
                  ) : (
                    <IconBrowseOutlineMedium />
                  )
                }
                onSelect={() => {
                  closeMenu();
                  if (target.kind === "file") {
                    openFile(
                      target.path,
                      target.line === undefined ? undefined : { line: target.line },
                    );
                  } else {
                    openLinkInSidebar?.(target.href);
                  }
                }}
              >
                {t("linkMenu.openInCodexhost")}
              </MenuItemButton>
            )}
            {target.kind === "file" && saveFileAs && (
              <MenuItemButton
                icon={<IconDownloadOutlineRegular />}
                onSelect={() => {
                  closeMenu();
                  void saveFileAs(target.path).catch(() => setSaveFailed(true));
                }}
              >
                {t("linkMenu.saveAs")}
              </MenuItemButton>
            )}
            <MenuItemButton
              icon={<IconLinkOutlineMedium />}
              onSelect={() => {
                closeMenu();
                void writeClipboard(target.href).then((copied) => setCopyFailed(!copied));
              }}
            >
              {t("linkMenu.copy")}
            </MenuItemButton>
            {(target.kind === "web" || !hideLocalFileActions) && (
              <MenuItemButton
                icon={<IconRightUpOutlineMedium />}
                onSelect={() => {
                  closeMenu();
                  if (target.kind === "web") {
                    window.open(target.href, "_blank", "noopener,noreferrer");
                  } else {
                    openFile(target.path, {
                      external: true,
                      ...(target.line === undefined ? {} : { line: target.line }),
                    });
                  }
                }}
              >
                {t(target.kind === "web" ? "linkMenu.openBrowser" : "linkMenu.openFile")}
              </MenuItemButton>
            )}
            {target.kind === "file" && !hideLocalFileActions && (
              <MenuItemButton
                icon={<IconFolderOpenOutlineMedium />}
                onSelect={() => {
                  closeMenu();
                  openFile(target.path, { reveal: true });
                }}
              >
                {t("linkMenu.openFolder")}
              </MenuItemButton>
            )}
          </>
        )}
      </Menu>
      {copyFailed && <Toast text={t("linkMenu.copyFailed")} onDone={() => setCopyFailed(false)} />}
      {saveFailed && <Toast text={t("linkMenu.saveFailed")} onDone={() => setSaveFailed(false)} />}
    </>
  );
}

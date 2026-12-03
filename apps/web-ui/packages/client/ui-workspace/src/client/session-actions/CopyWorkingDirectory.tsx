/** Copy the selected Session's directory from the catalog without loading its history. */
import { IconCopyOutlineRegular, MenuItemButton } from "@deepseek-ai/dsh-client-ui-primitives";
import type { CopyWorkingDirectoryInjected, SessionMenuItemProps } from "../contract/slots.ts";

export function CopyWorkingDirectoryMenuItem({
  sessionId,
  useSessions,
  useMenuOpenState,
  copyWorkingDirectory,
  t,
}: SessionMenuItemProps<CopyWorkingDirectoryInjected>) {
  const cwd = useSessions((list) => list.byId[sessionId]?.cwd);
  const [, setMenuOpen] = useMenuOpenState();
  if (cwd === undefined || cwd.trim() === "") return null;
  return (
    <MenuItemButton
      icon={<IconCopyOutlineRegular />}
      onSelect={() => {
        setMenuOpen(false);
        copyWorkingDirectory(cwd);
      }}
    >
      {t("menu.copyWorkingDirectory")}
    </MenuItemButton>
  );
}

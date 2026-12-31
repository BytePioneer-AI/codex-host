import { useState } from "react";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { Translate } from "@deepseek-ai/dsh-client-locale/client";
import {
  Button,
  IconChevronDownOutlineRegular,
  Menu,
  type MenuItem,
} from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./DirectoryBrowser.module.css";

export function DriveMenu({
  listing,
  disabled,
  navigate,
  t,
}: {
  listing: DirectoryListing & { readonly drives?: readonly string[] };
  disabled: boolean;
  navigate: (path: string) => void;
  t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const { drives, home, crumbs } = listing;
  if (!drives?.length) return null;

  // Home can hide the drive crumb, even on a single-drive Host.
  const items: MenuItem[] = drives.map((drive) => ({
    id: drive,
    label: drive.replace(/\\$/u, ""),
    role: "menuitemradio",
  }));
  if (!drives.includes(home)) items.unshift({ id: home, label: t("browser.home") });
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      portal
      align="start"
      listClassName={css.driveList}
      items={items}
      selectedId={crumbs[0]?.path.toUpperCase()}
      onSelect={(path) => {
        setOpen(false);
        navigate(path);
      }}
      anchor={
        <Button
          className={css.driveTrigger}
          size="sm"
          variant="outline"
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen(!open)}
        >
          {t("browser.switchDrive")}
          <IconChevronDownOutlineRegular size={12} />
        </Button>
      }
    />
  );
}

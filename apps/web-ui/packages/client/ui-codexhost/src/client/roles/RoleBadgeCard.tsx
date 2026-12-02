/** Physical employee-badge card shared by the Roles gallery and live editor preview. */
import { useState, type ReactNode } from "react";
import clsx from "clsx";
import type { RoleAccentColor, RoleAvatar as RoleAvatarRef } from "@codexhost/shared-contracts";
import {
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  RoleBadgeGlyph,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./RoleBadgeCard.module.css";

export interface RoleBadgeCardData {
  readonly name: string;
  readonly description: string;
  readonly avatar: RoleAvatarRef | string;
  readonly accentColor: RoleAccentColor;
  readonly harnessLabel: string;
  readonly modelLabel?: string | undefined;
}

export interface RoleBadgeCardProps {
  readonly role: RoleBadgeCardData;
  readonly t: TranslateNS<"codexhostRoles">;
  /** Static non-interactive mode used inside the live editor preview pane. */
  readonly preview?: boolean;
  readonly busy?: boolean;
  readonly onEdit?: () => void;
  readonly onDuplicate?: () => void;
  readonly onDelete?: () => void;
  readonly onStartChat?: () => void;
}

export function RoleBadgeCard({
  role,
  t,
  preview = false,
  busy = false,
  onEdit,
  onDuplicate,
  onDelete,
  onStartChat,
}: RoleBadgeCardProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false);
  const accent = ROLE_ACCENT_SWATCHES[role.accentColor];
  const displayName = role.name.trim() || t("preview.untitled");
  const isPlaceholderName = role.name.trim().length === 0;
  const displayDescription = role.description.trim() || (preview ? t("preview.description") : "");
  const isPlaceholderDesc = role.description.trim().length === 0;
  const engineLine = role.modelLabel
    ? `${role.modelLabel} · ${role.harnessLabel}`
    : role.harnessLabel;

  return (
    <article
      className={clsx(css.card, preview && css.preview, menuOpen && css.menuActive)}
      style={{ ["--role-accent" as string]: accent }}
      data-role-card=""
    >
      {/* Subtle top lanyard ribbon stub + recessed physical badge slot */}
      <div className={css.lanyard} aria-hidden="true">
        <span className={css.ribbon} />
        <span className={css.slot} />
      </div>

      {/* Main clickable body (edit on click in gallery mode) */}
      {preview ? (
        <div className={css.body}>
          <div className={css.portraitHalo}>
            <RoleAvatar
              avatar={role.avatar}
              accentColor={role.accentColor}
              size={64}
              shape="squircle"
              fallback={<RoleBadgeGlyph size={28} />}
            />
          </div>
          <div className={css.copy}>
            <h3 className={clsx(css.name, isPlaceholderName && css.placeholderText)}>
              {displayName}
            </h3>
            <p className={clsx(css.description, isPlaceholderDesc && css.placeholderText)}>
              {displayDescription}
            </p>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={css.cardTrigger}
          aria-label={t("card.open", { name: displayName })}
          disabled={busy}
          onClick={onEdit}
        >
          <div className={css.portraitHalo}>
            <RoleAvatar
              avatar={role.avatar}
              accentColor={role.accentColor}
              size={64}
              shape="squircle"
              fallback={<RoleBadgeGlyph size={28} />}
            />
          </div>
          <div className={css.copy}>
            <h3 className={css.name}>{displayName}</h3>
            <p className={css.description}>{displayDescription}</p>
          </div>
        </button>
      )}

      {/* Overflow menu (Edit / Duplicate / Delete) */}
      {!preview && (
        <div className={css.moreAnchor} onClick={(event) => event.stopPropagation()}>
          <Menu
            open={menuOpen}
            portal
            side="bottom"
            align="end"
            onClose={() => setMenuOpen(false)}
            anchor={
              <button
                type="button"
                className={css.moreButton}
                aria-label={t("card.more", { name: displayName })}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                disabled={busy}
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                <IconEllipsisOutlineRegular size={15} />
              </button>
            }
          >
            {onEdit && (
              <MenuItemButton
                icon={<IconEditOutlineRegular size={14} />}
                onSelect={() => {
                  setMenuOpen(false);
                  onEdit();
                }}
              >
                {t("card.edit")}
              </MenuItemButton>
            )}
            {onDuplicate && (
              <MenuItemButton
                icon={<IconCopyOutlineRegular size={14} />}
                onSelect={() => {
                  setMenuOpen(false);
                  onDuplicate();
                }}
              >
                {t("card.duplicate")}
              </MenuItemButton>
            )}
            {onDelete && (
              <MenuItemButton
                icon={<IconTrashOutlineRegular size={14} />}
                danger
                separatorBefore
                onSelect={() => {
                  setMenuOpen(false);
                  onDelete();
                }}
              >
                {t("card.delete")}
              </MenuItemButton>
            )}
          </Menu>
        </div>
      )}

      {/* Quiet bottom footer: Model · Harness + subtle hover/touch Start chat */}
      <footer className={css.footer}>
        <span className={css.engine} title={engineLine}>
          {engineLine}
        </span>
        {!preview && onStartChat && (
          <button
            type="button"
            className={css.startButton}
            aria-label={t("card.startAria", { name: displayName })}
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              onStartChat();
            }}
          >
            <span>{t("card.start")}</span>
            <span className={css.startArrow} aria-hidden="true">
              →
            </span>
          </button>
        )}
      </footer>
    </article>
  );
}

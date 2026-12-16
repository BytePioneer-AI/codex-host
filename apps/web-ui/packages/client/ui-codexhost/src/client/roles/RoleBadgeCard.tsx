/** Holographic collectible 3D flip Role card shared by the Roles gallery and live editor preview. */
import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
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
import { RoleHarnessIcon } from "./RoleHarnessIcon.tsx";
import css from "./RoleBadgeCard.module.css";

export interface RoleBadgeCardData {
  readonly name: string;
  readonly description: string;
  readonly avatar: RoleAvatarRef | string;
  readonly accentColor: RoleAccentColor;
  readonly harnessLabel: string;
  readonly modelLabel?: string | undefined;
  readonly thinkingLabel?: string | undefined;
  readonly slug?: string | undefined;
  readonly harnessId?: string | undefined;
  readonly instructions?: string | undefined;
}

export interface RoleBadgeCardProps {
  readonly role: RoleBadgeCardData;
  readonly t: TranslateNS<"codexhostRoles">;
  /** Live studio preview mode (still supports interactive 3D tilt & flip, omits gallery edit/menu/chat triggers). */
  readonly preview?: boolean;
  readonly busy?: boolean;
  readonly onEdit?: () => void;
  readonly onDuplicate?: () => void;
  readonly onSubmit?: () => void;
  readonly onDelete?: () => void;
  readonly onStartChat?: () => void;
}

function SubmitShareIcon({ size = 14 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 10.5V2.75" />
      <path d="M5.25 5.25 8 2.5l2.75 2.75" />
      <path d="M3 9.75v2.5A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25v-2.5" />
    </svg>
  );
}

function FlipIcon({ size = 14 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13 6.25A5.25 5.25 0 0 0 3.4 4.4" />
      <path d="M3 2.5v2.75h2.75" />
      <path d="M3 9.75A5.25 5.25 0 0 0 12.6 11.6" />
      <path d="M13 13.5v-2.75h-2.75" />
    </svg>
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const MAX_TILT_DEG = 6;

export function RoleBadgeCard({
  role,
  t,
  preview = false,
  busy = false,
  onEdit,
  onDuplicate,
  onSubmit,
  onDelete,
  onStartChat,
}: RoleBadgeCardProps): ReactNode {
  const sceneRef = useRef<HTMLElement>(null);
  const frontFlipRef = useRef<HTMLButtonElement>(null);
  const backFlipRef = useRef<HTMLButtonElement>(null);
  const rafRef = useRef<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [flipped, setFlipped] = useState(false);
  const [tracking, setTracking] = useState(false);

  const accent = ROLE_ACCENT_SWATCHES[role.accentColor];
  const displayName = role.name.trim() || t("preview.untitled");
  const isPlaceholderName = role.name.trim().length === 0;
  const displayDescription = role.description.trim() || (preview ? t("preview.description") : "");
  const isPlaceholderDesc = role.description.trim().length === 0;
  const trimmedInstructions = (role.instructions ?? "").trim();
  const trimmedModelLabel = role.modelLabel?.trim();
  const trimmedThinkingLabel = role.thinkingLabel?.trim();
  const engineLine = [trimmedModelLabel, trimmedThinkingLabel, role.harnessLabel]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const primaryEngineLabel = trimmedModelLabel || role.harnessLabel;

  const resetTilt = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const el = sceneRef.current;
    if (el) {
      el.style.setProperty("--rx", "0deg");
      el.style.setProperty("--ry", "0deg");
      el.style.setProperty("--glare-opacity", "0");
      el.style.setProperty("--mx", "50%");
      el.style.setProperty("--my", "28%");
      el.style.setProperty("--holo-x", "50%");
      el.style.setProperty("--holo-y", "50%");
    }
    setTracking(false);
  }, []);

  useEffect(() => {
    if (menuOpen) resetTilt();
  }, [menuOpen, resetTilt]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch" || menuOpen || prefersReducedMotion()) return;
      const el = sceneRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const nx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const ny = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));

      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const tiltFactor = flipped ? 0.55 : 1;
        const rx = (0.5 - ny) * (MAX_TILT_DEG * 2) * tiltFactor;
        const ry = (nx - 0.5) * (MAX_TILT_DEG * 2) * tiltFactor;
        const mx = flipped ? (1 - nx) * 100 : nx * 100;
        const my = ny * 100;
        const holoX = 50 + (nx - 0.5) * 70;
        const holoY = 50 + (ny - 0.5) * 70;

        el.style.setProperty("--rx", `${rx.toFixed(2)}deg`);
        el.style.setProperty("--ry", `${ry.toFixed(2)}deg`);
        el.style.setProperty("--mx", `${mx.toFixed(2)}%`);
        el.style.setProperty("--my", `${my.toFixed(2)}%`);
        el.style.setProperty("--holo-x", `${holoX.toFixed(2)}%`);
        el.style.setProperty("--holo-y", `${holoY.toFixed(2)}%`);
        el.style.setProperty("--glare-opacity", "1");
      });
      if (!tracking) setTracking(true);
    },
    [flipped, menuOpen, tracking],
  );

  const handlePointerLeave = useCallback(() => {
    resetTilt();
  }, [resetTilt]);

  const portraitSize = preview ? 76 : 84;

  const portraitAndCopy = (
    <>
      <div className={css.portraitStage}>
        <span className={css.portraitAura} aria-hidden="true" />
        <div className={css.medallion}>
          <RoleAvatar
            avatar={role.avatar}
            size={portraitSize}
            shape="squircle"
            fallback={<RoleBadgeGlyph size={32} />}
          />
        </div>
      </div>
      <div className={css.copy}>
        <h3 className={clsx(css.name, isPlaceholderName && css.placeholderText)}>{displayName}</h3>
        {!preview && (
          <p className={clsx(css.description, isPlaceholderDesc && css.placeholderText)}>
            {displayDescription}
          </p>
        )}
      </div>
    </>
  );

  return (
    <article
      ref={sceneRef}
      className={clsx(
        css.scene,
        preview && css.preview,
        menuOpen && css.menuActive,
        tracking && css.tracking,
        flipped && css.isFlipped,
      )}
      style={{ ["--role-accent" as string]: accent }}
      data-role-card=""
      data-flipped={flipped ? "true" : undefined}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onPointerCancel={handlePointerLeave}
    >
      <div className={css.tiltLayer}>
        <div className={clsx(css.flipper, flipped && css.flipped)}>
          {/* ===================== FRONT FACE ===================== */}
          <div className={clsx(css.face, css.front)} aria-hidden={flipped}>
            {/* Clipped atmospheric & holographic layers (separated to preserve 3D parallax on siblings) */}
            <div className={css.chromeClip} aria-hidden="true">
              <div className={css.baseGradient} />
              <div className={css.auraWash} />
              <div className={css.dotGrid} />
              <div className={css.holoSheen} />
              <div className={css.glareSpot} />
              <div className={css.innerRim} />
            </div>

            {/* Top HUD Strip: Flip & Overflow Menu */}
            <div className={css.topHud}>
              <div className={css.hudActions} onClick={(event) => event.stopPropagation()}>
                <button
                  ref={frontFlipRef}
                  type="button"
                  className={css.hudIconButton}
                  aria-label={t("card.flipToBack")}
                  title={t("card.flipToBack")}
                  tabIndex={flipped ? -1 : 0}
                  onClick={(event) => {
                    event.stopPropagation();
                    setMenuOpen(false);
                    setFlipped(true);
                    requestAnimationFrame(() => backFlipRef.current?.focus());
                  }}
                >
                  <FlipIcon size={13} />
                </button>

                {!preview && (
                  <Menu
                    open={menuOpen}
                    portal
                    side="bottom"
                    align="end"
                    onClose={() => setMenuOpen(false)}
                    anchor={
                      <button
                        type="button"
                        className={css.hudIconButton}
                        aria-label={t("card.more", { name: displayName })}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        disabled={busy}
                        tabIndex={flipped ? -1 : 0}
                        onClick={() => setMenuOpen((prev) => !prev)}
                      >
                        <IconEllipsisOutlineRegular size={14} />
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
                    {onSubmit && (
                      <MenuItemButton
                        icon={<SubmitShareIcon size={14} />}
                        onSelect={() => {
                          setMenuOpen(false);
                          onSubmit();
                        }}
                      >
                        {t("card.submit")}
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
                )}
              </div>
            </div>

            {/* Center 3D Parallax Portrait & Identity */}
            {preview ? (
              <div className={css.body}>{portraitAndCopy}</div>
            ) : (
              <button
                type="button"
                className={css.cardTrigger}
                aria-label={t("card.open", { name: displayName })}
                disabled={busy}
                tabIndex={flipped ? -1 : 0}
                onClick={onEdit}
              >
                {portraitAndCopy}
              </button>
            )}

            {/* Flush Full-Width Frosted Bottom Bar (gallery only; preview stays clean) */}
            {!preview && (
              <footer className={css.footerBar}>
                <div className={css.engineWrap} title={engineLine}>
                  <span className={css.harnessIcon} aria-hidden="true">
                    <RoleHarnessIcon harnessId={role.harnessId} size={14} />
                  </span>
                  <span className={css.engine}>{primaryEngineLabel}</span>
                  {trimmedThinkingLabel && (
                    <span
                      className={css.thinkingBadge}
                      title={t("card.thinkingSpec", { level: trimmedThinkingLabel })}
                      data-role-thinking-badge=""
                    >
                      {trimmedThinkingLabel}
                    </span>
                  )}
                </div>

                {onStartChat && (
                  <button
                    type="button"
                    className={css.startAction}
                    aria-label={t("card.startAria", { name: displayName })}
                    disabled={busy}
                    tabIndex={flipped ? -1 : 0}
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
            )}
          </div>

          {/* ===================== BACK FACE (DOSSIER) ===================== */}
          <div className={clsx(css.face, css.back)} aria-hidden={!flipped}>
            <div className={css.chromeClip} aria-hidden="true">
              <div className={css.backBaseGradient} />
              <div className={css.backAuraWash} />
              <div className={css.dotGrid} />
              <div className={css.holoSheen} />
              <div className={css.glareSpot} />
              <div className={css.innerRim} />
            </div>

            <div className={css.backContent}>
              <header className={css.backHeader}>
                <div className={css.backIdentity}>
                  <RoleAvatar
                    avatar={role.avatar}
                    accentColor={role.accentColor}
                    size={28}
                    shape="squircle"
                    fallback={<RoleBadgeGlyph size={14} />}
                  />
                  <div className={css.backTitleGroup}>
                    <span className={css.backName}>{displayName}</span>
                    {role.slug && <span className={css.backSlug}>@{role.slug}</span>}
                  </div>
                </div>
                <button
                  ref={backFlipRef}
                  type="button"
                  className={css.flipBackButton}
                  aria-label={t("card.flipToFront")}
                  title={t("card.flipToFront")}
                  tabIndex={flipped ? 0 : -1}
                  onClick={(event) => {
                    event.stopPropagation();
                    setFlipped(false);
                    requestAnimationFrame(() => frontFlipRef.current?.focus());
                  }}
                >
                  <FlipIcon size={12} />
                  <span>{t("card.flipToFront")}</span>
                </button>
              </header>

              <div className={css.backSpecs}>
                <span className={css.specChip} title={role.harnessLabel}>
                  <RoleHarnessIcon harnessId={role.harnessId} size={12} />
                  <span>{role.harnessLabel}</span>
                </span>
                {role.modelLabel && (
                  <span className={css.specChip} title={role.modelLabel}>
                    <span>{role.modelLabel}</span>
                  </span>
                )}
                {trimmedThinkingLabel && (
                  <span
                    className={css.specChip}
                    title={t("card.thinkingSpec", { level: trimmedThinkingLabel })}
                    data-role-thinking-spec=""
                  >
                    <span>{t("card.thinkingSpec", { level: trimmedThinkingLabel })}</span>
                  </span>
                )}
              </div>

              <div className={css.dossierBox} onClick={(event) => event.stopPropagation()}>
                <div className={css.dossierHeader}>
                  <span className={css.dossierLabel}>{t("card.instructionsLabel")}</span>
                  <span className={css.markdownPill}>{t("card.markdownBadge")}</span>
                </div>
                <div className={css.dossierScroll}>
                  {trimmedInstructions.length > 0 ? (
                    <p className={css.dossierText}>{trimmedInstructions}</p>
                  ) : (
                    <p className={css.dossierEmpty}>{t("card.noInstructions")}</p>
                  )}
                </div>
              </div>

              {!preview && (
                <footer className={css.backFooter}>
                  {onEdit && (
                    <button
                      type="button"
                      className={css.backEditButton}
                      disabled={busy}
                      tabIndex={flipped ? 0 : -1}
                      onClick={(event) => {
                        event.stopPropagation();
                        onEdit();
                      }}
                    >
                      <IconEditOutlineRegular size={13} />
                      <span>{t("card.editRole")}</span>
                    </button>
                  )}
                  {onStartChat && (
                    <button
                      type="button"
                      className={css.backStartButton}
                      aria-label={t("card.startAria", { name: displayName })}
                      disabled={busy}
                      tabIndex={flipped ? 0 : -1}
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
              )}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

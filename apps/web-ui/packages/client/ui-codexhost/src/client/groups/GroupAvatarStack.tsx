/** Porcelain halo avatars, Morandi accent helpers, and rounded-square group avatars. */
import { useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import type {
  GroupMember,
  RoleAccentColor,
  RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import {
  knownRoleAvatar,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  roleAvatarsVersion,
  subscribeRoleAvatars,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { remoteSessionHostIdOf } from "./derive.ts";
import {
  resolveGroupAvatar,
  type GroupAvatarTone,
  type ResolvedGroupAvatar,
} from "./group-avatar.ts";
import css from "./GroupAvatarStack.module.css";

/** Warm cool-mist blue used for plain Harness members without a Role accent. */
export const PLAIN_HARNESS_ACCENT = "#7d95b5";

export function resolveAccentHex(accentColor: RoleAccentColor | undefined): string {
  return accentColor === undefined ? PLAIN_HARNESS_ACCENT : ROLE_ACCENT_SWATCHES[accentColor];
}

export function resolveMemberAccent(
  member: Pick<GroupMember, "roleSnapshot" | "roleSlug"> | undefined,
): string {
  if (member === undefined) return PLAIN_HARNESS_ACCENT;
  const accentColor =
    member.roleSnapshot?.accentColor ??
    (member.roleSlug !== undefined ? knownRoleAvatar(member.roleSlug)?.accentColor : undefined);
  return resolveAccentHex(accentColor);
}

export interface PorcelainRingProps {
  readonly accent: string;
  readonly size: number;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/** Single-layer porcelain halo ring preserving the warm, airy feel of wool otter portraits. */
export function PorcelainRing({
  accent,
  size,
  className,
  children,
}: PorcelainRingProps): ReactNode {
  const tierClass = size <= 20 ? css.ringCompact : size >= 30 ? css.ringLarge : css.ringRegular;
  return (
    <span
      className={clsx(css.porcelainRing, tierClass, className)}
      style={{ ["--group-accent" as string]: accent } as CSSProperties}
      aria-hidden="true"
    >
      {children}
    </span>
  );
}

export interface RoleBezelAvatarProps {
  readonly avatar?: RoleAvatarRef | string | undefined;
  readonly hostId?: string | undefined;
  readonly accentColor?: RoleAccentColor | undefined;
  readonly harnessId?: string | undefined;
  readonly size?: number;
  readonly fallback?: ReactNode;
  readonly className?: string | undefined;
}

/** Single-layer porcelain halo squircle portrait for a Role or plain Harness (pickers & selected cards). */
export function RoleBezelAvatar({
  avatar,
  hostId,
  accentColor,
  harnessId = "codex",
  size = 28,
  fallback,
  className,
}: RoleBezelAvatarProps): ReactNode {
  const accent = resolveAccentHex(accentColor);
  const harnessFallback = (
    <span
      className={clsx(css.harnessAvatar, css.harnessSquircle)}
      style={{ width: size, height: size, ["--group-accent" as string]: accent } as CSSProperties}
      aria-hidden="true"
    >
      {fallback ?? (
        <RoleHarnessIcon
          harnessId={harnessId}
          hostId={hostId}
          size={Math.max(10, Math.round(size * 0.58))}
        />
      )}
    </span>
  );

  return (
    <PorcelainRing accent={accent} size={size} className={className}>
      {avatar !== undefined ? (
        <RoleAvatar
          avatar={avatar}
          hostId={hostId}
          accentColor={accentColor}
          size={size}
          shape="squircle"
          fallback={harnessFallback}
        />
      ) : (
        harnessFallback
      )}
    </PorcelainRing>
  );
}

export interface MemberAvatarProps {
  readonly member: Pick<GroupMember, "roleSnapshot" | "roleSlug" | "harnessId" | "displayName"> & {
    readonly hostId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly remote?: { readonly hostId: string } | undefined;
  };
  readonly hostId?: string | undefined;
  readonly size?: number;
  /** Wrap portrait in a single-layer porcelain halo ring. */
  readonly framed?: boolean;
  readonly shape?: "circle" | "squircle";
  readonly className?: string | undefined;
}

/** Renders a member's otter Role portrait when backed by a Role, or its Harness icon in a squircle/circular chip. */
export function MemberAvatar({
  member,
  hostId,
  size = 20,
  framed = false,
  shape = "squircle",
  className,
}: MemberAvatarProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);
  const roleIdentity =
    member.roleSnapshot ??
    (member.roleSlug !== undefined ? knownRoleAvatar(member.roleSlug) : undefined);
  const accent = resolveAccentHex(roleIdentity?.accentColor);
  const resolvedHostId =
    hostId ??
    member.hostId ??
    member.remote?.hostId ??
    (member.threadId !== undefined ? remoteSessionHostIdOf(member.threadId) : undefined);

  const harnessNode = (
    <span
      className={clsx(
        css.harnessAvatar,
        shape === "squircle" && css.harnessSquircle,
        !framed && className,
      )}
      style={{ width: size, height: size, ["--group-accent" as string]: accent } as CSSProperties}
      aria-hidden="true"
    >
      <RoleHarnessIcon
        harnessId={member.harnessId}
        hostId={resolvedHostId}
        size={Math.max(size < 16 ? 8 : 10, Math.round(size * (framed ? 0.58 : 0.62)))}
      />
    </span>
  );

  const innerNode =
    roleIdentity !== undefined ? (
      <RoleAvatar
        avatar={roleIdentity.avatar}
        hostId={resolvedHostId}
        accentColor={roleIdentity.accentColor}
        size={size}
        shape={shape}
        className={!framed ? className : undefined}
        fallback={harnessNode}
      />
    ) : (
      harnessNode
    );

  if (framed) {
    return (
      <PorcelainRing accent={accent} size={size} className={className}>
        {innerNode}
      </PorcelainRing>
    );
  }

  return innerNode;
}

export type GroupAvatarSize = "xs" | "sm" | "md";

export interface GroupAvatarStackProps {
  readonly members: readonly GroupMember[];
  /** Optional custom room avatar: one emoji, or a `monogram:<tone>:<char>` token. */
  readonly avatar?: string | undefined;
  readonly size?: GroupAvatarSize;
  readonly className?: string | undefined;
}

const TILE_PIXEL_SIZE: Record<GroupAvatarSize, number> = { xs: 20, sm: 24, md: 26 };
const TILE_INSET = 1;
const TILE_GAP = 2;
const COLLAGE_LAYOUT: Record<number, string | undefined> = {
  1: css.collageCells1,
  2: css.collageCells2,
  3: css.collageCells3,
  4: css.collageCells4,
};

function renderResolvedAvatar(
  resolved: ResolvedGroupAvatar,
  size: GroupAvatarSize,
  className: string | undefined,
): ReactNode {
  if (resolved.kind === "emoji") {
    return (
      <span
        className={clsx(css.avatar, css.emojiAvatar, css.glyph, css[size], className)}
        aria-hidden="true"
      >
        {resolved.value}
      </span>
    );
  }
  return (
    <span
      className={clsx(css.avatar, css.monogramAvatar, css.glyph, css[size], className)}
      style={{ ["--gav-tone" as string]: ROLE_ACCENT_SWATCHES[resolved.tone] } as CSSProperties}
      aria-hidden="true"
    >
      {resolved.value}
    </span>
  );
}

/** Swatch color of a monogram tone, shared by the avatar tile and the settings tone picker. */
export function groupAvatarToneStyle(tone: GroupAvatarTone): CSSProperties {
  return { ["--gav-tone" as string]: ROLE_ACCENT_SWATCHES[tone] } as CSSProperties;
}

/**
 * Fixed rounded-square group avatar: a 1–4 cell collage of the first active members, or the
 * room's custom monogram / emoji. Empty, unset, and unknown avatars keep the collage.
 */
export function GroupAvatarStack({
  members,
  avatar,
  size = "xs",
  className,
}: GroupAvatarStackProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);
  const customAvatar = resolveGroupAvatar(avatar);
  if (customAvatar !== undefined) return renderResolvedAvatar(customAvatar, size, className);

  const px = TILE_PIXEL_SIZE[size];
  const shown = members.filter((m) => m.status !== "removed").slice(0, 4);
  // One member fills the tile; two to four members share equally sized cells around the gap.
  const memberSize =
    shown.length === 1 ? px - TILE_INSET * 2 : (px - TILE_INSET * 2 - TILE_GAP) / 2;

  return (
    <span className={clsx(css.avatar, css[size], className)} aria-hidden="true">
      {shown.length === 0 ? (
        <span className={css.emptyAvatar}>
          <svg
            viewBox="0 0 16 16"
            width={Math.round(px * 0.85)}
            height={Math.round(px * 0.85)}
            fill="none"
          >
            <circle cx="5.5" cy="6" r="2.2" stroke="currentColor" strokeWidth="1.25" />
            <circle cx="10.8" cy="6.6" r="1.9" stroke="currentColor" strokeWidth="1.25" />
            <path
              d="M2.2 12.6c.4-2 1.7-3.1 3.3-3.1s2.9 1.1 3.3 3.1"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            <path
              d="M9.4 12.6c.3-1.4 1.2-2.2 2.4-2.2 1.1 0 1.9.8 2.2 2.2"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
          </svg>
        </span>
      ) : (
        <span className={clsx(css.collage, COLLAGE_LAYOUT[shown.length])}>
          {shown.map((member) => (
            <span key={member.memberId} className={css.tile}>
              <MemberAvatar member={member} size={memberSize} shape="squircle" />
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

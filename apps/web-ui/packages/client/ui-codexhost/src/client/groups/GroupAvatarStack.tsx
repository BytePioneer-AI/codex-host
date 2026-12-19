/** Single-layer porcelain halo avatars, Morandi accent helpers, and stacked group avatars. */
import {
  useSyncExternalStore,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type {
  GroupMember,
  RoleAccentColor,
  RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import {
  IconCodeOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconGlobeOutlineRegular,
  IconPlanOutlineRegular,
  IconSearchOutlineRegular,
  IconShieldOutlineRegular,
  IconSparkleRegular,
  IconUsersOutlineRegular,
  knownRoleAvatar,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  roleAvatarsVersion,
  subscribeRoleAvatars,
  type IconProps,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { remoteSessionHostIdOf } from "./derive.ts";
import {
  resolveGroupAvatar,
  type GroupAvatarIconId,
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
        size={Math.max(10, Math.round(size * (framed ? 0.58 : 0.62)))}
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

export const GROUP_AVATAR_ICON_COMPONENTS: Record<GroupAvatarIconId, ComponentType<IconProps>> = {
  sparkle: IconSparkleRegular,
  globe: IconGlobeOutlineRegular,
  code: IconCodeOutlineRegular,
  folder: IconFolderOpenOutlineRegular,
  shield: IconShieldOutlineRegular,
  plan: IconPlanOutlineRegular,
  search: IconSearchOutlineRegular,
  users: IconUsersOutlineRegular,
};

function renderResolvedAvatar(resolved: ResolvedGroupAvatar, size: number): ReactNode {
  if (resolved.kind === "emoji") {
    return (
      <span style={{ fontSize: Math.max(10, Math.round(size * 0.68)), lineHeight: 1 }}>
        {resolved.value}
      </span>
    );
  }
  const Icon = GROUP_AVATAR_ICON_COMPONENTS[resolved.id];
  return <Icon size={Math.max(10, Math.round(size * 0.62))} />;
}

/** Render a custom room avatar glyph (emoji or built-in icon) at a square pixel size. */
export function GroupAvatarGlyph({
  avatar,
  size,
}: {
  readonly avatar: string;
  readonly size: number;
}): ReactNode {
  const resolved = resolveGroupAvatar(avatar);
  return resolved === undefined ? null : renderResolvedAvatar(resolved, size);
}

export interface GroupAvatarStackProps {
  readonly members: readonly GroupMember[];
  /** Optional custom room avatar (`emoji` glyph or `icon:<id>` token). */
  readonly avatar?: string | undefined;
  readonly size?: "xs" | "sm" | "md";
  readonly className?: string | undefined;
}

const ITEM_PIXEL_SIZE = {
  xs: 18,
  sm: 22,
  md: 24,
} as const;

/** Compact 2–3 overlapping squircle member avatars, or the room's custom avatar when set. */
export function GroupAvatarStack({
  members,
  avatar,
  size = "xs",
  className,
}: GroupAvatarStackProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);
  const customAvatar = resolveGroupAvatar(avatar);
  const px = ITEM_PIXEL_SIZE[size];

  if (customAvatar !== undefined) {
    return (
      <span
        className={clsx(css.customAvatar, css[size], className)}
        data-group-custom-avatar={customAvatar.kind}
        aria-hidden="true"
      >
        <span className={css.customAvatarInner}>{renderResolvedAvatar(customAvatar, px)}</span>
      </span>
    );
  }

  const active = members.filter((m) => m.status !== "removed");
  const shown = active.slice(0, 3);

  if (shown.length === 0) {
    return (
      <span className={clsx(css.emptyStack, css[size], className)} aria-hidden="true">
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
    );
  }

  return (
    <span className={clsx(css.stack, css[size], className)} aria-hidden="true">
      {shown.map((member, index) => (
        <span
          key={member.memberId}
          className={css.item}
          style={
            {
              zIndex: shown.length - index,
              ["--group-accent" as string]: resolveMemberAccent(member),
            } as CSSProperties
          }
        >
          <MemberAvatar member={member} size={px} shape="squircle" />
        </span>
      ))}
    </span>
  );
}

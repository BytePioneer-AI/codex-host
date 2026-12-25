/** Single-layer porcelain halo avatars, Morandi accent helpers, and group avatars (mosaic, stack, presets). */
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { resolveGroupRoomAvatar } from "@codexhost/shared-contracts/group-chat";
import type {
  GroupMember,
  GroupRoom,
  GroupRoomAvatar as GroupRoomAvatarRef,
  RoleAccentColor,
  RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import {
  groupAvatarUrl,
  knownRoleAvatar,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  roleAvatarsVersion,
  subscribeRoleAvatars,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { remoteSessionHostIdOf } from "./derive.ts";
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
        size={
          size < 14
            ? Math.max(6, Math.min(size - 2, Math.round(size * 0.68)))
            : Math.max(10, Math.round(size * (framed ? 0.58 : 0.62)))
        }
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

export interface GroupAvatarStackProps {
  readonly members: readonly GroupMember[];
  readonly avatar?: GroupRoomAvatarRef | string | null | undefined;
  readonly hostId?: string | undefined;
  readonly size?: "xs" | "sm" | "md" | "lg";
  readonly className?: string | undefined;
}

const STACK_ITEM_PIXEL_SIZE = {
  xs: 22,
  sm: 22,
  md: 24,
  lg: 24,
} as const;

const BOX_METRICS = {
  xs: { box: 22, singleTile: 18, gridTile: 9, gap: 1 },
  sm: { box: 26, singleTile: 20, gridTile: 10, gap: 1 },
  md: { box: 30, singleTile: 24, gridTile: 12, gap: 1.5 },
  lg: { box: 36, singleTile: 30, gridTile: 15, gap: 2 },
} as const;

/** Partition 1–4 members into compact square-grid mosaic rows (1, 1×2, pyramid 1+2, or 2×2). */
export function partitionGroupMosaicRows<T>(members: readonly T[]): readonly (readonly T[])[] {
  const shown = members.slice(0, 4);
  if (shown.length === 0) return [];
  if (shown.length <= 2) return [shown];
  if (shown.length === 3) return [[shown[0]!], [shown[1]!, shown[2]!]];
  return [
    [shown[0]!, shown[1]!],
    [shown[2]!, shown[3]!],
  ];
}

/** Group Chat avatar supporting square-grid 1–4 mosaic (default), classic overlapping stack, curated presets, and custom images. */
export function GroupAvatarStack({
  members,
  avatar,
  hostId,
  size = "xs",
  className,
}: GroupAvatarStackProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);
  const resolvedMode = resolveGroupRoomAvatar(avatar);
  const isCustomImage = resolvedMode.startsWith("custom:");
  const imageSrc =
    resolvedMode.startsWith("builtin:") || isCustomImage
      ? groupAvatarUrl(resolvedMode, hostId)
      : "";
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    setFailedSrc(null);
  }, [imageSrc]);

  const metrics = BOX_METRICS[size];

  if (imageSrc !== "" && failedSrc !== imageSrc) {
    return (
      <span
        className={clsx(css.preset, css[size], className)}
        data-group-avatar-mode={isCustomImage ? "custom" : "preset"}
        data-group-avatar-id={resolvedMode}
        aria-hidden="true"
      >
        <img
          src={imageSrc}
          alt=""
          width={metrics.box}
          height={metrics.box}
          className={css.presetImage}
          draggable={false}
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(imageSrc)}
        />
      </span>
    );
  }

  const active = members.filter((m) => m.status !== "removed");

  if (active.length === 0) {
    const iconPx = Math.round(STACK_ITEM_PIXEL_SIZE[size] * 0.85);
    return (
      <span
        className={clsx(css.emptyStack, css[size], className)}
        data-group-avatar-mode={resolvedMode === "stack" ? "stack" : "mosaic"}
        aria-hidden="true"
      >
        <svg viewBox="0 0 16 16" width={iconPx} height={iconPx} fill="none">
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

  if (resolvedMode === "stack") {
    const shown = active.slice(0, 3);
    const px = STACK_ITEM_PIXEL_SIZE[size];
    return (
      <span
        className={clsx(css.stack, css[size], className)}
        data-group-avatar-mode="stack"
        aria-hidden="true"
      >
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

  const rows = partitionGroupMosaicRows(active);
  const shownCount = Math.min(active.length, 4);
  const tilePx = shownCount === 1 ? metrics.singleTile : metrics.gridTile;

  return (
    <span
      className={clsx(css.mosaic, css[size], className)}
      style={
        {
          ["--group-mosaic-gap" as string]: `${metrics.gap}px`,
        } as CSSProperties
      }
      data-group-avatar-mode="mosaic"
      data-group-mosaic-count={String(shownCount)}
      aria-hidden="true"
    >
      {rows.map((row, rowIndex) => (
        <span key={rowIndex} className={css.mosaicRow}>
          {row.map((member) => (
            <span key={member.memberId} className={css.mosaicTile}>
              <MemberAvatar member={member} size={tilePx} shape="squircle" />
            </span>
          ))}
        </span>
      ))}
    </span>
  );
}

export interface GroupRoomAvatarProps {
  readonly room: Pick<GroupRoom, "members" | "avatar" | "remote">;
  readonly members?: readonly GroupMember[] | undefined;
  readonly size?: GroupAvatarStackProps["size"];
  readonly className?: string | undefined;
}

export function GroupRoomAvatar({
  room,
  members = room.members,
  size,
  className,
}: GroupRoomAvatarProps): ReactNode {
  return (
    <GroupAvatarStack
      members={members}
      avatar={room.avatar}
      hostId={room.remote?.hostId}
      size={size}
      className={className}
    />
  );
}

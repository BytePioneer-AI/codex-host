/** Stacked mini circular avatars for Group Chats and single member avatar renderer. */
import { useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { GroupMember } from "@codexhost/shared-contracts";
import {
  knownRoleAvatar,
  RoleAvatar,
  roleAvatarsVersion,
  subscribeRoleAvatars,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import css from "./GroupAvatarStack.module.css";

export interface MemberAvatarProps {
  readonly member: Pick<GroupMember, "roleSnapshot" | "roleSlug" | "harnessId" | "displayName">;
  readonly size?: number;
  readonly className?: string | undefined;
}

/** Renders a member's otter Role portrait when backed by a Role, or its Harness icon in a circular chip. */
export function MemberAvatar({ member, size = 20, className }: MemberAvatarProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion);
  const roleIdentity =
    member.roleSnapshot ??
    (member.roleSlug !== undefined ? knownRoleAvatar(member.roleSlug) : undefined);

  if (roleIdentity !== undefined) {
    return (
      <RoleAvatar
        avatar={roleIdentity.avatar}
        accentColor={roleIdentity.accentColor}
        size={size}
        className={className}
        fallback={
          <span
            className={clsx(css.harnessAvatar, className)}
            style={{ width: size, height: size }}
            aria-hidden="true"
          >
            <RoleHarnessIcon
              harnessId={member.harnessId}
              size={Math.max(10, Math.round(size * 0.6))}
            />
          </span>
        }
      />
    );
  }

  return (
    <span
      className={clsx(css.harnessAvatar, className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <RoleHarnessIcon harnessId={member.harnessId} size={Math.max(10, Math.round(size * 0.62))} />
    </span>
  );
}

export interface GroupAvatarStackProps {
  readonly members: readonly GroupMember[];
  readonly size?: "xs" | "sm" | "md";
  readonly className?: string | undefined;
}

const ITEM_PIXEL_SIZE = {
  xs: 15,
  sm: 18,
  md: 26,
} as const;

/** Compact 2–3 overlapping circular member avatars distinguishing Group Chats from single Threads. */
export function GroupAvatarStack({
  members,
  size = "xs",
  className,
}: GroupAvatarStackProps): ReactNode {
  const active = members.filter((m) => m.status !== "removed");
  const shown = active.slice(0, 3);
  const px = ITEM_PIXEL_SIZE[size];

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
        <span key={member.memberId} className={css.item} style={{ zIndex: shown.length - index }}>
          <MemberAvatar member={member} size={px} />
        </span>
      ))}
    </span>
  );
}

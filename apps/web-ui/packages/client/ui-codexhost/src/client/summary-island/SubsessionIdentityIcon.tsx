/** Compact Harness + Role identity icon cluster for delegated subsessions. */
import { useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  RoleAvatar,
  RoleBadgeGlyph,
  roleAvatarsVersion,
  sessionRoleAvatar,
  subscribeRoleAvatars,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import type { SummaryIslandSubsessionIdentity } from "./model.ts";
import css from "./SubsessionIdentityIcon.module.css";

export interface SubsessionIdentityIconProps {
  readonly threadId: SessionId;
  readonly identity: SummaryIslandSubsessionIdentity;
  readonly compact?: boolean | undefined;
  readonly roleSize?: number | undefined;
  readonly harnessSize?: number | undefined;
  readonly singleHarnessSize?: number | undefined;
  readonly fallback: ReactNode;
  readonly fallbackClassName?: string | undefined;
  readonly className?: string | undefined;
}

export function SubsessionIdentityIcon({
  threadId,
  identity,
  compact = false,
  roleSize,
  harnessSize,
  singleHarnessSize,
  fallback,
  fallbackClassName,
  className,
}: SubsessionIdentityIconProps): ReactNode {
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);

  const allowIdentity = identity.delegated !== false;
  const activeRole = allowIdentity
    ? sessionRoleAvatar(
        String(threadId),
        identity.roleSnapshot ?? null,
        identity.draftRoleSlug ?? null,
      )
    : undefined;
  const harnessId = allowIdentity ? identity.harnessId?.trim() || undefined : undefined;
  const harnessLabel = identity.harnessName?.trim() || harnessId;
  const roleLabel = activeRole?.name.trim() || undefined;
  const roleSlug = identity.roleSnapshot?.slug ?? identity.draftRoleSlug;

  const resolvedRoleSize = roleSize ?? (compact ? 16 : 18);
  const resolvedHarnessSize = harnessSize ?? (compact ? 12 : 14);
  const resolvedSingleHarnessSize = singleHarnessSize ?? (compact ? 14 : 15);
  const roleGlyphFallback = <RoleBadgeGlyph size={Math.max(11, resolvedRoleSize - 5)} />;

  if (activeRole !== undefined && harnessId !== undefined) {
    const tooltip =
      roleLabel && harnessLabel ? `${roleLabel} · ${harnessLabel}` : (roleLabel ?? harnessLabel);
    return (
      <span
        className={clsx(css.pair, compact && css.pairCompact, className)}
        title={tooltip}
        data-subsession-identity="role-harness"
        data-harness-id={harnessId}
        data-role-slug={roleSlug}
      >
        <RoleAvatar
          avatar={activeRole.avatar}
          hostId={identity.hostId}
          hostOnline={identity.hostOnline}
          accentColor={activeRole.accentColor}
          size={resolvedRoleSize}
          fallback={roleGlyphFallback}
        />
        <span className={css.harnessSlot} aria-hidden="true">
          <RoleHarnessIcon
            harnessId={harnessId}
            hostId={identity.hostId}
            size={resolvedHarnessSize}
          />
        </span>
      </span>
    );
  }

  if (activeRole !== undefined) {
    return (
      <span
        className={clsx(css.singleRole, className)}
        title={roleLabel}
        data-subsession-identity="role"
        data-role-slug={roleSlug}
      >
        <RoleAvatar
          avatar={activeRole.avatar}
          hostId={identity.hostId}
          hostOnline={identity.hostOnline}
          accentColor={activeRole.accentColor}
          size={resolvedRoleSize}
          fallback={roleGlyphFallback}
        />
      </span>
    );
  }

  if (harnessId !== undefined) {
    return (
      <span
        className={clsx(css.singleHarness, compact && css.singleHarnessCompact, className)}
        title={harnessLabel}
        data-subsession-identity="harness"
        data-harness-id={harnessId}
      >
        <RoleHarnessIcon
          harnessId={harnessId}
          hostId={identity.hostId}
          size={resolvedSingleHarnessSize}
        />
      </span>
    );
  }

  return (
    <span className={clsx(fallbackClassName, className)} data-subsession-identity="default">
      {fallback}
    </span>
  );
}

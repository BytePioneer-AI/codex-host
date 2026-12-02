/** Sidebar branding reads durable per-session metadata without retaining/opening history. */
import { useSyncExternalStore } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import {
  harnessIconSources,
  IconDataOutlineRegular,
  knownRoleAvatar,
  RemotePluginIcon,
  RoleAvatar,
  roleAvatarsVersion,
  RoleBadgeGlyph,
  subscribeRoleAvatars,
} from "@deepseek-ai/dsh-client-ui-primitives";

const SIDEBAR_ICON_SIZE = 14;
const DEFAULT_ROLE_ICON_SIZE = 20;

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    /** The bound Harness, or this draft's explicitly selected Harness; never another session's default. */
    harnessIdentity: { id: string; name: string } | null;
    /** Role a blank draft is bound to; its first message creates a Role Thread. */
    draftRoleSlug: string | null;
    /** Frozen Role identity of a Role-created or `@role`-delegated Thread. */
    roleSnapshot: ThreadRoleSnapshot | null;
  }
}

export function SessionHarnessIcon({
  sessionId,
  list,
  roleSize = DEFAULT_ROLE_ICON_SIZE,
}: {
  sessionId: SessionId;
  list: HostObservable<SessionListState>;
  roleSize?: number;
}) {
  const identity = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () => list.getSnapshot().byId[sessionId]?.projectionValues?.harnessIdentity,
  );
  const hostId = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () => list.getSnapshot().byId[sessionId]?.projectionValues?.remoteHost?.hostId,
  );
  const roleSnapshot = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () => list.getSnapshot().byId[sessionId]?.projectionValues?.roleSnapshot ?? null,
  );
  const draftRoleSlug = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () => list.getSnapshot().byId[sessionId]?.projectionValues?.draftRoleSlug ?? null,
  );
  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion);

  const icon = identity ? harnessIconSources(identity.id, hostId) : undefined;
  const harnessFallback =
    identity && icon ? (
      identity.id === "codex" ? (
        <img
          src={icon.src}
          width={SIDEBAR_ICON_SIZE}
          height={SIDEBAR_ICON_SIZE}
          alt=""
          data-native-codex-icon
        />
      ) : (
        <RemotePluginIcon
          id={identity.id}
          src={icon.src}
          presentationUrl={icon.presentationUrl}
          size={SIDEBAR_ICON_SIZE}
          fallback={<IconDataOutlineRegular size={SIDEBAR_ICON_SIZE} />}
        />
      )
    ) : (
      <RoleBadgeGlyph size={SIDEBAR_ICON_SIZE} />
    );

  const draftRole =
    roleSnapshot === null && draftRoleSlug !== null ? knownRoleAvatar(draftRoleSlug) : undefined;
  const activeRole = roleSnapshot ?? draftRole;

  if (activeRole !== undefined) {
    const tooltip = identity?.name ? `${activeRole.name} · ${identity.name}` : activeRole.name;
    return (
      <RoleAvatar
        avatar={activeRole.avatar}
        accentColor={activeRole.accentColor}
        size={roleSize}
        title={tooltip}
        label={tooltip}
        fallback={harnessFallback}
      />
    );
  }

  if (!identity || !icon) return null;
  return (
    <span
      data-harness-id={identity.id}
      title={identity.name}
      role="img"
      aria-label={identity.name}
      style={{
        display: "inline-flex",
        width: SIDEBAR_ICON_SIZE,
        height: SIDEBAR_ICON_SIZE,
        flexShrink: 0,
        color: "inherit",
      }}
    >
      {harnessFallback}
    </span>
  );
}

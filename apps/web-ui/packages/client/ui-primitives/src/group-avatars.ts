/** Browser-side Group Chat avatar URL addressing shared across Web and Desktop surfaces. */
import {
  isBuiltinGroupAvatarId,
  isCustomGroupAvatar,
  type GroupRoomAvatar,
} from "@codexhost/shared-contracts/group-chat";
import { peerIdFromRemoteHostId } from "@codexhost/shared-contracts/remote-peers";

const BUILTIN_GROUP_AVATAR_REV = "1";

let groupAvatarUrlResolver: ((avatar: GroupRoomAvatar | string) => string | undefined) | undefined;

/**
 * Override Group Chat avatar URL resolution (used by Codex Desktop Shadow DOM surfaces
 * to serve inlined WebP data URLs without a same-origin Web HTTP server).
 */
export function setGroupAvatarUrlResolver(
  resolver?: (avatar: GroupRoomAvatar | string) => string | undefined,
): void {
  groupAvatarUrlResolver = resolver;
}

/**
 * Resolve a `builtin:<id>` or local `custom:<file>` Group Chat avatar reference to its Web asset URL.
 * Returns `""` for non-image modes (`"mosaic"`, `"stack"`), remote-peer custom avatars, or invalid IDs.
 */
export function groupAvatarUrl(avatar: GroupRoomAvatar | string, hostId?: string): string {
  if (avatar.startsWith("custom:")) {
    if (!isCustomGroupAvatar(avatar)) return "";
    if (hostId !== undefined && peerIdFromRemoteHostId(hostId) !== undefined) return "";
    const resolved = groupAvatarUrlResolver?.(avatar);
    if (resolved !== undefined) return resolved;
    return `group-avatars/custom/${encodeURIComponent(avatar.slice("custom:".length))}`;
  }
  if (!avatar.startsWith("builtin:")) return "";
  const id = avatar.slice("builtin:".length);
  if (!isBuiltinGroupAvatarId(id)) return "";
  const custom = groupAvatarUrlResolver?.(avatar);
  if (custom !== undefined) return custom;
  return `group-avatars/builtin/${encodeURIComponent(id)}.webp?v=${BUILTIN_GROUP_AVATAR_REV}`;
}

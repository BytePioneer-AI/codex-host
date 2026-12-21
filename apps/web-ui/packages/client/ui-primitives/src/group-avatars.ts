/** Browser-side built-in Group Chat avatar URL addressing shared across Web and Desktop surfaces. */
import {
  isBuiltinGroupAvatarId,
  type GroupRoomAvatar,
} from "@codexhost/shared-contracts/group-chat";

const BUILTIN_GROUP_AVATAR_REV = "1";

let groupAvatarUrlResolver: ((avatar: GroupRoomAvatar | string) => string | undefined) | undefined;

/**
 * Override built-in Group Chat avatar URL resolution (used by Codex Desktop Shadow DOM surfaces
 * to serve inlined WebP data URLs without a same-origin Web HTTP server).
 */
export function setGroupAvatarUrlResolver(
  resolver?: (avatar: GroupRoomAvatar | string) => string | undefined,
): void {
  groupAvatarUrlResolver = resolver;
}

/**
 * Resolve a `builtin:<id>` Group Chat avatar reference to its Web asset URL (or Desktop data URL).
 * Returns `""` for non-builtin modes (`"mosaic"`, `"stack"`) or unrecognized preset IDs.
 */
export function groupAvatarUrl(avatar: GroupRoomAvatar | string): string {
  if (!avatar.startsWith("builtin:")) return "";
  const id = avatar.slice("builtin:".length);
  if (!isBuiltinGroupAvatarId(id)) return "";
  const custom = groupAvatarUrlResolver?.(avatar);
  if (custom !== undefined) return custom;
  return `group-avatars/builtin/${encodeURIComponent(id)}.webp?v=${BUILTIN_GROUP_AVATAR_REV}`;
}

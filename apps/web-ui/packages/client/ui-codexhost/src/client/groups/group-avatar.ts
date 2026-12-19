/** Lightweight group avatar options shared by the settings picker and all GroupAvatarStack surfaces. */
export const GROUP_AVATAR_MAX_LENGTH = 32;
export const GROUP_AVATAR_ICON_PREFIX = "icon:";

export const GROUP_AVATAR_EMOJIS = [
  "🐱",
  "🐶",
  "🦊",
  "🐼",
  "🐨",
  "🐯",
  "🦁",
  "🐸",
  "🐧",
  "🐙",
  "🦄",
  "🐳",
  "🦋",
  "🐢",
  "🌟",
  "⚡",
  "🔥",
  "🌈",
  "🍀",
  "🎯",
  "🚀",
  "🧩",
  "💡",
  "🎨",
] as const;

export const GROUP_AVATAR_ICON_IDS = [
  "sparkle",
  "globe",
  "code",
  "folder",
  "shield",
  "plan",
  "search",
  "users",
] as const;

export type GroupAvatarIconId = (typeof GROUP_AVATAR_ICON_IDS)[number];

export type ResolvedGroupAvatar =
  | { readonly kind: "emoji"; readonly value: string }
  | { readonly kind: "icon"; readonly id: GroupAvatarIconId };

const CONTROL_CHARACTER_PATTERN = /[\p{Cc}]/u;

export function groupAvatarIconToken(id: GroupAvatarIconId): string {
  return `${GROUP_AVATAR_ICON_PREFIX}${id}`;
}

export function isGroupAvatarIconId(value: string): value is GroupAvatarIconId {
  return (GROUP_AVATAR_ICON_IDS as readonly string[]).includes(value);
}

/**
 * Resolve an opaque room `avatar` string for rendering. Invalid values and unknown `icon:<id>`
 * tokens return `undefined` so callers keep the default member stack.
 */
export function resolveGroupAvatar(avatar: string | undefined): ResolvedGroupAvatar | undefined {
  if (avatar === undefined) return undefined;
  if (avatar.length === 0 || avatar.length > GROUP_AVATAR_MAX_LENGTH) return undefined;
  if (avatar !== avatar.trim() || CONTROL_CHARACTER_PATTERN.test(avatar)) return undefined;
  if (avatar.startsWith(GROUP_AVATAR_ICON_PREFIX)) {
    const id = avatar.slice(GROUP_AVATAR_ICON_PREFIX.length);
    return isGroupAvatarIconId(id) ? { kind: "icon", id } : undefined;
  }
  return { kind: "emoji", value: avatar };
}

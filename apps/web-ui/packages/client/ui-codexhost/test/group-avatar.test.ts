import { describe, expect, it } from "vitest";
import {
  GROUP_AVATAR_EMOJIS,
  GROUP_AVATAR_ICON_IDS,
  GROUP_AVATAR_MAX_LENGTH,
  groupAvatarIconToken,
  isGroupAvatarIconId,
  resolveGroupAvatar,
} from "../src/client/groups/group-avatar.ts";

describe("resolveGroupAvatar", () => {
  it("resolves every allowed emoji and treats any other valid short string as an opaque emoji", () => {
    expect(GROUP_AVATAR_EMOJIS).toHaveLength(24);
    for (const emoji of GROUP_AVATAR_EMOJIS) {
      expect(emoji.length).toBeLessThanOrEqual(GROUP_AVATAR_MAX_LENGTH);
      expect(resolveGroupAvatar(emoji)).toEqual({ kind: "emoji", value: emoji });
    }
    expect(resolveGroupAvatar("🦖")).toEqual({ kind: "emoji", value: "🦖" });
    expect(resolveGroupAvatar("custom-avatar")).toEqual({ kind: "emoji", value: "custom-avatar" });
  });

  it("resolves known built-in icon tokens and rejects unknown icon tokens", () => {
    expect(GROUP_AVATAR_ICON_IDS.length).toBeGreaterThanOrEqual(6);
    expect(GROUP_AVATAR_ICON_IDS.length).toBeLessThanOrEqual(10);
    for (const id of GROUP_AVATAR_ICON_IDS) {
      expect(id).toMatch(/^[a-z0-9-]+$/u);
      const token = groupAvatarIconToken(id);
      expect(token).toBe(`icon:${id}`);
      expect(isGroupAvatarIconId(id)).toBe(true);
      expect(resolveGroupAvatar(token)).toEqual({ kind: "icon", id });
    }
    expect(resolveGroupAvatar("icon:unknown")).toBeUndefined();
    expect(resolveGroupAvatar("icon:")).toBeUndefined();
    expect(resolveGroupAvatar("icon:Sparkle")).toBeUndefined();
  });

  it("rejects missing, empty, padded, overlong, and control-character values", () => {
    expect(resolveGroupAvatar(undefined)).toBeUndefined();
    expect(resolveGroupAvatar("")).toBeUndefined();
    expect(resolveGroupAvatar("   ")).toBeUndefined();
    expect(resolveGroupAvatar(" 🐱")).toBeUndefined();
    expect(resolveGroupAvatar("🐱 ")).toBeUndefined();
    expect(resolveGroupAvatar("x".repeat(GROUP_AVATAR_MAX_LENGTH + 1))).toBeUndefined();
    expect(resolveGroupAvatar(`icon:${"a".repeat(GROUP_AVATAR_MAX_LENGTH)}`)).toBeUndefined();
    expect(resolveGroupAvatar("a\nb")).toBeUndefined();
    expect(resolveGroupAvatar("🐱\u0000")).toBeUndefined();
  });
});

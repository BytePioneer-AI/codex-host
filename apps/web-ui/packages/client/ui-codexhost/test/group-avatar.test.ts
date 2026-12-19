import { describe, expect, it } from "vitest";
import {
  GROUP_AVATAR_EMOJIS,
  GROUP_AVATAR_MAX_LENGTH,
  GROUP_AVATAR_TONES,
  defaultGroupAvatarMonogramChar,
  groupAvatarMonogramToken,
  isGroupAvatarTone,
  normalizeGroupAvatarEmoji,
  normalizeGroupAvatarMonogramChar,
  resolveGroupAvatar,
} from "../src/client/groups/group-avatar.ts";

describe("resolveGroupAvatar", () => {
  it("resolves every curated emoji and any other single emoji grapheme cluster", () => {
    expect(GROUP_AVATAR_EMOJIS).toHaveLength(24);
    for (const emoji of GROUP_AVATAR_EMOJIS) {
      expect(emoji.length).toBeLessThanOrEqual(GROUP_AVATAR_MAX_LENGTH);
      expect(resolveGroupAvatar(emoji)).toEqual({ kind: "emoji", value: emoji });
    }
    expect(resolveGroupAvatar("🦖")).toEqual({ kind: "emoji", value: "🦖" });
    // ZWJ family, skin tone, flag, and keycap sequences are each one grapheme cluster.
    for (const emoji of ["👨‍👩‍👧‍👦", "👍🏽", "🇨🇳", "1️⃣"]) {
      expect(resolveGroupAvatar(emoji)).toEqual({ kind: "emoji", value: emoji });
      expect(normalizeGroupAvatarEmoji(` ${emoji} `)).toBe(emoji);
    }
  });

  it("rejects plain text, multi-character text, emoji mixed with text, and overlong clusters", () => {
    expect(resolveGroupAvatar("custom-avatar")).toBeUndefined();
    expect(resolveGroupAvatar("ab")).toBeUndefined();
    expect(resolveGroupAvatar("群")).toBeUndefined();
    expect(resolveGroupAvatar("🐱a")).toBeUndefined();
    expect(resolveGroupAvatar("a🐱")).toBeUndefined();
    expect(resolveGroupAvatar("🐱🐱")).toBeUndefined();
    expect(normalizeGroupAvatarEmoji(" 中文 ")).toBeUndefined();
    expect(normalizeGroupAvatarEmoji("")).toBeUndefined();
    // Families joined by ZWJ form one grapheme cluster that still exceeds the stored limit.
    const overlong = new Array(5).fill("👨‍👩‍👧‍👦").join("\u200D");
    expect(overlong.length).toBeGreaterThan(GROUP_AVATAR_MAX_LENGTH);
    expect(normalizeGroupAvatarEmoji(overlong)).toBeUndefined();
    expect(resolveGroupAvatar(overlong)).toBeUndefined();
  });

  it("builds and resolves monogram tokens for the six Morandi tones", () => {
    expect([...GROUP_AVATAR_TONES]).toEqual(["stone", "rose", "mist", "sage", "amber", "aqua"]);
    for (const tone of GROUP_AVATAR_TONES) {
      expect(isGroupAvatarTone(tone)).toBe(true);
      const token = groupAvatarMonogramToken(tone, "群");
      expect(token).toBe(`monogram:${tone}:群`);
      expect(resolveGroupAvatar(token)).toEqual({ kind: "monogram", tone, value: "群" });
    }
    expect(isGroupAvatarTone("red")).toBe(false);
    // 17 code units is the longest cluster that keeps every tone's token within the limit.
    const longest = "7" + "\u0301".repeat(16);
    for (const tone of GROUP_AVATAR_TONES) {
      expect(resolveGroupAvatar(groupAvatarMonogramToken(tone, longest))?.value).toBe(longest);
    }
  });

  it("normalizes monogram characters to NFKC form with uppercase Latin letters", () => {
    expect(normalizeGroupAvatarMonogramChar("a")).toBe("A");
    expect(normalizeGroupAvatarMonogramChar(" ｚ ")).toBe("Z");
    expect(normalizeGroupAvatarMonogramChar("群")).toBe("群");
    expect(normalizeGroupAvatarMonogramChar("7")).toBe("7");
    expect(normalizeGroupAvatarMonogramChar("\u00E9")).toBe("\u00C9");
    expect(normalizeGroupAvatarMonogramChar("a\u0301")).toBe("\u00C1");
    expect(resolveGroupAvatar("monogram:rose:a")).toEqual({
      kind: "monogram",
      tone: "rose",
      value: "A",
    });
    expect(resolveGroupAvatar("monogram:rose:ａ")).toEqual({
      kind: "monogram",
      tone: "rose",
      value: "A",
    });
  });

  it("rejects monogram tokens with an unknown tone or an unusable character", () => {
    expect(resolveGroupAvatar("monogram:red:A")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone:")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone:a b")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone:.")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone:🐱")).toBeUndefined();
    expect(normalizeGroupAvatarMonogramChar("a群")).toBeUndefined();
    expect(normalizeGroupAvatarMonogramChar(" ")).toBeUndefined();
    expect(normalizeGroupAvatarMonogramChar("#")).toBeUndefined();
    // A keycap is an emoji, a lone combining mark has no base, and a cluster must stay storable.
    expect(resolveGroupAvatar("monogram:stone:1️⃣")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone:\u0301")).toBeUndefined();
    expect(normalizeGroupAvatarMonogramChar("7" + "\u0301".repeat(17))).toBeUndefined();
  });

  it("falls back from legacy built-in icon tokens", () => {
    for (const token of ["icon:sparkle", "icon:globe", "icon:unknown", "icon:"]) {
      expect(resolveGroupAvatar(token)).toBeUndefined();
    }
  });

  it("rejects missing, empty, padded, overlong, and control-character values", () => {
    expect(resolveGroupAvatar(undefined)).toBeUndefined();
    expect(resolveGroupAvatar("")).toBeUndefined();
    expect(resolveGroupAvatar("   ")).toBeUndefined();
    expect(resolveGroupAvatar(" 🐱")).toBeUndefined();
    expect(resolveGroupAvatar("🐱 ")).toBeUndefined();
    expect(resolveGroupAvatar("x".repeat(GROUP_AVATAR_MAX_LENGTH + 1))).toBeUndefined();
    expect(
      resolveGroupAvatar(`monogram:stone:${"a".repeat(GROUP_AVATAR_MAX_LENGTH)}`),
    ).toBeUndefined();
    expect(resolveGroupAvatar("a\nb")).toBeUndefined();
    expect(resolveGroupAvatar("🐱\u0000")).toBeUndefined();
    expect(resolveGroupAvatar("monogram:stone:\u0000")).toBeUndefined();
  });

  it("extracts the default monogram character from a group title", () => {
    expect(defaultGroupAvatarMonogramChar("AI 周会")).toBe("A");
    expect(defaultGroupAvatarMonogramChar("  周会")).toBe("周");
    expect(defaultGroupAvatarMonogramChar("【周会】Group")).toBe("周");
    expect(defaultGroupAvatarMonogramChar("#frontend")).toBe("F");
    expect(defaultGroupAvatarMonogramChar("🐱 群")).toBe("群");
    expect(defaultGroupAvatarMonogramChar("1️⃣ 周会")).toBe("周");
    expect(defaultGroupAvatarMonogramChar("2026 规划")).toBe("2");
    expect(defaultGroupAvatarMonogramChar("!!!")).toBeUndefined();
    expect(defaultGroupAvatarMonogramChar("")).toBeUndefined();
  });
});

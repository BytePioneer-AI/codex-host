/** Lightweight group avatar options shared by the settings picker and all GroupAvatarStack surfaces. */
import type { RoleAccentColor } from "@codexhost/shared-contracts";

export const GROUP_AVATAR_MAX_LENGTH = 32;
export const GROUP_AVATAR_MONOGRAM_PREFIX = "monogram:";
/** Prefix of the built-in icon tokens stored by earlier builds; the UI no longer renders them. */
const LEGACY_ICON_PREFIX = "icon:";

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

/** Morandi tones shared with Role accents; `ROLE_ACCENT_SWATCHES` supplies the color of each. */
export const GROUP_AVATAR_TONES = [
  "stone",
  "rose",
  "mist",
  "sage",
  "amber",
  "aqua",
] as const satisfies readonly RoleAccentColor[];

export type GroupAvatarTone = (typeof GROUP_AVATAR_TONES)[number];

export type ResolvedGroupAvatar =
  | { readonly kind: "emoji"; readonly value: string }
  | { readonly kind: "monogram"; readonly tone: GroupAvatarTone; readonly value: string };

const CONTROL_CHARACTER_PATTERN = /[\p{Cc}]/u;
/** Characters that cannot stand for a name: whitespace, control/format, punctuation, symbols, emoji. */
const NON_NAME_CHARACTER_PATTERN = /[\s\p{C}\p{Z}\p{P}\p{S}\p{Extended_Pictographic}]/u;
const EMOJI_CHARACTER_PATTERN = /\p{Extended_Pictographic}/u;
const EMOJI_KEYCAP_PATTERN = /^[0-9#*]\uFE0F?\u20E3$/u;
const EMOJI_FLAG_PATTERN = /^\p{Regional_Indicator}{2}$/u;
/** A monogram stands on a letter or digit, so a lone combining mark is not one. */
const LETTER_OR_DIGIT_PATTERN = /[\p{L}\p{N}]/u;
/** Room `avatar` limit minus the longest `monogram:<tone>:` prefix, so every tone fits a stored token. */
const MONOGRAM_CHAR_MAX_LENGTH =
  GROUP_AVATAR_MAX_LENGTH - groupAvatarMonogramToken("stone", "").length;

const graphemeSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

/** Split a string into user-perceived characters (grapheme clusters). */
function graphemes(input: string): string[] {
  if (graphemeSegmenter === undefined) return Array.from(input);
  return Array.from(graphemeSegmenter.segment(input), (part) => part.segment);
}

/** The single grapheme cluster of `input`, or `undefined` when `input` holds zero or several. */
function singleGrapheme(input: string): string | undefined {
  const [first, ...rest] = graphemes(input);
  return first !== undefined && rest.length === 0 ? first : undefined;
}

/**
 * Normalize a monogram character: NFKC form, exactly one grapheme cluster built on a letter or
 * digit, no whitespace, control, punctuation, symbol, or emoji, and Latin letters uppercased.
 * Returns `undefined` when the input cannot serve as a monogram.
 */
export function normalizeGroupAvatarMonogramChar(input: string): string | undefined {
  const char = singleGrapheme(input.trim().normalize("NFKC"));
  if (
    char === undefined ||
    NON_NAME_CHARACTER_PATTERN.test(char) ||
    EMOJI_KEYCAP_PATTERN.test(char) ||
    !LETTER_OR_DIGIT_PATTERN.test(char)
  ) {
    return undefined;
  }
  const upper = char.toUpperCase();
  const normalized = singleGrapheme(upper) === undefined ? char : upper;
  return normalized.length <= MONOGRAM_CHAR_MAX_LENGTH ? normalized : undefined;
}

/** The single emoji grapheme cluster (pictographic, keycap, or flag) in `input`, else `undefined`. */
export function normalizeGroupAvatarEmoji(input: string): string | undefined {
  const emoji = singleGrapheme(input.trim());
  if (emoji === undefined || emoji.length > GROUP_AVATAR_MAX_LENGTH) return undefined;
  if (
    EMOJI_CHARACTER_PATTERN.test(emoji) ||
    EMOJI_KEYCAP_PATTERN.test(emoji) ||
    EMOJI_FLAG_PATTERN.test(emoji)
  ) {
    return emoji;
  }
  return undefined;
}

/** First name-bearing character of a group title, skipping whitespace, punctuation, symbols, and emoji. */
export function defaultGroupAvatarMonogramChar(title: string): string | undefined {
  for (const grapheme of graphemes(title.normalize("NFKC"))) {
    const char = normalizeGroupAvatarMonogramChar(grapheme);
    if (char !== undefined) return char;
  }
  return undefined;
}

export function groupAvatarMonogramToken(tone: GroupAvatarTone, char: string): string {
  return `${GROUP_AVATAR_MONOGRAM_PREFIX}${tone}:${char}`;
}

export function isGroupAvatarTone(value: string): value is GroupAvatarTone {
  return (GROUP_AVATAR_TONES as readonly string[]).includes(value);
}

/**
 * Resolve an opaque room `avatar` string for rendering: one emoji, or `monogram:<tone>:<char>`.
 * Invalid values and legacy `icon:<id>` tokens return `undefined`, so callers keep the default
 * member collage.
 */
export function resolveGroupAvatar(avatar: string | undefined): ResolvedGroupAvatar | undefined {
  if (avatar === undefined) return undefined;
  if (avatar.length === 0 || avatar.length > GROUP_AVATAR_MAX_LENGTH) return undefined;
  if (avatar !== avatar.trim() || CONTROL_CHARACTER_PATTERN.test(avatar)) return undefined;

  if (avatar.startsWith(GROUP_AVATAR_MONOGRAM_PREFIX)) {
    const separator = avatar.indexOf(":", GROUP_AVATAR_MONOGRAM_PREFIX.length);
    if (separator === -1) return undefined;
    const tone = avatar.slice(GROUP_AVATAR_MONOGRAM_PREFIX.length, separator);
    const value = normalizeGroupAvatarMonogramChar(avatar.slice(separator + 1));
    return isGroupAvatarTone(tone) && value !== undefined
      ? { kind: "monogram", tone, value }
      : undefined;
  }
  if (avatar.startsWith(LEGACY_ICON_PREFIX)) return undefined;

  const emoji = normalizeGroupAvatarEmoji(avatar);
  return emoji === undefined ? undefined : { kind: "emoji", value: emoji };
}

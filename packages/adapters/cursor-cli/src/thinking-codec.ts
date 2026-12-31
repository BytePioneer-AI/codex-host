import {
  harnessThinkingOptionIdSchema,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

export function isRfc3986UnreservedByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5f || // _
    byte === 0x7e // ~
  );
}

/** Same as RFC 3986 unreserved except `~` is escaped as `%7E` so tier suffixes never collide. */
export function isEscapedModelUnreservedByte(byte: number): boolean {
  return byte !== 0x7e && isRfc3986UnreservedByte(byte);
}

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function encodePercentUtf8(
  value: string,
  isUnescapedByte: (byte: number) => boolean,
): string | undefined {
  if (LONE_SURROGATE.test(value)) return undefined;
  const bytes = Buffer.from(value, "utf8");
  let output = "";
  for (const byte of bytes) {
    if (isUnescapedByte(byte)) output += String.fromCharCode(byte);
    else output += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return output;
}

export function decodePercentUtf8(
  encoded: string,
  isUnescapedByte: (byte: number) => boolean,
): string | undefined {
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length;) {
    const code = encoded.charCodeAt(index);
    if (code === 0x25 /* '%' */) {
      const hex = encoded.slice(index + 1, index + 3);
      if (!/^[0-9A-F]{2}$/u.test(hex)) return undefined;
      const byte = Number.parseInt(hex, 16);
      if (isUnescapedByte(byte)) return undefined;
      bytes.push(byte);
      index += 3;
    } else if (code <= 0x7f && isUnescapedByte(code)) {
      bytes.push(code);
      index += 1;
    } else {
      return undefined;
    }
  }
  try {
    return UTF8_STRICT_DECODER.decode(Uint8Array.from(bytes));
  } catch {
    return undefined;
  }
}

export function decodeStrictBase64UrlUtf8(encoded: string): string | undefined {
  if (!encoded || !/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) return undefined;
  try {
    const decoded = UTF8_STRICT_DECODER.decode(bytes);
    return Buffer.from(decoded, "utf8").toString("base64url") === encoded ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Format a Cursor Thinking combination into its canonical ID:
 * `encodedKey=encodedValue,encodedKey=encodedValue`, sorted by raw key code-unit order.
 */
export function encodeCursorThinkingOptionId(
  entries: readonly (readonly [string, string])[],
): HarnessThinkingOptionId | undefined {
  if (!entries.length) return undefined;
  const sorted = [...entries].sort(([left], [right]) => compareCodeUnits(left, right));
  const parts: string[] = [];
  for (let index = 0; index < sorted.length; index++) {
    const entry = sorted[index];
    if (!entry) return undefined;
    const [key, value] = entry;
    if (!key) return undefined;
    if (index > 0 && sorted[index - 1]?.[0] === key) return undefined;
    const encodedKey = encodePercentUtf8(key, isRfc3986UnreservedByte);
    const encodedValue = encodePercentUtf8(value, isRfc3986UnreservedByte);
    if (encodedKey === undefined || encodedValue === undefined) return undefined;
    parts.push(`${encodedKey}=${encodedValue}`);
  }
  const parsed = harnessThinkingOptionIdSchema.safeParse(parts.join(","));
  return parsed.success ? parsed.data : undefined;
}

/** Strictly decode a canonical Cursor Thinking option ID back into sorted key-value pairs. */
export function decodeCursorThinkingOptionId(id: string): Array<[string, string]> | undefined {
  if (!harnessThinkingOptionIdSchema.safeParse(id).success) return undefined;
  const segments = id.split(",");
  const entries: Array<[string, string]> = [];
  for (const segment of segments) {
    if (!segment) return undefined;
    const separator = segment.indexOf("=");
    if (separator <= 0 || segment.indexOf("=", separator + 1) !== -1) return undefined;
    const key = decodePercentUtf8(segment.slice(0, separator), isRfc3986UnreservedByte);
    const value = decodePercentUtf8(segment.slice(separator + 1), isRfc3986UnreservedByte);
    if (!key || value === undefined) return undefined;
    entries.push([key, value]);
  }
  return encodeCursorThinkingOptionId(entries) === id ? entries : undefined;
}

/** Strictly decode a legacy `cursor.<base64url(JSON)>` Thinking option ID. */
export function decodeLegacyCursorThinkingOptionId(
  id: string,
): Array<[string, string]> | undefined {
  if (!id.startsWith("cursor.")) return undefined;
  const json = decodeStrictBase64UrlUtf8(id.slice(7));
  if (json === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== "string" ||
      !item[0] ||
      typeof item[1] !== "string" ||
      seen.has(item[0])
    )
      return undefined;
    seen.add(item[0]);
    entries.push([item[0], item[1]]);
  }
  return entries;
}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Atomically writes `content` to `filePath` via a sibling temporary file,
 * enforcing restrictive Unix permissions (`0o600` by default) and fsyncing before rename.
 */
export function writeFileAtomicSync(
  filePath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const tmpName = `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    if (process.platform !== "win32") {
      fs.fchmodSync(fd, mode);
    }
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure on cleanup path
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore missing temp file
    }
    throw error;
  }
}

const POSITIVE_U64_DECIMAL_RE = /^[1-9]\d*$/;
const U64_MAX = 18_446_744_073_709_551_615n;

/**
 * Validates a positive unsigned 64-bit integer represented as a canonical decimal string
 * (no sign, leading zeros, fractional part, or exponent).
 */
export function isPositiveU64Decimal(value: unknown): value is string {
  if (typeof value !== "string" || !POSITIVE_U64_DECIMAL_RE.test(value)) {
    return false;
  }
  try {
    return BigInt(value) <= U64_MAX;
  } catch {
    return false;
  }
}

/**
 * Parses a JSON object while losslessly capturing the raw numeric source tokens of
 * specified top-level fields (preserving unsigned 64-bit integers above `Number.MAX_SAFE_INTEGER`).
 */
export function parseJsonObjectWithRawIntegers(
  raw: string,
  integerFields: readonly string[],
): { parsed: Record<string, unknown>; rawIntegers: Map<string, string> } | null {
  const fieldSet = new Set(integerFields);
  const byObject = new WeakMap<object, Map<string, string>>();
  let value: unknown;
  try {
    value = JSON.parse(raw, function (
      this: unknown,
      key: string,
      current: unknown,
      context?: { source?: string },
    ): unknown {
      if (
        key !== "" &&
        fieldSet.has(key) &&
        typeof current === "number" &&
        context &&
        typeof context.source === "string" &&
        this !== null &&
        typeof this === "object"
      ) {
        let map = byObject.get(this);
        if (!map) {
          map = new Map<string, string>();
          byObject.set(this, map);
        }
        map.set(key, context.source);
      }
      return current;
    } as (this: unknown, key: string, value: unknown) => unknown);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return {
    parsed: value as Record<string, unknown>,
    rawIntegers: byObject.get(value) ?? new Map<string, string>(),
  };
}

/**
 * Serializes a flat JSON object, emitting `rawU64Fields` as validated unquoted JSON
 * unsigned 64-bit integer literals so Rust `serde::Deserialize` reads exact `u64` values
 * without JS IEEE-754 rounding.
 */
export function stringifyJsonWithRawU64Fields(
  record: Record<string, unknown>,
  rawU64Fields: readonly string[],
): string {
  const fieldSet = new Set(rawU64Fields);
  const parts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    if (fieldSet.has(key)) {
      if (!isPositiveU64Decimal(value)) {
        throw new Error(`Invalid unsigned 64-bit integer field "${key}": ${String(value)}`);
      }
      parts.push(`${JSON.stringify(key)}:${value}`);
    } else {
      parts.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
    }
  }
  return `{${parts.join(",")}}`;
}

export function writeJsonAtomicSync(filePath: string, value: unknown, mode = 0o600): void {
  writeFileAtomicSync(filePath, `${JSON.stringify(value)}\n`, mode);
}

export function writeJsonAtomicWithRawU64Sync(
  filePath: string,
  record: Record<string, unknown>,
  rawU64Fields: readonly string[],
  mode = 0o600,
): void {
  writeFileAtomicSync(filePath, `${stringifyJsonWithRawU64Fields(record, rawU64Fields)}\n`, mode);
}

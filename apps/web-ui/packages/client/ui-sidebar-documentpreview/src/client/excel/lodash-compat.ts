/**
 * Targeted lodash compatibility shim for FortuneSheet inside the lazy Excel chunk.
 * Replaces the monolithic 533 KB CJS `lodash` bundle with native ES helpers for
 * simple operations plus individual `lodash/<fn>.js` imports for deep/iteratee APIs.
 */
import camelCase from "lodash/camelCase.js";
import clone from "lodash/clone.js";
import cloneDeep from "lodash/cloneDeep.js";
import debounce from "lodash/debounce.js";
import differenceBy from "lodash/differenceBy.js";
import every from "lodash/every.js";
import filter from "lodash/filter.js";
import find from "lodash/find.js";
import findIndex from "lodash/findIndex.js";
import forEach from "lodash/forEach.js";
import get from "lodash/get.js";
import has from "lodash/has.js";
import isEqual from "lodash/isEqual.js";
import isPlainObject from "lodash/isPlainObject.js";
import kebabCase from "lodash/kebabCase.js";
import map from "lodash/map.js";
import maxBy from "lodash/maxBy.js";
import omit from "lodash/omit.js";
import partition from "lodash/partition.js";
import pick from "lodash/pick.js";
import reduce from "lodash/reduce.js";
import set from "lodash/set.js";
import some from "lodash/some.js";
import sortBy from "lodash/sortBy.js";

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const sameValueZero = (a: unknown, b: unknown): boolean => a === b || (a !== a && b !== b);

const isArray = Array.isArray;

const isUndefined = (value: unknown): value is undefined => value === undefined;

const isNull = (value: unknown): value is null => value === null;

const isNil = (value: unknown): value is null | undefined => value == null;

const isString = (value: unknown): value is string =>
  typeof value === "string" ||
  (typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object String]");

const isNumber = (value: unknown): value is number =>
  typeof value === "number" ||
  (typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object Number]");

const isNaN = (value: unknown): boolean => isNumber(value) && Number.isNaN(Number(value));

const keys = (object: unknown): string[] => (object == null ? [] : Object.keys(Object(object)));

const values = (object: unknown): unknown[] =>
  object == null ? [] : Object.values(Object(object));

const assign = <T extends Record<string, unknown>>(target: T, ...sources: unknown[]): T =>
  Object.assign(target, ...sources) as T;

const assignIn = <T extends Record<string, unknown>>(target: T, ...sources: unknown[]): T => {
  const out = Object(target) as Record<string, unknown>;
  for (const source of sources) {
    if (source == null) continue;
    const obj = Object(source) as Record<string, unknown>;
    for (const key in obj) {
      out[key] = obj[key];
    }
  }
  return out as T;
};

const last = <T>(array: readonly T[] | null | undefined): T | undefined =>
  array != null && array.length > 0 ? array[array.length - 1] : undefined;

const initial = <T>(array: readonly T[] | null | undefined): T[] =>
  array != null && array.length > 1 ? array.slice(0, -1) : [];

const flatten = (array: readonly unknown[] | null | undefined): unknown[] => {
  if (array == null || array.length === 0) return [];
  const result: unknown[] = [];
  for (let i = 0; i < array.length; i += 1) {
    const item = array[i];
    if (Array.isArray(item)) {
      for (let j = 0; j < item.length; j += 1) result.push(item[j]);
    } else {
      result.push(item);
    }
  }
  return result;
};

const concat = (array: unknown, ...rest: unknown[]): unknown[] => {
  const base = Array.isArray(array) ? array.slice() : array === undefined ? [] : [array];
  return base.concat(...rest);
};

const startsWith = (string?: string | null, target?: string | null, position?: number): boolean => {
  const s = string == null ? "" : String(string);
  const t = target == null ? "" : String(target);
  const pos =
    position === undefined ? 0 : Math.min(Math.max(Math.trunc(position) || 0, 0), s.length);
  return s.startsWith(t, pos);
};

const fromPairs = (
  pairs: readonly (readonly [PropertyKey, unknown])[] | null | undefined,
): Record<PropertyKey, unknown> => {
  const out: Record<PropertyKey, unknown> = {};
  if (pairs == null) return out;
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i];
    if (pair != null) out[pair[0]] = pair[1];
  }
  return out;
};

const toPairs = (object: unknown): [unknown, unknown][] => {
  if (object == null) return [];
  if (object instanceof Map) return [...object.entries()];
  if (object instanceof Set) return [...object.values()].map((value) => [value, value]);
  return Object.entries(Object(object));
};

const times = <T = number>(n: number, iteratee?: (index: number) => T): T[] => {
  const count = Math.max(0, Math.floor(Number(n) || 0));
  const out = new Array<T>(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = iteratee ? iteratee(i) : (i as unknown as T);
  }
  return out;
};

const escape = (string?: string | null): string => {
  const s = string == null ? "" : String(string);
  return s.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
};

const trim = (string?: string | null, chars?: string): string => {
  const s = string == null ? "" : String(string);
  if (s === "" || chars === undefined) return s.trim();
  if (chars === "") return s;
  const charSet = new Set(Array.from(String(chars)));
  const codePoints = Array.from(s);
  let start = 0;
  let end = codePoints.length;
  while (start < end && charSet.has(codePoints[start]!)) start += 1;
  while (end > start && charSet.has(codePoints[end - 1]!)) end -= 1;
  return codePoints.slice(start, end).join("");
};

const round = (number: number, precision = 0): number => {
  const n = Number(number);
  const p = Math.min(Math.max(Math.trunc(Number(precision) || 0), -292), 292);
  if (!Number.isFinite(n) || p === 0) return Math.round(n);
  const split = `${n}e`.split("e");
  const shifted = Math.round(Number(`${split[0]}e${Number(split[1]) + p}`));
  const back = `${shifted}e`.split("e");
  return Number(`${back[0]}e${Number(back[1]) - p}`);
};

const indexOf = (
  array: readonly unknown[] | null | undefined,
  value: unknown,
  fromIndex = 0,
): number => {
  if (array == null || array.length === 0) return -1;
  let start = Math.trunc(Number(fromIndex) || 0);
  if (start < 0) start = Math.max(array.length + start, 0);
  for (let i = start; i < array.length; i += 1) {
    if (sameValueZero(array[i], value)) return i;
  }
  return -1;
};

const uniq = <T>(array: readonly T[] | null | undefined): T[] =>
  array == null ? [] : Array.from(new Set(array));

const union = <T>(...arrays: readonly (readonly T[] | null | undefined)[]): T[] => {
  const seen = new Set<T>();
  for (const array of arrays) {
    if (!Array.isArray(array)) continue;
    for (const item of array) seen.add(item);
  }
  return Array.from(seen);
};

const without = <T>(array: readonly T[] | null | undefined, ...drop: readonly T[]): T[] => {
  if (!Array.isArray(array)) return [];
  if (drop.length === 0) return array.slice();
  const excluded = new Set(drop);
  return array.filter((item) => !excluded.has(item));
};

const pull = <T>(array: T[] | null | undefined, ...drop: readonly T[]): T[] => {
  if (!Array.isArray(array)) return [] as T[];
  if (drop.length === 0) return array;
  const excluded = new Set(drop);
  let write = 0;
  for (let read = 0; read < array.length; read += 1) {
    const item = array[read]!;
    if (!excluded.has(item)) {
      array[write] = item;
      write += 1;
    }
  }
  array.length = write;
  return array;
};

const zip = (...arrays: readonly (readonly unknown[] | null | undefined)[]): unknown[][] => {
  const valid = arrays.filter((arr): arr is readonly unknown[] => Array.isArray(arr));
  if (valid.length === 0) return [];
  const maxLen = valid.reduce((max, arr) => Math.max(max, arr.length), 0);
  const out: unknown[][] = new Array(maxLen);
  for (let i = 0; i < maxLen; i += 1) {
    out[i] = valid.map((arr) => arr[i]);
  }
  return out;
};

const xor = <T>(...arrays: readonly (readonly T[] | null | undefined)[]): T[] => {
  const valid = arrays.filter((arr): arr is readonly T[] => Array.isArray(arr));
  const counts = new Map<T, number>();
  const ordered: T[] = [];
  for (const arr of valid) {
    const uniqueInArr = new Set(arr);
    for (const item of uniqueInArr) {
      const prev = counts.get(item) ?? 0;
      if (prev === 0) ordered.push(item);
      counts.set(item, prev + 1);
    }
  }
  return ordered.filter((item) => counts.get(item) === 1);
};

const size = (collection: unknown): number => {
  if (collection == null) return 0;
  if (Array.isArray(collection) || typeof collection === "string") return collection.length;
  if (collection instanceof Map || collection instanceof Set) return collection.size;
  if (typeof collection === "object") return Object.keys(collection).length;
  return 0;
};

const isEmpty = (value: unknown): boolean => {
  if (value == null) return true;
  if (Array.isArray(value) || typeof value === "string") return value.length === 0;
  if (value instanceof Map || value instanceof Set) return value.size === 0;
  if (typeof value === "object") {
    if (typeof (value as { length?: unknown }).length === "number" && ArrayBuffer.isView(value)) {
      return (value as ArrayBufferView & { length: number }).length === 0;
    }
    return Object.keys(value).length === 0;
  }
  return true;
};

const includes = (collection: unknown, value: unknown, fromIndex = 0): boolean => {
  if (collection == null) return false;
  if (typeof collection === "string") {
    return collection.includes(String(value), Math.max(0, Math.trunc(Number(fromIndex) || 0)));
  }
  const items = Array.isArray(collection) ? collection : Object.values(Object(collection));
  return indexOf(items, value, fromIndex) !== -1;
};

const sortedIndex = (array: readonly unknown[] | null | undefined, value: unknown): number => {
  if (array == null || array.length === 0) return 0;
  let low = 0;
  let high = array.length;
  const valIsNaN = value !== value;
  const valIsNull = value === null;
  const valIsUndefined = value === undefined;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const computed = array[mid];
    const less =
      computed !== undefined &&
      !valIsNaN &&
      (valIsUndefined
        ? true
        : computed === null
          ? !valIsNull
          : !valIsNull && (computed as number) < (value as number));
    if (less) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return high;
};

const methods = {
  assign,
  assignIn,
  camelCase,
  clone,
  cloneDeep,
  concat,
  debounce,
  differenceBy,
  escape,
  every,
  filter,
  find,
  findIndex,
  flatten,
  forEach,
  fromPairs,
  get,
  has,
  includes,
  indexOf,
  initial,
  isArray,
  isEmpty,
  isEqual,
  isNaN,
  isNil,
  isNull,
  isNumber,
  isPlainObject,
  isString,
  isUndefined,
  kebabCase,
  keys,
  last,
  map,
  maxBy,
  omit,
  partition,
  pick,
  pull,
  reduce,
  round,
  set,
  size,
  some,
  sortBy,
  sortedIndex,
  startsWith,
  times,
  toPairs,
  trim,
  union,
  uniq,
  values,
  without,
  xor,
  zip,
} as const;

type LodashMethods = typeof methods;
type LodashChain = {
  readonly [K in keyof LodashMethods]: (...args: unknown[]) => LodashChain;
} & {
  value(): unknown;
  valueOf(): unknown;
};

function createChain(initialValue: unknown): LodashChain {
  const wrapper: Record<string, unknown> = {
    value: () => initialValue,
    valueOf: () => initialValue,
  };
  for (const [name, fn] of Object.entries(methods)) {
    wrapper[name] = (...args: unknown[]) =>
      createChain((fn as (...fnArgs: unknown[]) => unknown)(initialValue, ...args));
  }
  return wrapper as unknown as LodashChain;
}

/** Callable lodash-compatible entry supporting both `_.fn(...)` and `_(val).fn(...).valueOf()`. */
function lodashCompat(value: unknown): LodashChain {
  return createChain(value);
}

const _ = Object.assign(lodashCompat, methods);

export {
  assign,
  assignIn,
  camelCase,
  clone,
  cloneDeep,
  concat,
  debounce,
  differenceBy,
  escape,
  every,
  filter,
  find,
  findIndex,
  flatten,
  forEach,
  fromPairs,
  get,
  has,
  includes,
  indexOf,
  initial,
  isArray,
  isEmpty,
  isEqual,
  isNaN,
  isNil,
  isNull,
  isNumber,
  isPlainObject,
  isString,
  isUndefined,
  kebabCase,
  keys,
  last,
  map,
  maxBy,
  omit,
  partition,
  pick,
  pull,
  reduce,
  round,
  set,
  size,
  some,
  sortBy,
  sortedIndex,
  startsWith,
  times,
  toPairs,
  trim,
  union,
  uniq,
  values,
  without,
  xor,
  zip,
};
export default _;

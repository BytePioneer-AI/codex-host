/** Shared renderer failure categories. @module */

/** Renderer assembly failures that must escape component error boundaries. */
export class SlotAssemblyError extends Error {}

/** Reset-key fragment identifying a list slot's excluded entries. */
export function excludeKey(exclude: string | readonly string[] | undefined): string {
  if (exclude === undefined) return "";
  return typeof exclude === "string" ? exclude : exclude.join(",");
}

/** Hide one excluded entry id, or a list of ids, from a list slot's dispatch. */
export function filterExcluded<T extends { readonly id?: string | undefined }>(
  list: readonly T[],
  exclude: string | readonly string[] | undefined,
): T[] {
  if (exclude === undefined) return [...list];
  const excluded = typeof exclude === "string" ? new Set([exclude]) : new Set(exclude);
  return list.filter((item) => item.id === undefined || !excluded.has(item.id));
}

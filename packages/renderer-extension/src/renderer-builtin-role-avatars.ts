/**
 * Built-in Role avatar resolution for Codex Desktop without waiting on
 * `desktop-surfaces` initialization or duplicating assets across bundles.
 */

declare const __CODEXHOST_BUILTIN_ROLE_AVATARS__: Readonly<Record<string, string>> | undefined;

type BuiltinRoleAvatarsGlobal = {
  __codexhostBuiltinRoleAvatarsV1?: Readonly<Record<string, string>>;
};

function readBundledBuiltinAvatars(): Readonly<Record<string, string>> {
  if (
    typeof __CODEXHOST_BUILTIN_ROLE_AVATARS__ === "object" &&
    __CODEXHOST_BUILTIN_ROLE_AVATARS__ !== null
  ) {
    return __CODEXHOST_BUILTIN_ROLE_AVATARS__;
  }
  return {};
}

/**
 * Publish bundled builtin Role avatar data URLs onto `ownerWindow` once so
 * appended `desktop-surfaces` can reuse them without bundling a second copy.
 */
export function publishBuiltinRoleAvatars(ownerWindow: Window | null | undefined): void {
  if (!ownerWindow) return;
  const bundled = readBundledBuiltinAvatars();
  if (Object.keys(bundled).length === 0) return;
  (ownerWindow as Window & BuiltinRoleAvatarsGlobal).__codexhostBuiltinRoleAvatarsV1 = bundled;
}

/** Resolve a `builtin:<id>` Role avatar to an inline WebP data URL, or `""` if unknown. */
export function resolveBuiltinRoleAvatarUrl(avatar: string, ownerWindow?: Window | null): string {
  if (!avatar.startsWith("builtin:")) return "";
  const id = avatar.slice("builtin:".length);
  if (!id) return "";
  const bundled = readBundledBuiltinAvatars()[id];
  if (bundled) return bundled;
  const windowMap = (ownerWindow as (Window & BuiltinRoleAvatarsGlobal) | null | undefined)
    ?.__codexhostBuiltinRoleAvatarsV1;
  if (windowMap?.[id]) return windowMap[id];
  const globalMap = (globalThis as BuiltinRoleAvatarsGlobal).__codexhostBuiltinRoleAvatarsV1;
  return globalMap?.[id] ?? "";
}

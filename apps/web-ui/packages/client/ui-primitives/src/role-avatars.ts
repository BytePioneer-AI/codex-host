/** Browser-side Role avatar addressing and the muted accent palette shared by every Role surface. */
import { peerIdFromRemoteHostId } from "@codexhost/shared-contracts/remote-peers";
import type { RoleAccentColor, RoleAvatar } from "@codexhost/shared-contracts/roles";

/** Low-saturation swatch per Role accent; used only for hairline rings and ribbon tints. */
export const ROLE_ACCENT_SWATCHES: Readonly<Record<RoleAccentColor, string>> = {
  stone: "#8e8a84",
  rose: "#b48a8a",
  mist: "#8a9aae",
  sage: "#8fa393",
  amber: "#c2a16e",
  aqua: "#7fa5a6",
};

const BUILTIN_ROLE_AVATAR_REV = "2";

let roleAvatarUrlResolver: ((avatar: RoleAvatar | string) => string | undefined) | undefined;

/**
 * Override Role avatar URL resolution (used by Codex Desktop Shadow DOM surfaces to serve
 * inlined builtin portrait data URLs without a same-origin Web HTTP server).
 */
export function setRoleAvatarUrlResolver(
  resolver?: (avatar: RoleAvatar | string) => string | undefined,
): void {
  roleAvatarUrlResolver = resolver;
}

/**
 * Resolve a Role avatar reference to the Web route that serves it.
 * @param avatar - `builtin:<id>`, `custom:<file>`, or `catalog:<file>` from the Role contract.
 * @param hostId - The owning Host when resolving a Thread's avatar.
 * @returns a page-relative URL, matching the other same-origin Web routes.
 */
export function roleAvatarUrl(avatar: RoleAvatar | string, hostId?: string): string {
  const peerId = hostId === undefined ? undefined : peerIdFromRemoteHostId(hostId);
  if (peerId !== undefined && avatar.startsWith("custom:")) {
    return `role-avatars/peer/${encodeURIComponent(peerId)}/custom/${encodeURIComponent(avatar.slice("custom:".length))}`;
  }
  const custom = roleAvatarUrlResolver?.(avatar);
  if (custom !== undefined) return custom;
  if (avatar.startsWith("builtin:"))
    return `role-avatars/builtin/${encodeURIComponent(avatar.slice("builtin:".length))}.webp?v=${BUILTIN_ROLE_AVATAR_REV}`;
  if (avatar.startsWith("custom:"))
    return `role-avatars/custom/${encodeURIComponent(avatar.slice("custom:".length))}`;
  if (avatar.startsWith("catalog:"))
    return `role-avatars/catalog/${encodeURIComponent(avatar.slice("catalog:".length))}`;
  return "";
}

/** Avatar facts a mention chip needs when it only knows the Role slug. */
export interface RoleAvatarIdentity {
  readonly avatar: RoleAvatar;
  readonly accentColor: RoleAccentColor;
  readonly name: string;
}

const known = new Map<string, RoleAvatarIdentity>();
let version = 0;
const listeners = new Set<() => void>();

/** Subscribe to updates of the page-wide slug-to-avatar lookup. */
export function subscribeRoleAvatars(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Monotonic version incremented on every `publishRoleAvatars` update. */
export function roleAvatarsVersion(): number {
  return version;
}

/**
 * Replace the slug-to-avatar lookup used by inline `@role` chips.
 * @param roles - the current Role list.
 */
export function publishRoleAvatars(
  roles: readonly (RoleAvatarIdentity & { readonly slug: string })[],
): void {
  known.clear();
  for (const role of roles)
    known.set(role.slug, { avatar: role.avatar, accentColor: role.accentColor, name: role.name });
  version += 1;
  for (const listener of listeners) listener();
}

/**
 * @param slug - Role slug from a `subagent://codexhost-role/<slug>` carrier.
 * @returns the Role's avatar facts when the Role is still known to this page.
 */
export function knownRoleAvatar(slug: string): RoleAvatarIdentity | undefined {
  return known.get(slug);
}

/** Remote Threads show their owning Host's snapshot, not this page's Role registry. */
export function sessionRoleAvatar(
  sessionId: string,
  snapshot: (RoleAvatarIdentity & { readonly slug: string }) | null | undefined,
  draftRoleSlug?: string | null,
): RoleAvatarIdentity | undefined {
  if (sessionId.startsWith("web-remote:")) return snapshot ?? undefined;
  if (snapshot) return knownRoleAvatar(snapshot.slug) ?? snapshot;
  return draftRoleSlug ? knownRoleAvatar(draftRoleSlug) : undefined;
}

export const ROLE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export const ROLE_ACCENT_COLORS = ["stone", "rose", "mist", "sage", "amber", "aqua"] as const;

export const BUILTIN_ROLE_AVATAR_IDS = [
  "pm-otter",
  "frontend-otter",
  "backend-otter",
  "reviewer-otter",
  "idea-otter",
  "researcher-otter",
  "writer-otter",
  "architect-otter",
  "debugger-otter",
  "tester-otter",
  "classic-otter",
  "ops-otter",
  "security-otter",
  "audio-otter",
  "scholar-otter",
  "data-otter",
  "advisor-otter",
  "builder-otter",
  "wizard-otter",
  "sailor-otter",
] as const;

export const ROLE_AVATAR_FILENAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/u;

export type RoleSlug = string;
export type RoleAccentColor = (typeof ROLE_ACCENT_COLORS)[number];
export type BuiltinRoleAvatar = `builtin:${(typeof BUILTIN_ROLE_AVATAR_IDS)[number]}`;
export type CustomRoleAvatar = `custom:${string}`;
export type CatalogRoleAvatar = `catalog:${string}`;
export type RoleAvatar = BuiltinRoleAvatar | CustomRoleAvatar;
export type RoleCatalogAvatar = BuiltinRoleAvatar | CatalogRoleAvatar;
export type SaveRoleAvatar = RoleAvatar | CatalogRoleAvatar;

function shortAvatarHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Deterministic `custom:<file>` name for a curated `catalog:<file>` avatar when installed locally. */
export function materializedCatalogAvatar(avatar: CatalogRoleAvatar): CustomRoleAvatar {
  const filename = avatar.slice("catalog:".length);
  const direct = `catalog-${filename}`;
  if (ROLE_AVATAR_FILENAME_PATTERN.test(direct)) {
    return `custom:${direct}` as CustomRoleAvatar;
  }
  const dot = filename.lastIndexOf(".");
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const ext = dot > 0 ? filename.slice(dot + 1) : "png";
  return `custom:cat-${stem.slice(0, 48)}-${shortAvatarHash(filename)}.${ext}` as CustomRoleAvatar;
}

export const ROLES_LIST_METHOD = "codexhost/roles/list";
export const ROLES_GET_METHOD = "codexhost/roles/get";
export const ROLES_SAVE_METHOD = "codexhost/roles/save";
export const ROLES_DELETE_METHOD = "codexhost/roles/delete";
export const ROLES_CATALOG_METHOD = "codexhost/roles/catalog";
export const ROLES_LIKE_METHOD = "codexhost/roles/like";
export const ROLES_AVATAR_METHOD = "codexhost/roles/avatar";
export const ROLES_SET_THREAD_METHOD = "codexhost/roles/setThread";
export const ROLES_CHANGED_EVENT = "codexhost/roles/changed";

export const ROLE_LIKES_MAX_PER_ROLE = 5;

export const ROLE_CATALOG_URL =
  "https://raw.githubusercontent.com/BytePioneer-AI/codexhost-extensions-registry/main/roles-catalog.json";
export const ROLE_CATALOG_MIRROR_URL =
  "https://cdn.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles-catalog.json";
export const ROLE_CATALOG_MIRROR_URLS = [
  ROLE_CATALOG_MIRROR_URL,
  "https://fastly.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles-catalog.json",
  "https://gcore.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles-catalog.json",
] as const;
export const ROLE_CATALOG_URLS = [ROLE_CATALOG_URL, ...ROLE_CATALOG_MIRROR_URLS] as const;
export const ROLE_CATALOG_ASSET_BASE_URL =
  "https://raw.githubusercontent.com/BytePioneer-AI/codexhost-extensions-registry/main/roles/assets";
export const ROLE_CATALOG_ASSET_MIRROR_BASE_URL =
  "https://cdn.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles/assets";
export const ROLE_CATALOG_ASSET_BASE_URLS = [
  ROLE_CATALOG_ASSET_BASE_URL,
  ROLE_CATALOG_ASSET_MIRROR_BASE_URL,
  "https://fastly.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles/assets",
  "https://gcore.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles/assets",
] as const;
export const ROLE_CATALOG_SUBMIT_URL =
  "https://github.com/BytePioneer-AI/codexhost-extensions-registry/issues/new?template=submit-role.yml";
export const ROLE_CATALOG_STATS_URL = "https://ext-stats.chost.dev";

const ROLE_MODEL_TIER_SUFFIX = /~(fast|ultrafast)$/u;

/** Convert a persisted Role model string (`id`, `id~fast`, or `id~ultrafast`) to the UI `ModelSelection` key. */
export function roleModelToSelectionKey(model: string): string {
  if (typeof model !== "string" || model.length === 0 || model.length > 512) {
    throw new RangeError("Role model must be a non-empty string up to 512 characters");
  }
  if (/\p{Cc}/u.test(model)) {
    throw new RangeError("Role model must not contain control characters");
  }
  const match = ROLE_MODEL_TIER_SUFFIX.exec(model);
  if (match && match.index > 0) {
    const id = model.slice(0, match.index);
    const tier = match[1] === "fast" ? "priority" : "ultrafast";
    return `${id}\u001f${tier}`;
  }
  return model;
}

import { z } from "zod";
import { harnessPermissionModeIdSchema } from "./harness-permission-modes.js";
import { harnessIdSchema, harnessThinkingOptionIdSchema } from "./ids.js";

export const roleSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
export const roleModelSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/\p{Cc}/u.test(value), "Role model must not contain control characters");
export const roleAccentColorSchema = z.enum(["stone", "rose", "mist", "sage", "amber", "aqua"]);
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
export const builtinRoleAvatarSchema = z.templateLiteral([
  "builtin:",
  z.enum(BUILTIN_ROLE_AVATAR_IDS),
]);
export const ROLE_AVATAR_FILENAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/u;
export const customRoleAvatarSchema = z.templateLiteral([
  "custom:",
  z.string().regex(ROLE_AVATAR_FILENAME_PATTERN),
]);
export const catalogRoleAvatarSchema = z.templateLiteral([
  "catalog:",
  z.string().regex(ROLE_AVATAR_FILENAME_PATTERN),
]);
export const roleAvatarSchema = z.union([builtinRoleAvatarSchema, customRoleAvatarSchema]);
export const roleCatalogAvatarSchema = z.union([builtinRoleAvatarSchema, catalogRoleAvatarSchema]);
export const saveRoleAvatarSchema = z.union([roleAvatarSchema, catalogRoleAvatarSchema]);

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

const httpsUrlSchema = z
  .string()
  .url()
  .max(2_048)
  .refine((value) => /^https:\/\//i.test(value), "URL must use https://");

export const localizedRoleTextSchema = z.object({
  en: z.string().trim().min(1).max(2_000),
  "zh-CN": z.string().trim().min(1).max(2_000),
});

export const roleCatalogEntrySchema = z.object({
  slug: roleSlugSchema,
  name: localizedRoleTextSchema,
  description: localizedRoleTextSchema,
  avatar: roleCatalogAvatarSchema,
  accentColor: roleAccentColorSchema,
  recommendedHarnessId: harnessIdSchema.optional(),
  author: z.string().trim().min(1).max(128),
  authorUrl: httpsUrlSchema.optional(),
  sourceUrl: httpsUrlSchema.optional(),
  license: z.string().trim().min(1).max(64).optional(),
  official: z.boolean().optional(),
  instructions: z.string().trim().min(1).max(100_000),
  updatedAt: z.iso.datetime(),
});

export const roleCatalogDocumentSchema = z.object({
  formatVersion: z.literal(1),
  generatedAt: z.iso.datetime(),
  roles: z.array(roleCatalogEntrySchema),
});

const roleIdentitySchema = z.object({
  slug: roleSlugSchema,
  name: z.string().refine((name) => name.trim().length > 0),
  avatar: roleAvatarSchema,
  accentColor: roleAccentColorSchema,
});
export const threadRoleSnapshotSchema = roleIdentitySchema.readonly();
export const agentRoleSchema = roleIdentitySchema.extend({
  description: z.string(),
  harnessId: harnessIdSchema,
  model: roleModelSchema.optional(),
  thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
  /**
   * Local default Permission Mode for new Group Chat members created from this Role. The Host
   * keeps it outside the Role Markdown file, so a shared file or a catalog entry cannot set it.
   */
  permissionModeId: harnessPermissionModeIdSchema.optional(),
  instructions: z.string(),
  updatedAt: z.iso.datetime(),
});
export const saveAgentRoleInputSchema = agentRoleSchema
  .omit({ updatedAt: true, avatar: true })
  .extend({ avatar: saveRoleAvatarSchema })
  .partial({ slug: true });

export const ROLES_LIST_METHOD = "codexhost/roles/list";
export const ROLES_GET_METHOD = "codexhost/roles/get";
export const ROLES_SAVE_METHOD = "codexhost/roles/save";
export const ROLES_DELETE_METHOD = "codexhost/roles/delete";
export const ROLES_CATALOG_METHOD = "codexhost/roles/catalog";
export const ROLES_LIKE_METHOD = "codexhost/roles/like";
export const ROLES_AVATAR_METHOD = "codexhost/roles/avatar";
export const ROLES_CHANGED_EVENT = "codexhost/roles/changed";

export const ROLE_LIKES_MAX_PER_ROLE = 5;

export const ROLE_CATALOG_URL =
  "https://raw.githubusercontent.com/BytePioneer-AI/codexhost-extensions-registry/main/roles-catalog.json";
export const ROLE_CATALOG_MIRROR_URL =
  "https://cdn.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles-catalog.json";
export const ROLE_CATALOG_URLS = [
  ROLE_CATALOG_URL,
  ROLE_CATALOG_MIRROR_URL,
  "https://fastly.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles-catalog.json",
  "https://gcore.jsdelivr.net/gh/BytePioneer-AI/codexhost-extensions-registry@main/roles-catalog.json",
] as const;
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

export const rolesListParamsSchema = z.object({
  locale: z.string().trim().min(1).max(64).optional(),
});
export const rolesListResultSchema = z.object({ roles: z.array(agentRoleSchema) });
export const rolesGetParamsSchema = z.object({ slug: roleSlugSchema });
export const rolesGetResultSchema = z.object({ role: agentRoleSchema.nullable() });
export const rolesSaveParamsSchema = saveAgentRoleInputSchema;
export const rolesSaveResultSchema = z.object({ role: agentRoleSchema });
export const rolesDeleteParamsSchema = rolesGetParamsSchema;
export const rolesDeleteResultSchema = z.object({ deleted: z.boolean() });
export const rolesCatalogParamsSchema = z.object({
  refresh: z.boolean().optional(),
});
export const rolesCatalogResultSchema = z.object({
  roles: z.array(roleCatalogEntrySchema),
  fetchedAt: z.iso.datetime(),
  likes: z.record(roleSlugSchema, z.number().int().nonnegative()).optional(),
  myLikes: z
    .record(roleSlugSchema, z.number().int().min(0).max(ROLE_LIKES_MAX_PER_ROLE))
    .optional(),
  stale: z.boolean().optional(),
  error: z.string().optional(),
});
export const rolesLikeParamsSchema = z.object({
  slug: roleSlugSchema,
});
export const rolesLikeResultSchema = z.object({
  slug: roleSlugSchema,
  likes: z.number().int().nonnegative(),
  myLikes: z.number().int().min(0).max(ROLE_LIKES_MAX_PER_ROLE),
  maxLikes: z.literal(ROLE_LIKES_MAX_PER_ROLE),
  limitReached: z.boolean().optional(),
});
export const rolesAvatarParamsSchema = z.object({
  avatar: customRoleAvatarSchema,
});
export const rolesAvatarResultSchema = z.object({
  dataUrl: z.string().nullable(),
});

export type RoleSlug = z.infer<typeof roleSlugSchema>;
export type RoleAccentColor = z.infer<typeof roleAccentColorSchema>;
export type BuiltinRoleAvatar = z.infer<typeof builtinRoleAvatarSchema>;
export type CustomRoleAvatar = z.infer<typeof customRoleAvatarSchema>;
export type CatalogRoleAvatar = z.infer<typeof catalogRoleAvatarSchema>;
export type RoleAvatar = z.infer<typeof roleAvatarSchema>;
export type RoleCatalogAvatar = z.infer<typeof roleCatalogAvatarSchema>;
export type SaveRoleAvatar = z.infer<typeof saveRoleAvatarSchema>;
export type LocalizedRoleText = z.infer<typeof localizedRoleTextSchema>;
export type RoleCatalogEntry = z.infer<typeof roleCatalogEntrySchema>;
export type RoleCatalogDocument = z.infer<typeof roleCatalogDocumentSchema>;
export type AgentRole = z.infer<typeof agentRoleSchema>;
export type SaveAgentRoleInput = z.infer<typeof saveAgentRoleInputSchema>;
export type ThreadRoleSnapshot = z.infer<typeof threadRoleSnapshotSchema>;
export type RolesListParams = z.infer<typeof rolesListParamsSchema>;
export type RolesListResult = z.infer<typeof rolesListResultSchema>;
export type RolesGetParams = z.infer<typeof rolesGetParamsSchema>;
export type RolesGetResult = z.infer<typeof rolesGetResultSchema>;
export type RolesSaveParams = z.infer<typeof rolesSaveParamsSchema>;
export type RolesSaveResult = z.infer<typeof rolesSaveResultSchema>;
export type RolesDeleteParams = z.infer<typeof rolesDeleteParamsSchema>;
export type RolesDeleteResult = z.infer<typeof rolesDeleteResultSchema>;
export type RolesCatalogParams = z.infer<typeof rolesCatalogParamsSchema>;
export type RolesCatalogResult = z.infer<typeof rolesCatalogResultSchema>;
export type RolesLikeParams = z.infer<typeof rolesLikeParamsSchema>;
export type RolesLikeResult = z.infer<typeof rolesLikeResultSchema>;
export type RolesAvatarParams = z.infer<typeof rolesAvatarParamsSchema>;
export type RolesAvatarResult = z.infer<typeof rolesAvatarResultSchema>;

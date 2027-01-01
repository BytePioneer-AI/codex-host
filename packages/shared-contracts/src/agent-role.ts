import { z } from "zod";
import { harnessIdSchema, harnessThinkingOptionIdSchema, hostThreadIdSchema } from "./ids.js";
import {
  BUILTIN_ROLE_AVATAR_IDS,
  ROLE_ACCENT_COLORS,
  ROLE_AVATAR_FILENAME_PATTERN,
  ROLE_LIKES_MAX_PER_ROLE,
  ROLE_SLUG_PATTERN,
} from "./roles-pure.js";

export {
  BUILTIN_ROLE_AVATAR_IDS,
  ROLE_ACCENT_COLORS,
  ROLE_AVATAR_FILENAME_PATTERN,
  ROLE_CATALOG_ASSET_BASE_URL,
  ROLE_CATALOG_ASSET_BASE_URLS,
  ROLE_CATALOG_ASSET_MIRROR_BASE_URL,
  ROLE_CATALOG_MIRROR_URL,
  ROLE_CATALOG_MIRROR_URLS,
  ROLE_CATALOG_STATS_URL,
  ROLE_CATALOG_SUBMIT_URL,
  ROLE_CATALOG_URL,
  ROLE_CATALOG_URLS,
  ROLE_LIKES_MAX_PER_ROLE,
  ROLE_SLUG_PATTERN,
  ROLES_AVATAR_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_CHANGED_EVENT,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_SET_THREAD_METHOD,
  materializedCatalogAvatar,
  type BuiltinRoleAvatar,
  type CatalogRoleAvatar,
  type CustomRoleAvatar,
  type RoleAccentColor,
  type RoleAvatar,
  type RoleCatalogAvatar,
  type RoleSlug,
  type SaveRoleAvatar,
} from "./roles-pure.js";

export const roleSlugSchema = z.string().regex(ROLE_SLUG_PATTERN);
export const roleModelSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/\p{Cc}/u.test(value), "Role model must not contain control characters");
export const roleAccentColorSchema = z.enum(ROLE_ACCENT_COLORS);
export const builtinRoleAvatarSchema = z.templateLiteral([
  "builtin:",
  z.enum(BUILTIN_ROLE_AVATAR_IDS),
]);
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
  instructions: z.string(),
  updatedAt: z.iso.datetime(),
});
export const saveAgentRoleInputSchema = agentRoleSchema
  .omit({ updatedAt: true, avatar: true })
  .extend({ avatar: saveRoleAvatarSchema })
  .partial({ slug: true });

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
export const rolesSetThreadParamsSchema = z.object({
  threadId: hostThreadIdSchema,
  roleSlug: roleSlugSchema.nullable(),
});
export const rolesSetThreadResultSchema = z.object({
  roleSnapshot: threadRoleSnapshotSchema.nullable(),
});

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
export type RolesSetThreadParams = z.infer<typeof rolesSetThreadParamsSchema>;
export type RolesSetThreadResult = z.infer<typeof rolesSetThreadResultSchema>;

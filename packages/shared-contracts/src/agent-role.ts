import { z } from "zod";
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
] as const;
export const roleAvatarSchema = z.union([
  z.templateLiteral(["builtin:", z.enum(BUILTIN_ROLE_AVATAR_IDS)]),
  z.templateLiteral(["custom:", z.string().regex(/^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/u)]),
]);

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
  .omit({ updatedAt: true })
  .partial({ slug: true });

export const ROLES_LIST_METHOD = "codexhost/roles/list";
export const ROLES_GET_METHOD = "codexhost/roles/get";
export const ROLES_SAVE_METHOD = "codexhost/roles/save";
export const ROLES_DELETE_METHOD = "codexhost/roles/delete";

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

export type RoleSlug = z.infer<typeof roleSlugSchema>;
export type RoleAccentColor = z.infer<typeof roleAccentColorSchema>;
export type RoleAvatar = z.infer<typeof roleAvatarSchema>;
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

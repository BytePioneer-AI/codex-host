import { z } from "zod";
import { idleReleaseSettingsSchema } from "./idle-release.js";
import { harnessModelRefSchema, harnessThinkingOptionIdSchema } from "./harness-models.js";
import { harnessPermissionModeIdSchema } from "./harness-permission-modes.js";
import { harnessIdSchema } from "./ids.js";

export const HARNESS_PREFERENCES_GET_METHOD = "codexhost/harness/preferences/get";
export const HARNESS_PREFERENCES_PATCH_METHOD = "codexhost/harness/preferences/patch";
export const HARNESS_PREFERENCES_CHANGED_METHOD = "codexhost/harness/preferences/changed";
export const harnessPreferenceScopeSchema = z.string().regex(/^external$/u);
const preferenceHarnessKey = harnessIdSchema.transform((id) => String(id));
export const harnessDefaultConfigurationSchema = z
  .strictObject({
    model: harnessModelRefSchema.optional(),
    thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    permissionModeId: harnessPermissionModeIdSchema.optional(),
  })
  .refine(
    (value) => Boolean(value.model || value.thinkingOptionId || value.permissionModeId),
    "A default configuration must contain a preference",
  );
/** How a project's new conversations choose their initial Harness. */
export const projectHarnessSelectionSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("global") }),
  z.strictObject({ mode: z.literal("last") }),
  z.strictObject({ mode: z.literal("manual"), harnessId: harnessIdSchema }),
]);
export type ProjectHarnessSelection = z.input<typeof projectHarnessSelectionSchema>;

export const newThreadDefaultsSchema = z.strictObject({
  lastHarness: harnessIdSchema.optional(),
  byHarness: z.record(preferenceHarnessKey, harnessDefaultConfigurationSchema),
});
export const harnessDelegationDefaultSchema = z
  .strictObject({
    model: harnessModelRefSchema.optional(),
    thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
  })
  .refine(
    (value) => Boolean(value.model || value.thinkingOptionId),
    "A delegation default must contain a Model or Thinking option",
  );
export const delegationDefaultsSchema = z.strictObject({
  byHarness: z.record(preferenceHarnessKey, harnessDelegationDefaultSchema),
});
const modelId = z.string().min(1).max(1024);
export const harnessPreferenceValuesSchema = z.object({
  idleRelease: idleReleaseSettingsSchema.optional(),
  favorites: z.record(preferenceHarnessKey, z.array(modelId).max(2048)).default({}),
  newThread: newThreadDefaultsSchema.optional(),
  delegation: delegationDefaultsSchema.optional(),
  showGroupChatsInSidebar: z.boolean().optional(),
  muteGroupMemberNotifications: z.boolean().optional(),
  updateBackgroundStaging: z.boolean().optional(),
});
export const harnessPreferenceSnapshotSchema = z.strictObject({
  scope: harnessPreferenceScopeSchema,
  revision: z.number().int().nonnegative(),
  values: harnessPreferenceValuesSchema,
});
export const harnessPreferenceGetSchema = z.strictObject({
  scope: harnessPreferenceScopeSchema.default("external"),
});
export const harnessPreferenceOperationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("idleRelease"), value: idleReleaseSettingsSchema }),
  z.strictObject({
    kind: z.literal("favorite"),
    harnessId: harnessIdSchema,
    modelId,
    enabled: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("favorites"),
    harnessId: harnessIdSchema,
    modelIds: z.array(modelId).max(2048),
  }),
  z.strictObject({
    kind: z.literal("newThread"),
    lastHarness: harnessIdSchema.optional(),
    harnessId: harnessIdSchema.optional(),
    configuration: harnessDefaultConfigurationSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("delegation"),
    harnessId: harnessIdSchema,
    configuration: harnessDelegationDefaultSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("groupChatsSidebar"),
    visible: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("groupMemberNotifications"),
    muted: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("updateBackgroundStaging"),
    enabled: z.boolean(),
  }),
]);
export const harnessPreferencePatchSchema = z
  .strictObject({
    scope: harnessPreferenceScopeSchema.default("external"),
    operations: z.array(harnessPreferenceOperationSchema).min(1).max(256),
    initializeOnly: z.boolean().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .superRefine((input, ctx) => {
    for (const operation of input.operations) {
      if (
        operation.kind === "newThread" &&
        ((!operation.lastHarness && !operation.configuration) ||
          Boolean(operation.harnessId) !== Boolean(operation.configuration))
      )
        ctx.addIssue({
          code: "custom",
          message: "A default Harness or complete configuration is required",
        });
    }
  });
export const harnessPreferencesDocumentSchema = z.strictObject({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  scopes: z.record(harnessPreferenceScopeSchema, harnessPreferenceValuesSchema),
});
export type HarnessDelegationDefault = z.infer<typeof harnessDelegationDefaultSchema>;
export type HarnessPreferenceScope = z.infer<typeof harnessPreferenceScopeSchema>;
export type HarnessPreferenceSnapshot = z.infer<typeof harnessPreferenceSnapshotSchema>;
export type HarnessPreferencePatch = z.infer<typeof harnessPreferencePatchSchema>;
export type HarnessPreferenceOperation = z.infer<typeof harnessPreferenceOperationSchema>;
export type HarnessPreferenceValues = z.infer<typeof harnessPreferenceValuesSchema>;

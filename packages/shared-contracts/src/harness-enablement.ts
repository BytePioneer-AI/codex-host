import { z } from "zod";
import { harnessPluginDescriptorSchema, harnessPluginIdSchema } from "./harness-plugins.js";

export const HARNESS_ENABLEMENT_GET_METHOD = "codexhost/harness/enablement/get";
export const HARNESS_ENABLEMENT_SET_METHOD = "codexhost/harness/enablement/set";

export const harnessEnablementGetParamsSchema = z.object({});
export const harnessEnablementEntrySchema = z.object({
  plugin: harnessPluginDescriptorSchema,
  enabled: z.boolean(),
  restartToRelease: z.literal(true).optional(),
  error: z.string().optional(),
});
export const harnessEnablementGetResultSchema = z.object({
  writable: z.boolean(),
  harnesses: z.array(harnessEnablementEntrySchema),
});
export const harnessEnablementSetParamsSchema = z.object({
  harnessId: harnessPluginIdSchema,
  enabled: z.boolean(),
});
export const harnessEnablementSetResultSchema = z.object({
  enabled: z.boolean(),
});

export type HarnessEnablementGetResult = z.infer<typeof harnessEnablementGetResultSchema>;
export type HarnessEnablementSetResult = z.infer<typeof harnessEnablementSetResultSchema>;

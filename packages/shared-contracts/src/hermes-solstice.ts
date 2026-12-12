import { z } from "zod";

export const HERMES_SOLSTICE_METHOD = "codexhost/harness/hermes/solstice";
/** Plugin install may take up to 3 minutes. */
export const HERMES_SOLSTICE_MUTATION_TIMEOUT_MS = 180_000;

export const hermesSolsticePhaseSchema = z.enum([
  "hermes-not-installed",
  "hermes-upgrade-required",
  "plugin-not-installed",
  "login-required",
  "ready",
  "unavailable",
]);
export type HermesSolsticePhase = z.infer<typeof hermesSolsticePhaseSchema>;

export const hermesSolsticeModelSchema = z.object({
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
});
export type HermesSolsticeModel = z.infer<typeof hermesSolsticeModelSchema>;

export const hermesSolsticeActiveLoginSchema = z.object({
  state: z.enum(["starting", "waiting", "succeeded", "failed"]),
  authUrl: z.string().url().max(2048).optional(),
  canSubmitCallback: z.boolean().optional(),
  error: z.string().min(1).max(1024).optional(),
});
export type HermesSolsticeActiveLogin = z.infer<typeof hermesSolsticeActiveLoginSchema>;

export const hermesSolsticeInstallProgressSchema = z.object({
  action: z.enum(["install", "update"]),
  stage: z.enum(["checking", "cloning", "installing", "finalizing"]).optional(),
});
export type HermesSolsticeInstallProgress = z.infer<typeof hermesSolsticeInstallProgressSchema>;

/** Read-only status and setup progress for Hermes's official Google AI Ultra Gemini quota plugin. */
export const hermesSolsticeStatusSchema = z.object({
  phase: hermesSolsticePhaseSchema,
  hermesVersion: z.string().min(1).max(128).optional(),
  pluginInstalled: z.boolean(),
  pluginVersion: z.string().min(1).max(64).optional(),
  authenticated: z.boolean(),
  accountLabel: z.string().min(1).max(320).optional(),
  models: z.array(hermesSolsticeModelSchema).max(32),
  activeInstallation: z.enum(["install", "update"]).optional(),
  installProgress: hermesSolsticeInstallProgressSchema.optional(),
  activeLogin: hermesSolsticeActiveLoginSchema.optional(),
  authUrl: z.string().url().max(2048).optional(),
  error: z.string().min(1).max(1024).optional(),
});
export type HermesSolsticeStatus = z.infer<typeof hermesSolsticeStatusSchema>;

export const hermesSolsticeParamsSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), refresh: z.boolean().optional() }),
  z.object({ action: z.literal("installPlugin") }),
  z.object({ action: z.literal("login") }),
  z.object({ action: z.literal("loginSubmit"), callbackUrl: z.string().trim().min(1).max(4096) }),
  z.object({ action: z.literal("loginCancel") }),
  z.object({ action: z.literal("logout") }),
]);
export type HermesSolsticeParams = z.infer<typeof hermesSolsticeParamsSchema>;

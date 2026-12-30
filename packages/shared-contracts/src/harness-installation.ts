import { z } from "zod";
import { CODEX_INSTALLATION_METHOD, codexInstallationParamsSchema } from "./codex-engine.js";
import {
  HARNESS_AUTH_METHOD,
  HARNESS_AUTH_MUTATION_TIMEOUT_MS,
  harnessAuthParamsSchema,
} from "./harness-auth.js";
import { harnessLocalizedTextSchema } from "./harness-presentation.js";
import { harnessIdSchema } from "./ids.js";

export const HARNESS_INSTALLATION_METHOD = "codexhost/harness/installation";
/** CLI installers/updaters allow 30 minutes; this bound covers that plus cleanup and version readback. */
export const HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS = 1_860_000;
export const HARNESS_INSTALLATION_START_METHOD = "codexhost/harness/installation/start";
export const HARNESS_INSTALLATION_STATUS_METHOD = "codexhost/harness/installation/status";

export const harnessInstallationErrorKindSchema = z.enum([
  "timeout",
  "command_failed",
  "not_installed",
  "version_unconfirmed",
]);
export type HarnessInstallationErrorKind = z.infer<typeof harnessInstallationErrorKindSchema>;

export const harnessInstallationErrorDetailsSchema = z.object({
  reason: harnessInstallationErrorKindSchema.optional(),
  detail: z.string().min(1).max(1024).optional(),
  manualUpdateCommand: z.string().min(1).max(512).optional(),
});
export type HarnessInstallationErrorDetails = z.infer<typeof harnessInstallationErrorDetailsSchema>;
export const harnessInstallationParamsSchema = z
  .object({
    harnessId: harnessIdSchema,
    action: z.enum(["check", "update", "install"]),
    confirmedVersion: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine(({ action, confirmedVersion }) => action === "update" || confirmedVersion === undefined);

export function harnessInstallationRequestTimeoutMs(
  method: string,
  params: unknown,
): number | undefined {
  if (method === CODEX_INSTALLATION_METHOD) {
    const parsed = codexInstallationParamsSchema.safeParse(params);
    if (!parsed.success || parsed.data.action === "check") return;
    return HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS;
  }
  if (method === HARNESS_AUTH_METHOD) {
    const parsed = harnessAuthParamsSchema.safeParse(params);
    if (
      !parsed.success ||
      parsed.data.action === "status" ||
      parsed.data.action === "loginStatus" ||
      parsed.data.action === "loginCancel"
    ) {
      return;
    }
    return HARNESS_AUTH_MUTATION_TIMEOUT_MS;
  }
  if (method !== HARNESS_INSTALLATION_METHOD) return;
  const parsed = harnessInstallationParamsSchema.safeParse(params);
  if (!parsed.success || parsed.data.action === "check") return;
  return HARNESS_INSTALLATION_MUTATION_TIMEOUT_MS;
}
export const harnessInstallationStateSchema = z
  .object({
    currentVersion: z.string().min(1).max(128),
    latestVersion: z.string().min(1).max(128),
    updateAvailable: z.boolean(),
    canUpdate: z.boolean(),
    /** Present when the Adapter has a verified list and the available target is outside it. */
    latestVerifiedVersion: z.string().min(1).max(128).optional(),
    /** Update preflight stopped before running the installer; latestVersion needs confirmation. */
    confirmationRequired: z.literal(true).optional(),
    /** Defaults to CLI; some Harnesses ship only inside a desktop application. */
    versionKind: z.enum(["cli", "application"]).optional(),
    /** Official download opened by the user; does not imply an automatic installation. */
    manualUpdateUrl: z
      .url()
      .max(2048)
      .refine(
        (value) => /^https:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(value),
        "Manual updates require a credential-free HTTPS URL",
      )
      .optional(),
    // Adapter-owned diagnostic text; UI uses messageCode rather than displaying it verbatim.
    message: z.string().max(2048).optional(),
    messageCode: z.string().min(1).max(128).optional(),
    /** Safe plugin-owned explanation, distinct from raw diagnostic message. */
    notice: harnessLocalizedTextSchema.optional(),
    latestVersionKind: z.enum(["unknown", "tracking-branch"]).optional(),
  })
  .strict();
export type HarnessInstallationParams = z.infer<typeof harnessInstallationParamsSchema>;
export type HarnessInstallationState = z.infer<typeof harnessInstallationStateSchema>;

export const harnessInstallationTaskParamsSchema = z.object({ taskId: z.string().uuid() }).strict();
export const harnessInstallationTaskSchema = z.discriminatedUnion("status", [
  z.object({ taskId: z.string().uuid(), status: z.literal("running") }).strict(),
  z
    .object({
      taskId: z.string().uuid(),
      status: z.literal("succeeded"),
      result: harnessInstallationStateSchema,
    })
    .strict(),
  z
    .object({
      taskId: z.string().uuid(),
      status: z.literal("failed"),
      error: z.object({
        code: z.number().int(),
        message: z.string().min(1).max(2048),
        reason: harnessInstallationErrorKindSchema.optional(),
        detail: z.string().min(1).max(1024).optional(),
        manualUpdateCommand: z.string().min(1).max(512).optional(),
      }),
    })
    .strict(),
]);
export type HarnessInstallationTask = z.infer<typeof harnessInstallationTaskSchema>;

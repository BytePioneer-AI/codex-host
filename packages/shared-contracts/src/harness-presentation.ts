import { z } from "zod";

const localeSchema = z
  .string()
  .max(64)
  .regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u);
const displayText = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((text) => text.trim().length > 0);

/** Display-only plugin data. Never carries commands, IDs, risk flags or HTML. */
export const harnessLocalizationsSchema = z
  .record(
    localeSchema,
    z
      .object({
        label: displayText(256).optional(),
        description: displayText(1_024).optional(),
      })
      .strict(),
  )
  .refine((entries) => Object.keys(entries).length <= 16, "Too many locales");

export const harnessLocalizedTextSchema = z
  .record(localeSchema, displayText(4_096))
  .refine((entries) => typeof entries.en === "string", "English fallback is required")
  .refine((entries) => Object.keys(entries).length <= 16, "Too many locales");

export {
  localizeHarnessPresentation,
  localizeHarnessText,
  type HarnessLocalizationEntry,
  type HarnessLocalizations,
  type HarnessLocalizedText,
} from "./harness-presentation-pure.js";

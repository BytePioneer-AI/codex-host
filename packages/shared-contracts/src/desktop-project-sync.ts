import { z } from "zod";

/** Web can only request presentation of an existing, Host-verified native ID. */
export const PRESENT_PROJECT_METHOD = "codexhost/workspace/present";
export const presentProjectSchema = z.strictObject({
  projectId: z.string().min(1),
  pinned: z.boolean(),
  register: z.literal(true).optional(),
  pinToken: z.uuid().optional(),
});

/** Local Desktop transport only. Never expose the private delivery channel to Web. */
export const DESKTOP_PROJECT_SYNC_METHOD = "codexhost/desktop/projectSync";
export const desktopProjectReceiptSchema = z.strictObject({
  token: z.string().uuid(),
  outcome: z.enum(["applied", "declined", "stale", "deferred"]),
});
export type DesktopProjectReceipt = z.infer<typeof desktopProjectReceiptSchema>;
export const desktopProjectValidationSchema = z.strictObject({ validate: z.uuid() });
export const desktopProjectChangeSchema = z.strictObject({
  token: z.string().uuid(),
  home: z.string().min(1),
  owner: z.string().min(1),
  nativeId: z.string().min(1),
  localId: z.string().min(1),
  roots: z.array(z.string().min(1)).min(1),
  register: z.literal(true).optional(),
  remove: z.literal(true).optional(),
  name: z.string().min(1).optional(),
  previousName: z.string().optional(),
  pinned: z.boolean().optional(),
  pinToken: z.uuid().optional(),
  before: z.string().nullable().optional(),
});
export type DesktopProjectChange = z.infer<typeof desktopProjectChangeSchema>;

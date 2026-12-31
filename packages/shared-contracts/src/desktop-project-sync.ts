import { z } from "zod";

/** Local Desktop transport only. Never add to CLIENT_CHANNEL_METHODS. */
export const DESKTOP_PROJECT_SYNC_METHOD = "codexhost/desktop/projectSync";
export const DESKTOP_PROJECT_SYNC_CHANGED_METHOD = "codexhost/desktop/projectSync/changed";

export const desktopProjectSyncEntrySchema = z.strictObject({
  nativeId: z.string().min(1),
  localId: z.uuid({ version: "v4" }),
  name: z.string().min(1),
  rootPath: z.string().min(1),
});
export type DesktopProjectSyncEntry = z.infer<typeof desktopProjectSyncEntrySchema>;

export const desktopProjectRenameIntentSchema = z.strictObject({
  nativeId: z.string().min(1),
  name: z.string().min(1),
});
export type DesktopProjectRenameIntent = z.infer<typeof desktopProjectRenameIntentSchema>;

export const desktopProjectRemoveIntentSchema = z.strictObject({
  nativeId: z.string().min(1),
});
export type DesktopProjectRemoveIntent = z.infer<typeof desktopProjectRemoveIntentSchema>;

export const desktopProjectSyncAckSchema = z.strictObject({
  renames: z.array(desktopProjectRenameIntentSchema).max(512).optional(),
  removals: z.array(desktopProjectRemoveIntentSchema).max(512).optional(),
  declinedNativeIds: z.array(z.string().min(1)).max(512).optional(),
});
export type DesktopProjectSyncAck = z.infer<typeof desktopProjectSyncAckSchema>;

export const desktopProjectSyncParamsSchema = z.strictObject({
  ack: desktopProjectSyncAckSchema.optional(),
});
export type DesktopProjectSyncParams = z.infer<typeof desktopProjectSyncParamsSchema>;

export const desktopProjectSyncSnapshotSchema = z.strictObject({
  codexHome: z.string().min(1),
  projects: z.array(desktopProjectSyncEntrySchema),
  renames: z.array(desktopProjectRenameIntentSchema),
  removals: z.array(desktopProjectRemoveIntentSchema),
});
export type DesktopProjectSyncSnapshot = z.infer<typeof desktopProjectSyncSnapshotSchema>;

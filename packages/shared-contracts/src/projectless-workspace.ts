import { z } from "zod";

export {
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
} from "./web-constants.js";

const projectlessWorkspaceRootSchema = z.string().trim().min(1).max(32_768);

/** `root: null` keeps the Host's platform default; it never points at an existing session. */
export const projectlessWorkspacePreferenceSchema = z.object({
  root: projectlessWorkspaceRootSchema.nullable(),
});

export const projectlessWorkspaceSettingsSchema = z.object({
  root: projectlessWorkspaceRootSchema.nullable(),
  defaultRoot: projectlessWorkspaceRootSchema,
});

export const projectlessWorkspaceGetSchema = z.strictObject({});
export const projectlessWorkspaceSetSchema = z.strictObject({
  root: projectlessWorkspaceRootSchema.nullable(),
});

export type ProjectlessWorkspacePreference = z.infer<typeof projectlessWorkspacePreferenceSchema>;
export type ProjectlessWorkspaceSettings = z.infer<typeof projectlessWorkspaceSettingsSchema>;

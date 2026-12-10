import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  harnessPermissionModeIdSchema,
  roleSlugSchema,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";

/**
 * Local Role Permission Modes. They live in one file next to the `roles/` directory, never in
 * the Role Markdown, so a shared Role file or a catalog entry cannot bring one in. Each entry
 * holds the SHA-256 of the Role file that codexhost saved with it. When the file changes outside
 * codexhost, the digest no longer matches and the Role falls back to the Harness default.
 */
export const ROLE_PERMISSION_MODES_FILE = "role-permission-modes.json";

const entrySchema = z.object({
  permissionModeId: harnessPermissionModeIdSchema,
  fileSha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
const documentSchema = z.object({
  formatVersion: z.literal(1),
  roles: z.record(roleSlugSchema, entrySchema),
});

export type RolePermissionModes = Readonly<Record<string, z.infer<typeof entrySchema>>>;

export function roleFileDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function readRolePermissionModes(
  file: string,
  diagnose?: (message: string) => void,
): Promise<RolePermissionModes> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") diagnose?.(`${file}: ${String(error)}`);
    return {};
  }
  try {
    return documentSchema.parse(JSON.parse(text)).roles;
  } catch (error) {
    // An unreadable file grants nothing: every Role uses its Harness default.
    diagnose?.(`${file}: ${String(error)}`);
    return {};
  }
}

export function rolePermissionModeFor(
  modes: RolePermissionModes,
  slug: string,
  roleFileText: string,
): HarnessPermissionModeId | undefined {
  const entry = Object.hasOwn(modes, slug) ? modes[slug] : undefined;
  return entry?.fileSha256 === roleFileDigest(roleFileText) ? entry.permissionModeId : undefined;
}

/** Return the next document text, or undefined when nothing changes. */
export function updateRolePermissionModes(
  modes: RolePermissionModes,
  slug: string,
  next: { permissionModeId: HarnessPermissionModeId; roleFileText: string } | undefined,
): string | undefined {
  const roles: Record<string, z.infer<typeof entrySchema>> = { ...modes };
  if (next) {
    roles[slug] = {
      permissionModeId: next.permissionModeId,
      fileSha256: roleFileDigest(next.roleFileText),
    };
  } else {
    if (!Object.hasOwn(roles, slug)) return undefined;
    delete roles[slug];
  }
  return `${JSON.stringify({ formatVersion: 1, roles }, null, 2)}\n`;
}

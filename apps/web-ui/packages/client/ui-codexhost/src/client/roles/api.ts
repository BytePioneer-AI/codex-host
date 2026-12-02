/** Browser helpers for Custom Agent Role avatar uploads and slug previews. */
import { roleSlugSchema, type RoleAvatar } from "@codexhost/shared-contracts";

export const ROLE_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const ROLE_AVATAR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export type RoleAvatarUploadErrorCode = "too-large" | "invalid-type" | "upload";

export class RoleAvatarUploadError extends Error {
  constructor(
    message: string,
    readonly code: RoleAvatarUploadErrorCode,
  ) {
    super(message);
  }
}

export interface RoleAvatarUploadResult {
  readonly avatar: RoleAvatar;
  readonly url: string;
}

/**
 * Validate and upload a custom Role portrait via raw binary POST.
 * @param file - User-selected image file (PNG, JPEG, or WebP, max 2 MiB).
 * @returns The stored `custom:<filename>` reference and URL.
 */
export async function uploadRoleAvatar(file: File): Promise<RoleAvatarUploadResult> {
  const mime = file.type.trim().toLowerCase();
  if (!ROLE_AVATAR_MIME_TYPES.has(mime)) {
    throw new RoleAvatarUploadError("Use a PNG, JPEG, or WebP image.", "invalid-type");
  }
  if (file.size > ROLE_AVATAR_MAX_BYTES) {
    throw new RoleAvatarUploadError("Images must be 2 MB or smaller.", "too-large");
  }
  const response = await fetch("api/codexhost/roles/avatar", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": mime },
    body: file,
  });
  const body = (await response.json().catch(() => ({}))) as {
    avatar?: string;
    url?: string;
    error?: string;
  };
  if (!response.ok || typeof body.avatar !== "string") {
    throw new RoleAvatarUploadError(
      body.error ?? `HTTP ${String(response.status)}`,
      response.status === 413 ? "too-large" : response.status === 415 ? "invalid-type" : "upload",
    );
  }
  return {
    avatar: body.avatar as RoleAvatar,
    url:
      typeof body.url === "string"
        ? body.url
        : `/role-avatars/custom/${encodeURIComponent(body.avatar.slice("custom:".length))}`,
  };
}

/**
 * Derive a valid lowercase Role slug preview from any display name, falling back cleanly
 * for non-ASCII names (e.g. Chinese-only names) so `roleSlugSchema` always validates.
 * @param name - Role display name.
 * @param fallbackSuffix - Stable random suffix used when the name has no ASCII alphanumerics.
 * @returns A schema-valid lowercase slug.
 */
export function deriveRoleSlugPreview(name: string, fallbackSuffix: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 64);
  if (base.length > 0 && roleSlugSchema.safeParse(base).success) return base;
  const suffix = fallbackSuffix
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "")
    .slice(0, 8);
  return `role-${suffix || "custom"}`;
}

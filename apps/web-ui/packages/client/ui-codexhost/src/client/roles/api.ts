/** Browser helpers for Custom Agent Role avatar uploads. */
import type { RoleAvatar } from "@codexhost/shared-contracts";

export const ROLE_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const ROLE_AVATAR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

let avatarUploadEnabled = true;

/** Toggle HTTP avatar uploads (disabled when mounted inside Codex Desktop without a Web HTTP server). */
export function setRoleAvatarUploadEnabled(enabled: boolean): void {
  avatarUploadEnabled = enabled;
}

export function isRoleAvatarUploadEnabled(): boolean {
  return avatarUploadEnabled;
}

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

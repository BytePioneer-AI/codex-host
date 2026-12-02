/** Typed browser helpers for Custom Agent Role RPCs, change events, and avatar uploads. */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  roleSlugSchema,
  type AgentRole,
  type RoleAvatar,
  type SaveAgentRoleInput,
} from "@codexhost/shared-contracts";

export const ROLES_CHANGED_EVENT = "codexhost/roles/changed";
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

export interface RoleRemoteChannel {
  request?: (method: string, args?: Record<string, unknown>) => Promise<unknown>;
  $on?: (event: string, listener: (...args: unknown[]) => void) => () => void;
}

async function roleRpcCall<T>(method: string, args: Record<string, unknown>): Promise<T> {
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method,
      payload: { args },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result: { ok: true; value: T } | { ok: false; error: { message: string; code: string } };
  };
  if (!envelope.result.ok) throw new Error(envelope.result.error.message);
  return envelope.result.value;
}

export const rolesApi = {
  list: async (): Promise<readonly AgentRole[]> => {
    const { roles } = await roleRpcCall<{ roles: AgentRole[] }>(ROLES_LIST_METHOD, {});
    return roles;
  },
  get: async (slug: string): Promise<AgentRole | null> => {
    const { role } = await roleRpcCall<{ role: AgentRole | null }>(ROLES_GET_METHOD, { slug });
    return role;
  },
  save: async (input: SaveAgentRoleInput): Promise<AgentRole> => {
    const { role } = await roleRpcCall<{ role: AgentRole }>(ROLES_SAVE_METHOD, { ...input });
    return role;
  },
  delete: async (slug: string): Promise<boolean> => {
    const { deleted } = await roleRpcCall<{ deleted: boolean }>(ROLES_DELETE_METHOD, { slug });
    return deleted;
  },
  subscribeChanged: (remote: RoleRemoteChannel, listener: () => void): (() => void) => {
    if (typeof remote.$on !== "function") return () => {};
    return remote.$on(ROLES_CHANGED_EVENT, () => listener());
  },
};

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

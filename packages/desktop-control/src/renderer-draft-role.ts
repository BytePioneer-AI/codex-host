export interface RendererDraftRole {
  readonly slug: string;
}

/** Native creation forwards config to thread/start. */
export function applyRendererDraftRole(
  input: Record<string, unknown>,
  role: RendererDraftRole,
): Record<string, unknown> {
  return {
    ...input,
    config: { ...(input.config as Record<string, unknown> | null), codexhostRoleSlug: role.slug },
  };
}

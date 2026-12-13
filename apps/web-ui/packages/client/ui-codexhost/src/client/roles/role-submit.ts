/** Pure GitHub Issue Form URL & Markdown builders for curated Role submissions. */
import { ROLE_CATALOG_SUBMIT_URL, type RoleAccentColor } from "@codexhost/shared-contracts/roles";
import type { AgentRole } from "@codexhost/shared-contracts";

/** Must match the first dropdown option in `submit-role.yml` verbatim. */
export const CUSTOM_AVATAR_FORM_OPTION =
  "custom (paste or attach image below / 在下方粘贴或上传头像图片)";

/** Stay safely under browser & GitHub URL query length limits (~8 KB). */
const MAX_PREFILL_URL_LENGTH = 7_500;

export interface RoleSubmitDraft {
  readonly role: AgentRole | null;
  readonly includeRecommendedHarness: boolean;
  readonly realWorldUsage: string;
  readonly author: string;
}

export interface BuiltRoleSubmitUrl {
  readonly url: string;
  readonly instructionsOmitted: boolean;
}

function accentFor(role: AgentRole | null): RoleAccentColor | undefined {
  return role?.accentColor;
}

export function buildRoleSubmitUrl(draft: RoleSubmitDraft): BuiltRoleSubmitUrl {
  const url = new URL(ROLE_CATALOG_SUBMIT_URL);
  const { role } = draft;

  if (role !== null) {
    const trimmedName = role.name.trim();
    if (trimmedName.length > 0) {
      url.searchParams.set("title", `[Role] ${trimmedName}`);
      url.searchParams.set("name", trimmedName);
    }
    url.searchParams.set("slug", role.slug);
    const trimmedDesc = role.description.trim();
    if (trimmedDesc.length > 0) {
      url.searchParams.set("description", trimmedDesc);
    }
    const avatarOption = role.avatar.startsWith("builtin:")
      ? role.avatar
      : CUSTOM_AVATAR_FORM_OPTION;
    url.searchParams.set("avatar", avatarOption);
    const accent = accentFor(role);
    if (accent !== undefined) {
      url.searchParams.set("accent_color", accent);
    }
    if (draft.includeRecommendedHarness && role.harnessId.trim().length > 0) {
      url.searchParams.set("recommended_harness_id", role.harnessId.trim());
    }
  }

  const trimmedUsage = draft.realWorldUsage.trim();
  if (trimmedUsage.length > 0) {
    url.searchParams.set("real_world_usage", trimmedUsage);
  }
  const trimmedAuthor = draft.author.trim();
  if (trimmedAuthor.length > 0) {
    url.searchParams.set("author", trimmedAuthor);
  }

  const instructions = role?.instructions.trim() ?? "";
  if (instructions.length === 0) {
    return { url: url.toString(), instructionsOmitted: false };
  }

  url.searchParams.set("instructions", instructions);
  const full = url.toString();
  if (full.length <= MAX_PREFILL_URL_LENGTH) {
    return { url: full, instructionsOmitted: false };
  }

  url.searchParams.delete("instructions");
  return { url: url.toString(), instructionsOmitted: true };
}

export function buildRoleSubmissionMarkdown(draft: RoleSubmitDraft): string {
  const { role } = draft;
  if (role === null) return "";
  const lines: string[] = [
    "---",
    `slug: ${role.slug}`,
    `name: ${JSON.stringify(role.name.trim())}`,
    `description: ${JSON.stringify(role.description.trim())}`,
    `avatar: ${role.avatar.startsWith("builtin:") ? role.avatar : `catalog:${role.slug}.${role.avatar.split(".").pop() ?? "png"}`}`,
    `accentColor: ${role.accentColor}`,
  ];
  if (draft.includeRecommendedHarness && role.harnessId.trim().length > 0) {
    lines.push(`recommendedHarnessId: ${role.harnessId.trim()}`);
  }
  if (draft.author.trim().length > 0) {
    lines.push(`author: ${JSON.stringify(draft.author.trim())}`);
  }
  lines.push("---", "");
  if (draft.realWorldUsage.trim().length > 0) {
    lines.push(`<!-- Real-world usage: ${draft.realWorldUsage.trim()} -->`, "");
  }
  lines.push(role.instructions.trim(), "");
  return lines.join("\n");
}

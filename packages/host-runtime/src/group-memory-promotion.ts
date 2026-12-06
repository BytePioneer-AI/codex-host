import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type {
  AgentRole,
  GroupMemoryItem,
  GroupMemoryPromotionTarget,
  GroupRoom,
  GroupsMemoryPromotePlanParams,
  SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

const DEFAULT_PROJECT_DOC = "LESSONS.md";
const DEFAULT_DOC_SECTION = "## Group Learnings";
const DEFAULT_ROLE_SECTION = "## Learned Guidelines";
const DIFF_CONTEXT_LINES = 3;

export interface GroupMemoryPromotionDeps {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly getRole?: ((slug: string) => Promise<AgentRole | null>) | undefined;
  readonly saveRole?: ((input: SaveAgentRoleInput) => Promise<AgentRole>) | undefined;
}

export interface ComputedPromotionPlan {
  readonly target: GroupMemoryPromotionTarget;
  readonly targetRef: string;
  readonly targetPath: string;
  readonly exists: boolean;
  readonly alreadyPromoted: boolean;
  readonly planHash: string;
  readonly diff: string;
  readonly appendedBlock: string;
  readonly nextContent: string;
  readonly existingRole?: AgentRole | undefined;
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function invalid(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

function isInsideDirectory(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

async function resolveSafePathWithin(baseDirectory: string, relativeFile: string): Promise<string> {
  if (!baseDirectory || baseDirectory === "projectless") {
    throw invalid("Promotion requires a room with a real filesystem workspace directory");
  }
  const normalizedRel = relativeFile.trim().replaceAll("\\", "/");
  if (
    !normalizedRel ||
    path.isAbsolute(normalizedRel) ||
    normalizedRel.startsWith("/") ||
    normalizedRel.split("/").some((segment) => segment === ".." || segment === ".git")
  ) {
    throw invalid(`Invalid promotion target path: ${relativeFile}`);
  }
  const baseReal = await realpath(baseDirectory).catch(() => path.resolve(baseDirectory));
  const resolved = path.resolve(baseReal, normalizedRel);
  if (!isInsideDirectory(resolved, baseReal)) {
    throw invalid(`Promotion target escapes workspace directory: ${relativeFile}`);
  }
  // Verify the deepest existing ancestor does not symlink outside the workspace.
  let probe = resolved;
  while (probe !== baseReal && probe !== path.dirname(probe)) {
    try {
      const realProbe = await realpath(probe);
      if (!isInsideDirectory(realProbe, baseReal)) {
        throw invalid(`Promotion target resolves outside workspace directory: ${relativeFile}`);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      probe = path.dirname(probe);
    }
  }
  return resolved;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Deterministic unified diff based on shared prefix/suffix matching (zero external deps). */
export function buildUnifiedDiff(
  label: string,
  beforeText: string,
  afterText: string,
  exists: boolean,
): string {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix] === after[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  const beforeChangedEnd = before.length - suffix;
  const afterChangedEnd = after.length - suffix;
  if (prefix === beforeChangedEnd && prefix === afterChangedEnd) {
    return "";
  }

  const hunkStart = Math.max(0, prefix - DIFF_CONTEXT_LINES);
  const beforeHunkEnd = Math.min(before.length, beforeChangedEnd + DIFF_CONTEXT_LINES);
  const afterHunkEnd = Math.min(after.length, afterChangedEnd + DIFF_CONTEXT_LINES);
  const beforeCount = beforeHunkEnd - hunkStart;
  const afterCount = afterHunkEnd - hunkStart;
  const beforeStartNum = beforeCount === 0 ? 0 : hunkStart + 1;
  const afterStartNum = afterCount === 0 ? 0 : hunkStart + 1;

  const lines: string[] = [
    `--- ${exists ? `a/${label}` : "/dev/null"}`,
    `+++ b/${label}`,
    `@@ -${beforeStartNum},${beforeCount} +${afterStartNum},${afterCount} @@`,
  ];
  for (let i = hunkStart; i < prefix; i++) lines.push(` ${before[i]}`);
  for (let i = prefix; i < beforeChangedEnd; i++) lines.push(`-${before[i]}`);
  for (let i = prefix; i < afterChangedEnd; i++) lines.push(`+${after[i]}`);
  for (let i = beforeChangedEnd; i < beforeHunkEnd; i++) lines.push(` ${before[i]}`);
  return `${lines.join("\n")}\n`;
}

function normalizeSectionHeading(section: string | undefined, fallback: string): string {
  const raw = section?.trim();
  if (!raw) return fallback;
  return raw.startsWith("#") ? raw : `## ${raw}`;
}

function formatItemBulletBlock(room: GroupRoom, item: GroupMemoryItem): string {
  const meta: string[] = [item.id, item.kind];
  if (item.sourceSeqs && item.sourceSeqs.length > 0) {
    meta.push(`seq ${item.sourceSeqs.join(",")}`);
  }
  const lines = [`- **[${meta.join(" · ")}]** ${item.summary.trim()}`];
  const detail = item.detail?.trim();
  if (detail) {
    for (const detailLine of detail.replace(/\r\n?/gu, "\n").split("\n")) {
      lines.push(`  ${detailLine}`);
    }
  }
  lines.push(`  _Source: Group "${room.title}" (${room.roomId})_`);
  return lines.join("\n");
}

function insertBlockUnderSection(
  existing: string,
  heading: string,
  block: string,
  newFileTitle?: string,
): string {
  const trimmed = existing.trimEnd();
  if (!trimmed) {
    const titlePrefix = newFileTitle ? `${newFileTitle}\n\n` : "";
    return `${titlePrefix}${heading}\n\n${block}\n`;
  }
  const lines = existing.replace(/\r\n?/gu, "\n").split("\n");
  const normalizedHeading = heading.trim().toLowerCase();
  const headingLevel = /^(#+)/u.exec(heading.trim())?.[1]?.length ?? 2;
  const headingIndex = lines.findIndex((line) => line.trim().toLowerCase() === normalizedHeading);
  if (headingIndex === -1) {
    return `${trimmed}\n\n${heading}\n\n${block}\n`;
  }
  // Find the end of this section (next heading of same or higher level).
  let insertAt = lines.length;
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const match = /^(#+)\s+/u.exec(lines[i]!.trim());
    if (match && match[1]!.length <= headingLevel) {
      insertAt = i;
      break;
    }
  }
  while (insertAt > headingIndex + 1 && lines[insertAt - 1]?.trim() === "") {
    insertAt--;
  }
  const before = lines.slice(0, insertAt);
  const after = lines.slice(insertAt);
  const needsLeadingBlank = before.length > 0 && before.at(-1)?.trim() !== "";
  const needsTrailingBlank = after.length > 0 && after[0]?.trim() !== "";
  const combined = [
    ...before,
    ...(needsLeadingBlank ? [""] : []),
    ...block.split("\n"),
    ...(needsTrailingBlank ? [""] : []),
    ...after,
  ]
    .join("\n")
    .trimEnd();
  return `${combined}\n`;
}

function formatNewSkillContent(
  slug: string,
  room: GroupRoom,
  item: GroupMemoryItem,
): { readonly fullContent: string; readonly appendedBlock: string } {
  const frontmatter = stringifyYaml({
    name: slug,
    description: item.summary.trim(),
  }).trimEnd();
  const bodyLines = [
    `# ${slug}`,
    "",
    "## Summary",
    "",
    item.summary.trim(),
    ...(item.detail?.trim() ? ["", "## Details & Guidance", "", item.detail.trim()] : []),
    ...(item.tags.length > 0
      ? ["", `Tags: ${item.tags.map((tag) => `\`${tag}\``).join(", ")}`]
      : []),
    "",
    "## Provenance",
    "",
    `- Promoted from Group Chat "${room.title}" (\`${room.roomId}\`), item \`${item.id}\` (${item.kind})`,
    ...(item.sourceSeqs && item.sourceSeqs.length > 0
      ? [`- Source message sequence(s): ${item.sourceSeqs.join(", ")}`]
      : []),
  ];
  const fullContent = `---\n${frontmatter}\n---\n\n${bodyLines.join("\n")}\n`;
  return { fullContent, appendedBlock: fullContent };
}

async function readOptionalUtf8(filePath: string): Promise<{ exists: boolean; content: string }> {
  try {
    const content = await readFile(filePath, "utf8");
    return { exists: true, content };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, content: "" };
    }
    throw error;
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", 0o644);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function computeGroupMemoryPromotionPlan(
  room: GroupRoom,
  item: GroupMemoryItem,
  params: GroupsMemoryPromotePlanParams,
  deps: GroupMemoryPromotionDeps,
): Promise<ComputedPromotionPlan> {
  if (params.target === "project_doc") {
    const relDoc = params.doc?.trim() || DEFAULT_PROJECT_DOC;
    if (!relDoc.toLowerCase().endsWith(".md")) {
      throw invalid("Project documentation target must be a Markdown (.md) file");
    }
    const targetPath = await resolveSafePathWithin(room.defaultCwd, relDoc);
    const { exists, content: before } = await readOptionalUtf8(targetPath);
    const heading = normalizeSectionHeading(params.section, DEFAULT_DOC_SECTION);
    const appendedBlock = formatItemBulletBlock(room, item);
    const baseName = path.basename(relDoc, path.extname(relDoc));
    const nextContent = insertBlockUnderSection(
      before,
      heading,
      appendedBlock,
      exists ? undefined : `# ${baseName}`,
    );
    const targetRef = relDoc.replaceAll("\\", "/");
    const planHash = sha256Hex(
      JSON.stringify({
        roomId: room.roomId,
        itemId: item.id,
        target: params.target,
        targetPath,
        baseSha256: sha256Hex(before),
        nextSha256: sha256Hex(nextContent),
      }),
    );
    const alreadyPromoted = Boolean(
      item.promotedTo?.some(
        (record) => record.target === "project_doc" && record.ref === targetRef,
      ),
    );
    return {
      target: params.target,
      targetRef,
      targetPath,
      exists,
      alreadyPromoted,
      planHash,
      diff: buildUnifiedDiff(targetRef, before, nextContent, exists),
      appendedBlock,
      nextContent,
    };
  }

  if (params.target === "skill") {
    const slug = params.skillSlug;
    if (!slug) throw invalid("skillSlug is required when promoting to a skill");
    const scope = params.scope ?? "project";
    const baseDir =
      scope === "global"
        ? deps.environment?.HOME || deps.environment?.USERPROFILE || os.homedir()
        : room.defaultCwd;
    const relSkill = path.join(".agents", "skills", slug, "SKILL.md");
    const targetPath = await resolveSafePathWithin(baseDir, relSkill);
    const { exists, content: before } = await readOptionalUtf8(targetPath);
    let nextContent: string;
    let appendedBlock: string;
    if (!exists) {
      const rendered = formatNewSkillContent(slug, room, item);
      nextContent = rendered.fullContent;
      appendedBlock = rendered.appendedBlock;
    } else {
      const heading = normalizeSectionHeading(params.section, `## Learned Guidance (${item.id})`);
      appendedBlock = formatItemBulletBlock(room, item);
      nextContent = insertBlockUnderSection(before, heading, appendedBlock);
    }
    const targetRef = `${scope}:${slug}`;
    const planHash = sha256Hex(
      JSON.stringify({
        roomId: room.roomId,
        itemId: item.id,
        target: params.target,
        targetPath,
        baseSha256: sha256Hex(before),
        nextSha256: sha256Hex(nextContent),
      }),
    );
    const alreadyPromoted = Boolean(
      item.promotedTo?.some((record) => record.target === "skill" && record.ref === targetRef),
    );
    return {
      target: params.target,
      targetRef,
      targetPath,
      exists,
      alreadyPromoted,
      planHash,
      diff: buildUnifiedDiff(relSkill.replaceAll("\\", "/"), before, nextContent, exists),
      appendedBlock,
      nextContent,
    };
  }

  const roleSlug = params.roleSlug;
  if (!roleSlug) throw invalid("roleSlug is required when promoting to a role");
  if (!deps.getRole) {
    throw new DelegationControlError(
      "UNSUPPORTED",
      "Custom Role lookup is unavailable on this Host",
    );
  }
  const role = await deps.getRole(roleSlug);
  if (!role) {
    throw new DelegationControlError("ROLE_NOT_FOUND", `Role not found: ${roleSlug}`);
  }
  const heading = normalizeSectionHeading(params.section, DEFAULT_ROLE_SECTION);
  const appendedBlock = formatItemBulletBlock(room, item);
  const before = role.instructions;
  const nextContent = insertBlockUnderSection(before, heading, appendedBlock);
  const targetRef = `role:${role.slug}`;
  const targetPath = `roles/${role.slug}.md`;
  const planHash = sha256Hex(
    JSON.stringify({
      roomId: room.roomId,
      itemId: item.id,
      target: params.target,
      targetPath,
      baseSha256: sha256Hex(before),
      nextSha256: sha256Hex(nextContent),
    }),
  );
  const alreadyPromoted = Boolean(
    item.promotedTo?.some((record) => record.target === "role" && record.ref === targetRef),
  );
  return {
    target: params.target,
    targetRef,
    targetPath,
    exists: true,
    alreadyPromoted,
    planHash,
    diff: buildUnifiedDiff(targetPath, before, nextContent, true),
    appendedBlock,
    nextContent,
    existingRole: role,
  };
}

export async function applyGroupMemoryPromotionPlan(
  plan: ComputedPromotionPlan,
  confirmHash: string,
  deps: GroupMemoryPromotionDeps,
): Promise<void> {
  if (plan.planHash !== confirmHash) {
    throw new DelegationControlError(
      "CONFLICT",
      "Promotion confirmation hash does not match the current target state. Re-run promote-plan to inspect the updated diff.",
      { expectedPlanHash: plan.planHash },
    );
  }
  if (plan.target === "role") {
    if (!deps.saveRole || !plan.existingRole) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Custom Role persistence is unavailable on this Host",
      );
    }
    const role = plan.existingRole;
    await deps.saveRole({
      slug: role.slug,
      name: role.name,
      avatar: role.avatar,
      accentColor: role.accentColor,
      description: role.description,
      harnessId: role.harnessId,
      ...(role.model !== undefined ? { model: role.model } : {}),
      ...(role.thinkingOptionId !== undefined ? { thinkingOptionId: role.thinkingOptionId } : {}),
      instructions: plan.nextContent,
    });
    return;
  }
  await atomicWriteFile(plan.targetPath, plan.nextContent);
}

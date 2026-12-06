import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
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

export type UpdateRoleInstructionsIfUnchanged = (input: {
  slug: string;
  expectedUpdatedAt: string;
  expectedInstructions: string;
  nextInstructions: string;
}) => Promise<
  | { readonly status: "updated"; readonly role: AgentRole }
  | { readonly status: "conflict"; readonly role: AgentRole | null }
>;

export interface GroupMemoryPromotionDeps {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly getRole?: ((slug: string) => Promise<AgentRole | null>) | undefined;
  readonly saveRole?: ((input: SaveAgentRoleInput) => Promise<AgentRole>) | undefined;
  readonly updateRoleInstructionsIfUnchanged?: UpdateRoleInstructionsIfUnchanged | undefined;
}

export interface ComputePromotionPlanOptions {
  /** Omit existing role instructions context when previewing for managed agent sessions. */
  readonly redactRoleContext?: boolean | undefined;
}

export interface ComputedPromotionPlan {
  readonly target: GroupMemoryPromotionTarget;
  readonly targetRef: string;
  readonly targetPath: string;
  readonly allowedBaseReal?: string | undefined;
  readonly exists: boolean;
  readonly alreadyPromoted: boolean;
  readonly planHash: string;
  readonly diff: string;
  readonly appendedBlock: string;
  readonly nextContent: string;
  readonly nextContentSha256: string;
  readonly existingRole?: AgentRole | undefined;
}

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function invalid(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

/** Serialize same-process promotions targeting the same canonical file path across rooms. */
const promotionTargetLocks = new Map<string, Promise<unknown>>();

export function withPromotionTargetLock<T>(targetKey: string, work: () => Promise<T>): Promise<T> {
  const result = (promotionTargetLocks.get(targetKey) ?? Promise.resolve())
    .catch(() => undefined)
    .then(work);
  promotionTargetLocks.set(targetKey, result);
  const clean = () => {
    if (promotionTargetLocks.get(targetKey) === result) {
      promotionTargetLocks.delete(targetKey);
    }
  };
  void result.then(clean, clean);
  return result;
}

function isInsideDirectory(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function hasProtectedSegment(relativePath: string): boolean {
  return relativePath
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => segment === ".." || segment === ".git");
}

function assertInsideWithoutProtectedSegments(
  candidate: string,
  baseReal: string,
  displayTarget: string,
): void {
  if (!isInsideDirectory(candidate, baseReal)) {
    throw invalid(`Promotion target escapes workspace directory: ${displayTarget}`);
  }
  const rel = path.relative(baseReal, candidate);
  if (hasProtectedSegment(rel)) {
    throw invalid(`Promotion target enters a protected directory: ${displayTarget}`);
  }
}

async function resolveSafePathWithin(
  baseDirectory: string,
  relativeFile: string,
): Promise<{ readonly targetPath: string; readonly baseReal: string }> {
  if (!baseDirectory || baseDirectory === "projectless") {
    throw invalid("Promotion requires a room with a real filesystem workspace directory");
  }
  const normalizedRel = relativeFile.trim().replaceAll("\\", "/");
  if (
    !normalizedRel ||
    path.isAbsolute(normalizedRel) ||
    normalizedRel.startsWith("/") ||
    hasProtectedSegment(normalizedRel)
  ) {
    throw invalid(`Invalid promotion target path: ${relativeFile}`);
  }
  const baseReal = await realpath(baseDirectory).catch(() => path.resolve(baseDirectory));
  const resolved = path.resolve(baseReal, normalizedRel);
  assertInsideWithoutProtectedSegments(resolved, baseReal, relativeFile);
  // Verify the deepest existing path (including the file itself if present) neither symlinks
  // outside the workspace nor resolves into a protected directory such as `.git`.
  let probe = resolved;
  while (probe !== baseReal && probe !== path.dirname(probe)) {
    try {
      const realProbe = await realpath(probe);
      assertInsideWithoutProtectedSegments(realProbe, baseReal, relativeFile);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      probe = path.dirname(probe);
    }
  }
  return { targetPath: resolved, baseReal };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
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

function buildRedactedAdditionPreview(
  label: string,
  heading: string,
  appendedBlock: string,
): string {
  const added = [heading, "", ...splitLines(appendedBlock)];
  const lines = [
    `--- a/${label}`,
    `+++ b/${label}`,
    `@@ -0,0 +1,${added.length} @@ (existing role instructions redacted for managed agent preview)`,
    ...added.map((line) => `+${line}`),
  ];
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

interface MarkdownHeadingLine {
  readonly index: number;
  readonly level: number;
  readonly normalized: string;
}

interface MarkdownFenceScan {
  readonly headings: MarkdownHeadingLine[];
  readonly endsInsideFence: boolean;
  readonly endsInsideHtmlComment: boolean;
}

/**
 * Scans inline text (including multi-line paragraphs) in occurrence order for HTML comments
 * and CommonMark inline code spans:
 * - Once inside `<!--`, backticks are ignored until the matching `-->` closes the comment.
 * - Outside comments, a backtick run opens a code span only when a matching equal-length closing
 *   backtick run exists within the same paragraph (preventing lone backticks or comments inside
 *   code spans from misclassifying HTML comment state).
 * Returns whether the paragraph ends inside an unclosed HTML comment.
 */
function scanParagraphForUnclosedHtmlComment(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("<!--", i)) {
      const closeIdx = text.indexOf("-->", i + 4);
      if (closeIdx === -1) return true;
      i = closeIdx + 3;
      continue;
    }
    if (text[i] === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      const delim = "`".repeat(tickLen);
      let search = i + tickLen;
      let closeIdx = -1;
      while (search < text.length) {
        const idx = text.indexOf(delim, search);
        if (idx === -1) break;
        const prevIsTick = idx > 0 && text[idx - 1] === "`";
        const nextIsTick = idx + tickLen < text.length && text[idx + tickLen] === "`";
        if (!prevIsTick && !nextIsTick) {
          closeIdx = idx;
          break;
        }
        search = idx + 1;
      }
      i = closeIdx !== -1 ? closeIdx + tickLen : i + tickLen;
      continue;
    }
    i++;
  }
  return false;
}

/** Finds real Markdown ATX headings outside CommonMark fenced code blocks and HTML comments, and reports unclosed EOF fences/comments. */
function scanMarkdownOutsideFences(lines: readonly string[]): MarkdownFenceScan {
  const headings: MarkdownHeadingLine[] = [];
  let fence: { char: "`" | "~"; length: number } | undefined;
  let inHtmlComment = false;
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    if (scanParagraphForUnclosedHtmlComment(paragraphLines.join("\n"))) {
      inHtmlComment = true;
    }
    paragraphLines = [];
  };

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const trimmed = rawLine.trim();
    if (inHtmlComment) {
      const closeIdx = rawLine.indexOf("-->");
      if (closeIdx !== -1) {
        inHtmlComment = false;
        const tail = rawLine.slice(closeIdx + 3);
        if (tail.trim().length > 0 && scanParagraphForUnclosedHtmlComment(tail)) {
          inHtmlComment = true;
        }
      }
      continue;
    }
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})([^\r]*)$/u.exec(rawLine);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence.char &&
        fenceMatch[1]!.length >= fence.length &&
        !(fenceMatch[2] ?? "").trim()
      ) {
        fence = undefined;
      }
      continue;
    }
    if (trimmed === "") {
      flushParagraph();
      continue;
    }
    if (/^ {0,3}<!--/u.test(rawLine)) {
      flushParagraph();
      if (inHtmlComment) continue;
      if (scanParagraphForUnclosedHtmlComment(rawLine)) {
        inHtmlComment = true;
      }
      continue;
    }
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      if (marker[0] === "~" || !rest.includes("`")) {
        flushParagraph();
        if (inHtmlComment) continue;
        fence = { char: marker[0] as "`" | "~", length: marker.length };
        continue;
      }
    }
    const headingMatch = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/u.exec(rawLine);
    if (headingMatch) {
      flushParagraph();
      if (inHtmlComment) continue;
      headings.push({
        index,
        level: headingMatch[1]!.length,
        normalized: trimmed.toLowerCase(),
      });
      continue;
    }
    paragraphLines.push(rawLine);
  }
  flushParagraph();
  return { headings, endsInsideFence: fence !== undefined, endsInsideHtmlComment: inHtmlComment };
}

function insertBlockUnderSection(
  existing: string,
  heading: string,
  block: string,
  newFileTitle?: string,
): string {
  const eol = detectEol(existing);
  const blockLines = splitLines(block);
  const trimmed = existing.trimEnd();
  if (!trimmed) {
    const titlePrefix = newFileTitle ? `${newFileTitle}${eol}${eol}` : "";
    return `${titlePrefix}${heading}${eol}${eol}${blockLines.join(eol)}${eol}`;
  }
  const hasTrailingNewline = existing.endsWith("\n") || existing.endsWith("\r");
  const lines = existing.split(/\r\n|\n/u);
  if (hasTrailingNewline && lines.at(-1) === "") lines.pop();

  const normalizedHeading = heading.trim().toLowerCase();
  const headingLevel = /^(#+)/u.exec(heading.trim())?.[1]?.length ?? 2;
  const { headings, endsInsideFence, endsInsideHtmlComment } = scanMarkdownOutsideFences(lines);
  const target = headings.find((entry) => entry.normalized === normalizedHeading);
  if (!target) {
    if (endsInsideFence) {
      throw invalid(
        "Target Markdown document ends inside an unclosed fenced code block; close the fence before promoting into it.",
      );
    }
    if (endsInsideHtmlComment) {
      throw invalid(
        "Target Markdown document ends inside an unclosed HTML comment; close the comment before promoting into it.",
      );
    }
    return `${trimmed}${eol}${eol}${heading}${eol}${eol}${blockLines.join(eol)}${eol}`;
  }

  let insertAt = lines.length;
  for (const nextHeading of headings) {
    if (nextHeading.index > target.index && nextHeading.level <= headingLevel) {
      insertAt = nextHeading.index;
      break;
    }
  }
  if (insertAt === lines.length && endsInsideFence) {
    throw invalid(
      "Target Markdown section ends inside an unclosed fenced code block; close the fence before promoting into it.",
    );
  }
  if (insertAt === lines.length && endsInsideHtmlComment) {
    throw invalid(
      "Target Markdown section ends inside an unclosed HTML comment; close the comment before promoting into it.",
    );
  }
  while (insertAt > target.index + 1 && lines[insertAt - 1]?.trim() === "") {
    insertAt--;
  }
  const before = lines.slice(0, insertAt);
  const after = lines.slice(insertAt);
  const needsLeadingBlank = before.length > 0 && before.at(-1)?.trim() !== "";
  const needsTrailingBlank = after.length > 0 && after[0]?.trim() !== "";
  const combined = [
    ...before,
    ...(needsLeadingBlank ? [""] : []),
    ...blockLines,
    ...(needsTrailingBlank ? [""] : []),
    ...after,
  ];
  while (combined.length > 0 && combined.at(-1) === "") combined.pop();
  return `${combined.join(eol)}${eol}`;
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

async function existingFileMode(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Atomically writes a promoted document inside the verified target parent directory:
 * - When replacing an existing file, creates the temp file at `0o600` and restores the original mode before rename.
 * - When creating a new file, creates the temp file with `0o666` so the OS applies the host process umask.
 */
async function atomicWriteFile(
  filePath: string,
  content: string,
  allowedBaseReal?: string,
): Promise<void> {
  const parentDir = path.dirname(filePath);
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  if (allowedBaseReal !== undefined) {
    assertInsideWithoutProtectedSegments(realParent, allowedBaseReal, filePath);
  }
  const verifiedTarget = path.join(realParent, path.basename(filePath));
  if (allowedBaseReal !== undefined) {
    assertInsideWithoutProtectedSegments(verifiedTarget, allowedBaseReal, filePath);
    const existingInfo = await lstat(verifiedTarget).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (existingInfo?.isSymbolicLink()) {
      const realTarget = await realpath(verifiedTarget);
      assertInsideWithoutProtectedSegments(realTarget, allowedBaseReal, filePath);
    }
  }
  const priorMode = await existingFileMode(verifiedTarget);
  const temp = path.join(realParent, `${path.basename(filePath)}.tmp-${randomUUID()}`);
  const openMode = priorMode !== null ? 0o600 : 0o666;
  const handle = await open(temp, "wx", openMode);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (priorMode !== null) {
      await chmod(temp, priorMode);
    }
    await rename(temp, verifiedTarget);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readPromotionTargetContentSha256(
  target: GroupMemoryPromotionTarget,
  targetPath: string,
  roleSlug: string | undefined,
  deps: GroupMemoryPromotionDeps,
): Promise<string | null> {
  if (target === "role") {
    if (!roleSlug || !deps.getRole) return null;
    const role = await deps.getRole(roleSlug);
    return role ? sha256Hex(role.instructions) : null;
  }
  const { exists, content } = await readOptionalUtf8(targetPath);
  return exists ? sha256Hex(content) : null;
}

export async function computeGroupMemoryPromotionPlan(
  room: GroupRoom,
  item: GroupMemoryItem,
  params: GroupsMemoryPromotePlanParams,
  deps: GroupMemoryPromotionDeps,
  options?: ComputePromotionPlanOptions,
): Promise<ComputedPromotionPlan> {
  if (params.target === "project_doc") {
    const relDoc = params.doc?.trim() || DEFAULT_PROJECT_DOC;
    if (!relDoc.toLowerCase().endsWith(".md")) {
      throw invalid("Project documentation target must be a Markdown (.md) file");
    }
    const { targetPath, baseReal } = await resolveSafePathWithin(room.defaultCwd, relDoc);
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
    const nextContentSha256 = sha256Hex(nextContent);
    const planHash = sha256Hex(
      JSON.stringify({
        roomId: room.roomId,
        itemId: item.id,
        target: params.target,
        targetPath,
        baseSha256: sha256Hex(before),
        nextSha256: nextContentSha256,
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
      allowedBaseReal: baseReal,
      exists,
      alreadyPromoted,
      planHash,
      diff: buildUnifiedDiff(targetRef, before, nextContent, exists),
      appendedBlock,
      nextContent,
      nextContentSha256,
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
    const { targetPath, baseReal } = await resolveSafePathWithin(baseDir, relSkill);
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
    const nextContentSha256 = sha256Hex(nextContent);
    const planHash = sha256Hex(
      JSON.stringify({
        roomId: room.roomId,
        itemId: item.id,
        target: params.target,
        targetPath,
        baseSha256: sha256Hex(before),
        nextSha256: nextContentSha256,
      }),
    );
    const alreadyPromoted = Boolean(
      item.promotedTo?.some((record) => record.target === "skill" && record.ref === targetRef),
    );
    return {
      target: params.target,
      targetRef,
      targetPath,
      allowedBaseReal: baseReal,
      exists,
      alreadyPromoted,
      planHash,
      diff: buildUnifiedDiff(relSkill.replaceAll("\\", "/"), before, nextContent, exists),
      appendedBlock,
      nextContent,
      nextContentSha256,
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
  const nextContentSha256 = sha256Hex(nextContent);
  const planHash = sha256Hex(
    JSON.stringify({
      roomId: room.roomId,
      itemId: item.id,
      target: params.target,
      targetPath,
      roleUpdatedAt: role.updatedAt,
      baseSha256: sha256Hex(before),
      nextSha256: nextContentSha256,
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
    diff: options?.redactRoleContext
      ? buildRedactedAdditionPreview(targetPath, heading, appendedBlock)
      : buildUnifiedDiff(targetPath, before, nextContent, true),
    appendedBlock,
    nextContent,
    nextContentSha256,
    existingRole: role,
  };
}

/**
 * Serializes promotions by canonical target path/slug, re-reads and validates the confirmed
 * baseline inside the target lock, and writes atomically (or updates Role instructions inside
 * RoleStore's lock without clobbering concurrent metadata edits).
 */
export async function applyGroupMemoryPromotion(input: {
  readonly room: GroupRoom;
  readonly item: GroupMemoryItem;
  readonly params: GroupsMemoryPromotePlanParams;
  readonly confirmHash: string;
  readonly deps: GroupMemoryPromotionDeps;
  readonly beforeWrite?: (plan: ComputedPromotionPlan) => Promise<void>;
}): Promise<ComputedPromotionPlan> {
  const { room, item, params, confirmHash, deps } = input;
  const initialPlan = await computeGroupMemoryPromotionPlan(room, item, params, deps);
  const lockKey = `${initialPlan.target}:${initialPlan.targetPath}`;

  return withPromotionTargetLock(lockKey, async () => {
    const plan = await computeGroupMemoryPromotionPlan(room, item, params, deps);
    if (plan.planHash !== confirmHash) {
      throw new DelegationControlError(
        "CONFLICT",
        "Promotion confirmation hash does not match the current target state. Re-run promote-plan to inspect the updated diff.",
        { expectedPlanHash: plan.planHash },
      );
    }
    await input.beforeWrite?.(plan);
    if (plan.target === "role") {
      if (!plan.existingRole) {
        throw new DelegationControlError("ROLE_NOT_FOUND", `Role not found: ${params.roleSlug}`);
      }
      if (deps.updateRoleInstructionsIfUnchanged) {
        const result = await deps.updateRoleInstructionsIfUnchanged({
          slug: plan.existingRole.slug,
          expectedUpdatedAt: plan.existingRole.updatedAt,
          expectedInstructions: plan.existingRole.instructions,
          nextInstructions: plan.nextContent,
        });
        if (result.status === "conflict") {
          throw new DelegationControlError(
            "CONFLICT",
            "Role changed before promotion could be applied. Re-run promote-plan to inspect the updated diff.",
          );
        }
        return plan;
      }
      if (!deps.saveRole) {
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
      return plan;
    }
    await atomicWriteFile(plan.targetPath, plan.nextContent, plan.allowedBaseReal);
    return plan;
  });
}

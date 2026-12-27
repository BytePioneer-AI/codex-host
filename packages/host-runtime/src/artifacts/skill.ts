import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { codexhostDataDirectory } from "../external-clients.js";

export const ARTIFACTS_SKILL_VERSION = 1;
export const ARTIFACTS_SKILL_NAME = "codexhost-artifacts";
const ARTIFACTS_SKILL_RELATIVE_PATH = path.join("skills", ARTIFACTS_SKILL_NAME, "SKILL.md");

export const CODEXHOST_ARTIFACTS_SKILL = `---
name: codexhost-artifacts
version: ${ARTIFACTS_SKILL_VERSION}
description: >
  Private CodexHost-only Skill for creating, reading, patching, versioning, and
  restoring standalone durable Artifacts (long-form documents, specs, RFCs,
  reports) via \`codexhost artifact\`.
---

# CodexHost Artifacts

Use this CLI only inside a CodexHost-managed session (where \`CODEXHOST_CLI_PATH\`,
\`CODEXHOST_RUNTIME_TOKEN\`, and \`CODEXHOST_THREAD_ID\` / \`CODEX_THREAD_ID\` are set).

## When to Use vs Not Use

- **Use \`codexhost artifact\`** for standalone, multi-section deliverables the user will read,
  revise across turns, inspect diffs on, or export: design documents, RFCs, specs, PRDs,
  architecture proposals, audit reports, runbooks, and long-form writing.
- **Do not use \`codexhost artifact\`** for short chat answers, routine repository source code
  edits (edit files in the workspace directly), or interactive calculators / visual option
  comparisons (use \`codexhost-ui\` for interactive cards).

## Commands (invoke via \`"$CODEXHOST_CLI_PATH"\`)

- **Create**:
  \`"$CODEXHOST_CLI_PATH" artifact create --title "<Title>" --file - [--kind document] [--note "<note>"] [--json]\`
  Use \`--file <path>\` or \`--files-dir <dir>\` when the content exceeds 1.5 MiB or already lives on disk in the workspace.
- **Targeted patch update (preferred for revisions)**:
  \`"$CODEXHOST_CLI_PATH" artifact update <artifactId> --base-version <N> --patch-file document.md --old "<exact snippet>" --new "<replacement>" [--note "<note>"] [--json]\`
  For multiple patches in one atomic version, pipe a JSON array \`[{"path":"document.md","old":"...","new":"..."}]\` with \`--patches-stdin\`.
  Every \`old\` snippet must match **exactly once** in the target file.
- **Replace/add/remove files or update title**:
  \`"$CODEXHOST_CLI_PATH" artifact update <artifactId> --base-version <N> [--file <localPath|relPath=localPath>] [--remove <relPath>] [--title "<Title>"] [--note "<note>"] [--json]\`
- **Read**:
  \`"$CODEXHOST_CLI_PATH" artifact read <artifactId> [--version <N>] [--path <relPath>] [--offset <N>] [--limit <N>] [--json]\`
- **List**:
  \`"$CODEXHOST_CLI_PATH" artifact list [--kind document] [--query "<text>"] [--json]\`
- **Version history**:
  \`"$CODEXHOST_CLI_PATH" artifact versions <artifactId> [--json]\`
- **Restore an earlier version (append-only, creates a new head version)**:
  \`"$CODEXHOST_CLI_PATH" artifact restore <artifactId> --version <targetN> --base-version <headN> [--note "<note>"] [--json]\`

## Concurrency & Links

1. Always pass the current \`--base-version <N>\`. If the update fails with \`ARTIFACT_VERSION_CONFLICT\`
   (for example after a user inline edit), run \`artifact read <artifactId> --json\` to fetch the
   latest version and reapply your changes against the new head version.
2. When referencing an Artifact in your reply, link it using:
   \`[Title](codexhost://artifact/<artifactId>)\` or \`[Title v2](codexhost://artifact/<artifactId>?v=2)\`.
3. Keep chat prose brief after creating or updating an Artifact—summarize key changes and link the
   Artifact instead of pasting the entire document into the message.
`;

const CURRENT_ARTIFACTS_SKILL_DIGEST = createHash("sha256")
  .update(CODEXHOST_ARTIFACTS_SKILL)
  .digest("hex");

export type ArtifactsSkillInstallStatus = "installed" | "updated" | "current";

export interface ArtifactsSkillInstallResult {
  readonly path: string;
  readonly status: ArtifactsSkillInstallStatus;
  readonly version: number;
  readonly digest: string;
}

export interface ArtifactsSkillLocationOptions {
  readonly dataDirectory?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * Private Skill path under CodexHost's own data directory (`~/.codexhost/skills/codexhost-artifacts/SKILL.md`).
 * Never written to global `~/.agents/skills/` or `~/.claude/skills/`.
 */
export function artifactsSkillPath(options: ArtifactsSkillLocationOptions = {}): string {
  if (options.platform !== undefined) {
    const pathImpl = options.platform === "win32" ? path.win32 : path.posix;
    const baseDir =
      options.dataDirectory !== undefined
        ? pathImpl.normalize(options.dataDirectory)
        : pathImpl.normalize(
            options.environment?.CODEXHOST_DATA_DIR
              ? pathImpl.resolve(options.environment.CODEXHOST_DATA_DIR)
              : codexhostDataDirectory(options.environment ?? process.env),
          );
    return pathImpl.join(baseDir, "skills", ARTIFACTS_SKILL_NAME, "SKILL.md");
  }
  const dataDir =
    options.dataDirectory ?? codexhostDataDirectory(options.environment ?? process.env);
  return path.join(path.resolve(dataDir), ARTIFACTS_SKILL_RELATIVE_PATH);
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = path.join(path.dirname(filePath), `.SKILL.md.${randomUUID()}.tmp`);
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/** Idempotently install or refresh the CodexHost-private `codexhost-artifacts` Skill file. */
export async function ensureArtifactsSkill(
  options: ArtifactsSkillLocationOptions = {},
): Promise<ArtifactsSkillInstallResult> {
  const destination = artifactsSkillPath(options);
  const existing = await readOptionalFile(destination);
  if (existing === CODEXHOST_ARTIFACTS_SKILL) {
    return {
      path: destination,
      status: "current",
      version: ARTIFACTS_SKILL_VERSION,
      digest: CURRENT_ARTIFACTS_SKILL_DIGEST,
    };
  }
  await atomicWrite(destination, CODEXHOST_ARTIFACTS_SKILL);
  return {
    path: destination,
    status: existing === null ? "installed" : "updated",
    version: ARTIFACTS_SKILL_VERSION,
    digest: CURRENT_ARTIFACTS_SKILL_DIGEST,
  };
}

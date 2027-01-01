import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { codexhostDataDirectory } from "../external-clients.js";
import {
  CODEXHOST_ARTIFACTS_SKILL_REFERENCES,
  PREVIOUS_MANAGED_REFERENCE_DIGESTS,
} from "./skill-references.js";

export { CODEXHOST_ARTIFACTS_SKILL_REFERENCES } from "./skill-references.js";

export const ARTIFACTS_SKILL_VERSION = 9;
export const ARTIFACTS_SKILL_NAME = "codexhost-artifacts";
const ARTIFACTS_SKILL_RELATIVE_PATH = path.join("skills", ARTIFACTS_SKILL_NAME, "SKILL.md");

export const PREVIOUS_MANAGED_DIGESTS: readonly string[] = [
  "d0197d667ce107c07a5668e9ac57e5a3ecb2f7708a33945165f20eb8b15943c4",
  "d1d341459d4af4b547e1cfa8537d9ebd2e7802927d9901bad736fcf2e8746aaf",
  "16d24f31a15bfe973bb1f800f8e7e9a4f1e50fc838f9c4d882a55ed380cc4a91",
  "bd2c56452126c8d960f5290c60af721fa6caff58359af79e8f6657b64c9d0a8a",
  "c88830fa223fa032e5a1a431542aa49dc023ae1057de08d8402298b20e382652",
  "cf4052aa5221362cc50c7a9df2dd722d70d11860ca169ce9c853a6bb027ebaba",
  "e9f16acda103fe6492395512c338aad8f5bcd49cc3935a11fb52a1a197627aab",
  "74e9646bdba7050ce5b164a20cfc95435846f44a847badfd98b96871a875dde0",
];

export const CODEXHOST_ARTIFACTS_SKILL = `---
name: codexhost-artifacts
version: ${ARTIFACTS_SKILL_VERSION}
description: >
  Create, read, patch, version, restore, and respond to comments on standalone durable
  CodexHost Artifacts (documents, diagrams/whiteboards, offline web bundles, data
  reports/schemas, and explicitly requested images) via \`codexhost artifact\`.
---

# CodexHost Artifacts

Use only inside a CodexHost-managed session (\`CODEXHOST_CLI_PATH\`, \`CODEXHOST_RUNTIME_TOKEN\`,
and \`CODEXHOST_THREAD_ID\` / \`CODEX_THREAD_ID\` set).

## When to Create an Artifact

Proactively register a standalone deliverable (even if the user does not say "artifact") when:
- **Substantial**: >15–20 lines for Markdown, or a complete standalone file/bundle.
- **Self-contained**: understandable on its own without the surrounding chat history.
- **Iterated or reused**: likely to be reviewed, annotated, revised, owned, or revisited across sessions.
- **Used beyond the reply**: formal docs, diagrams/whiteboards, interactive pages, exported datasets, workspace-synced docs, or shareable outputs.

Because artifacts persist in the user's cross-session library, when genuinely in doubt, keep it in chat.

## Deliverable Kinds

| Kind | Extensions | Use for |
| --- | --- | --- |
| \`document\` | \`.md\`/\`.markdown\`, \`.pdf\`, \`.docx\`, \`.pptx\` | Specs, RFCs, PRDs, audits, runbooks, slide decks, formal reports (>15–20 lines for Markdown) |
| \`diagram\` | \`.mmd\`/\`.mermaid\`, \`.svg\`, \`.excalidraw\` | Standalone Mermaid, pure-SVG, or editable Excalidraw whiteboards |
| \`web\` | \`.html\`/\`.htm\`, \`.jsx\`/\`.tsx\` | Offline interactive HTML or React JSX/TSX pages, dashboards, prototypes |
| \`data\` | \`.csv\`/\`.tsv\`, \`.xlsx\`/\`.xls\`, \`.json\`/\`.jsonc\`/\`.hujson\`, \`.yaml\`/\`.yml\`, \`.toml\`, \`.xml\` | Analysis outputs, benchmark spreadsheets, exported datasets, standalone API schemas |
| \`image\` | \`.png\`, \`.jpg\`/\`.jpeg\`, \`.webp\`, \`.gif\` | **Explicit user request only** — save, archive, version-compare, annotate, or share an image as an artifact (never auto-register) |

\`--kind\` and \`--entry\` infer automatically from \`--file <path>\`. Only write into the project
directory and pass \`--bind-workspace\` (or \`--bind-workspace <relPath>\`) when the user asks to
save to a project path or the deliverable belongs in the repository; otherwise pass \`--file -\`
or a temporary file without \`--bind-workspace\` so standalone deliverables do not clutter the repo.

## Do NOT Auto-Register

- **Routine images & screenshots**: UI/frontend screenshots, QA/verification captures, previews, debugging screenshots, or ordinary images shown to the user (only register \`image\` when explicitly asked).
- **Conversational or one-off content**: short replies, explanations, tutorials/examples, commentary on existing artifacts, lists/rankings/comparisons (even if long), or replies tied to current chat context.
- **Repository & engineering files**: source code, lockfiles, project configs (\`package.json\`, \`tsconfig.json\`, linter/bundler/CI files), meta files (\`README.md\`, \`CHANGELOG.md\`, \`CONTRIBUTING.md\`, \`LICENSE*\`, \`AGENTS.md\`, \`SKILL.md\`, \`.github/**\`, \`dist/**\`, \`node_modules/**\`), icon assets, test fixtures/snapshots, or small edits to unbound files.
- **Ephemeral interactive cards**: in-chat comparisons, forms, or quick diagrams (use \`codexhost-ui\`).

## Core Commands

- **Create**:
  \`"$CODEXHOST_CLI_PATH" artifact create --title "<Title>" --file <path|-> [--kind <kind>] [--entry <relPath>] [--files-dir <dir>] [--bind-workspace [relPath]] [--json]\`
- **Update** (always pass current \`--base-version <N>\`):
  \`"$CODEXHOST_CLI_PATH" artifact update <id> --base-version <N> --patch-file <relPath> --old "<exact>" --new "<replacement>" [--json]\`
  Use \`--patches-stdin\` for atomic multi-patch JSON, or \`--file <path|relPath=localPath>\` / \`--files-dir <dir>\` to replace or add files.
- **Inspect & manage**: \`read\`, \`list\`, \`versions\`, \`restore\`, \`delete\` (unregisters
  workspace-bound artifacts immediately without deleting local files, or moves self-hosted
  artifacts to Trash), \`comments\` — call \`create\` / \`update\` directly with the flags above (no
  need to probe \`--help\` or \`list\` first unless you need extra options or must locate an existing
  artifact).
- **Delivery**: revise existing artifacts in place via \`artifact update\` instead of spawning
  duplicates; reply with a 2–3 line summary and \`[Title](codexhost://artifact/<id>)\` (or
  \`?v=N\`) rather than pasting the full content back into chat.

## Mode-Specific References

Read only the reference needed for the current task:

- Creating or revising \`--kind diagram\` (Mermaid, SVG, or Excalidraw whiteboard) → read [\`references/diagrams.md\`](references/diagrams.md)
- Creating or revising \`--kind web\` (offline HTML or React JSX/TSX sandbox) → read [\`references/web-offline.md\`](references/web-offline.md)
- Addressing \`<artifact-annotations>\` user comments or resolving \`ARTIFACT_VERSION_CONFLICT\` → read [\`references/comments-and-revisions.md\`](references/comments-and-revisions.md)
`;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const CURRENT_ARTIFACTS_SKILL_DIGEST = sha256Hex(CODEXHOST_ARTIFACTS_SKILL);

export type ArtifactsSkillInstallStatus = "installed" | "updated" | "current" | "conflict";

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
  readonly previousManagedDigests?: readonly string[] | undefined;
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
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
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

async function syncSkillReferences(skillDirectory: string): Promise<void> {
  for (const [relativePath, expectedContent] of Object.entries(
    CODEXHOST_ARTIFACTS_SKILL_REFERENCES,
  )) {
    const destination = path.join(skillDirectory, ...relativePath.split("/"));
    const existing = await readOptionalFile(destination);
    if (existing === expectedContent) continue;
    if (existing !== null) {
      const knownDigests = new Set(PREVIOUS_MANAGED_REFERENCE_DIGESTS[relativePath] ?? []);
      if (!knownDigests.has(sha256Hex(existing))) continue;
    }
    await atomicWrite(destination, expectedContent);
  }
}

/** Idempotently install or refresh the CodexHost-private `codexhost-artifacts` Skill and references. */
export async function ensureArtifactsSkill(
  options: ArtifactsSkillLocationOptions = {},
): Promise<ArtifactsSkillInstallResult> {
  const destination = artifactsSkillPath(options);
  const skillDirectory = path.dirname(destination);
  const existing = await readOptionalFile(destination);
  if (existing === CODEXHOST_ARTIFACTS_SKILL) {
    await syncSkillReferences(skillDirectory);
    return {
      path: destination,
      status: "current",
      version: ARTIFACTS_SKILL_VERSION,
      digest: CURRENT_ARTIFACTS_SKILL_DIGEST,
    };
  }
  if (existing !== null) {
    const existingDigest = sha256Hex(existing);
    const knownDigests = new Set([
      CURRENT_ARTIFACTS_SKILL_DIGEST,
      ...PREVIOUS_MANAGED_DIGESTS,
      ...(options.previousManagedDigests ?? []),
    ]);
    if (!knownDigests.has(existingDigest)) {
      return {
        path: destination,
        status: "conflict",
        version: ARTIFACTS_SKILL_VERSION,
        digest: existingDigest,
      };
    }
  }
  await atomicWrite(destination, CODEXHOST_ARTIFACTS_SKILL);
  await syncSkillReferences(skillDirectory);
  return {
    path: destination,
    status: existing === null ? "installed" : "updated",
    version: ARTIFACTS_SKILL_VERSION,
    digest: CURRENT_ARTIFACTS_SKILL_DIGEST,
  };
}

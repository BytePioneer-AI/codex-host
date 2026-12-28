import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { codexhostDataDirectory } from "../external-clients.js";

export const ARTIFACTS_SKILL_VERSION = 6;
export const ARTIFACTS_SKILL_NAME = "codexhost-artifacts";
const ARTIFACTS_SKILL_RELATIVE_PATH = path.join("skills", ARTIFACTS_SKILL_NAME, "SKILL.md");

export const PREVIOUS_MANAGED_DIGESTS: readonly string[] = [
  "d0197d667ce107c07a5668e9ac57e5a3ecb2f7708a33945165f20eb8b15943c4",
  "d1d341459d4af4b547e1cfa8537d9ebd2e7802927d9901bad736fcf2e8746aaf",
  "16d24f31a15bfe973bb1f800f8e7e9a4f1e50fc838f9c4d882a55ed380cc4a91",
  "bd2c56452126c8d960f5290c60af721fa6caff58359af79e8f6657b64c9d0a8a",
  "c88830fa223fa032e5a1a431542aa49dc023ae1057de08d8402298b20e382652",
];

export const CODEXHOST_ARTIFACTS_SKILL = `---
name: codexhost-artifacts
version: ${ARTIFACTS_SKILL_VERSION}
description: >
  Private CodexHost-only Skill for creating, reading, patching, versioning,
  restoring, and addressing comments on standalone durable Artifacts (documents,
  diagrams, offline static web bundles, structured data files, and visual images)
  via \`codexhost artifact\`.
---

# CodexHost Artifacts

Use this CLI only inside a CodexHost-managed session (where \`CODEXHOST_CLI_PATH\`,
\`CODEXHOST_RUNTIME_TOKEN\`, and \`CODEXHOST_THREAD_ID\` / \`CODEX_THREAD_ID\` are set).

## When to Use vs Not Use

- **Proactively use \`codexhost artifact\`** (even when the user does not explicitly say "artifact")
  for substantial, self-contained, durable deliverables (typically >15–20 lines for documents, or
  any standalone diagram, offline web bundle, structured dataset/report, or visual image) that the
  user will read, save, annotate, revise across turns, inspect diffs on, sync to workspace files,
  export, or share via public link:
  - \`--kind document\` (\`.md\`/\`.markdown\`, \`.pdf\`, \`.docx\`, \`.pptx\`; entry \`document.md\` or
    auto-inferred filename for PDF/Word/PowerPoint): design docs, RFCs, specs, PRDs, architecture
    proposals, audit reports, runbooks, slide decks, and formal office/PDF reports.
  - \`--kind diagram\` (\`.mmd\`/\`.mermaid\`, \`.svg\`, \`.excalidraw\`; entry \`diagram.mmd\`,
    \`diagram.svg\`, or \`*.excalidraw\`): standalone Mermaid, pure-SVG, or Excalidraw whiteboard
    architecture, sequence, state, and data-flow diagrams.
  - \`--kind web\` (\`.html\`/\`.htm\`, \`.jsx\`/\`.tsx\`; entry \`index.html\`, \`App.tsx\`, or
    \`App.jsx\`): self-contained offline interactive HTML/CSS/JS or React/JSX/TSX bundles,
    dashboards, prototypes, and visual reports.
  - \`--kind data\` (\`.csv\`, \`.tsv\`, \`.xlsx\`, \`.xls\`, \`.json\`, \`.yaml\`/\`.yml\`,
    \`.toml\`, \`.xml\`): standalone data analysis results, benchmark/metrics spreadsheets, exported
    datasets, and standalone API schemas.
  - \`--kind image\` (\`.png\`, \`.jpg\`/\`.jpeg\`, \`.webp\`, \`.gif\`): generated visual images,
    charts, mockups, and rendered illustrations.
  - Omitting \`--kind\` or \`--entry\` with \`--file <path>\` automatically infers both from the file
    extension and filename.
- **Workspace-Bound Project Deliverables**:
  - When the user asks in a project workspace to write or generate a complete standalone document
    (\`.md\`/\`.markdown\`/\`.pdf\`/\`.docx\`/\`.pptx\`), standalone diagram
    (\`.mmd\`/\`.mermaid\`/\`.svg\`/\`.excalidraw\`), standalone previewable web page/prototype
    (\`.html\`/\`.htm\`/\`.jsx\`/\`.tsx\`), standalone data deliverable
    (\`.csv\`/\`.tsv\`/\`.xlsx\`/\`.xls\`/\`.json\`/\`.yaml\`/\`.yml\`/\`.toml\`/\`.xml\`), or
    standalone visual image (\`.png\`/\`.jpg\`/\`.jpeg\`/\`.webp\`/\`.gif\`)
    — **even when the user specifies a destination path inside the project** (e.g.
    \`docs/design.md\`, \`docs/report.pdf\`, \`docs/arch.excalidraw\`, \`reports/metrics.csv\`,
    \`reports/dashboard.html\`, \`assets/hero.png\`) — first write the local project file, then
    immediately register and bind it via:
    \`"$CODEXHOST_CLI_PATH" artifact create --title "<Title>" --kind <document|diagram|web|data|image> --file <path> --bind-workspace\`
    (or pass \`--bind-workspace <relPath>\` directly in one step).
  - This keeps the file in the project directory with conflict-safe two-way sync while making it
    immediately previewable in chat and indexed under **Artifacts → By Project**.
- **Strict Anti-Bloat Blacklist (NEVER auto-register these as Artifacts)**:
  - Standard repository/meta files: \`README.md\`, \`CHANGELOG.md\`, \`CONTRIBUTING.md\`,
    \`LICENSE*\`, \`AGENTS.md\`, \`SKILL.md\`, \`.github/**\`, \`dist/**\`, \`node_modules/**\`.
  - Project source code (\`.ts\`, \`.tsx\`, \`.js\`, \`.jsx\`, \`.py\`, \`.rs\`, etc.), lockfiles
    (\`package-lock.json\`, \`pnpm-lock.yaml\`, \`yarn.lock\`, \`Cargo.lock\`, etc.), and project
    config files (\`package.json\`, \`tsconfig.json\`, linter/bundler/CI \`.json\`/\`.yaml\`/\`.toml\`
    configs) must **never** be auto-registered as \`data\` or \`web\` artifacts.
  - Application source \`index.html\`, inline component templates, icon \`.svg\`/\`.png\` assets,
    and test fixtures or snapshots.
  - Small incremental edits to existing unbound files (tweaking a few lines, fixing typos, adding
    links).
  - Only register standalone data analysis outputs, benchmark reports, exported API schemas, formal
    PDF/Office reports, generated visual images, and whiteboard architecture diagrams as Artifacts.
- **Keep artifacts clean and consolidated**:
  - Do **not** duplicate the full document or HTML source into chat prose—summarize key points in
    2–3 lines and link the Artifact instead.
  - On follow-up revision requests, default to patching the existing Artifact in place via
    \`artifact update\` rather than creating a second fragmented Artifact.
- **Do not use \`codexhost artifact\`** for short chat answers, brief code snippets, routine
  repository source edits (edit workspace files directly), or ephemeral in-chat interactive
  decision/calculator/option widgets where the user clicks controls to send a choice back (use
  \`codexhost-ui\` for those).

## Diagram & Offline Web Packaging Rules

- **Diagrams (\`--kind diagram\`)**:
  - Prefer Mermaid source in \`diagram.mmd\`, clean self-contained SVG in \`diagram.svg\` (no
    inline \`<script>\`, no external fonts/images/URLs), or valid Excalidraw JSON in
    \`*.excalidraw\`.
  - Pass \`--entry diagram.svg\` when creating an SVG diagram from stdin (passing \`--file *.svg\`
    or \`--file *.excalidraw\` infers the entry automatically; default entry is \`diagram.mmd\`).
- **Offline static web bundles (\`--kind web\`)**:
  - Rendered inside an offline opaque-origin \`about:srcdoc\` sandbox (\`origin === "null"\`, no
    \`allow-same-origin\`) with **\`connect-src 'none'\`**: all network requests (\`fetch\`, \`XHR\`,
    \`WebSocket\`, external CDNs, remote fonts, remote images) are blocked.
  - Supports **both** classic static \`index.html\` bundles **and** direct single-file or multi-file
    **React / JSX / TSX components** (e.g. \`--kind web --entry App.tsx --file App.tsx\` or
    \`App.jsx\`; omitting \`--entry\` with \`--file *.tsx|*.jsx\` auto-infers the entry filename), as
    well as HTML containing inline \`<script type="text/jsx|text/tsx|text/babel">\`.
  - In React/JSX/TSX artifacts, import directly from \`"react"\` (e.g.
    \`import React, { useState, useMemo } from "react"\`), export a root component via
    \`export default function App()\` (or \`export function App()\`), and split optional local modules
    using relative paths (\`./Card.tsx\`, \`./data.ts\`, \`./data.json\`, \`./styles.css\`). The
    sandbox bundles an offline React 19 runtime, automatically inherits host \`--dsw-*\` light/dark
    theme variables (\`html[data-theme="dark"]\`), and wraps rendering in an \`ErrorBoundary\`.
    Never import external npm packages or external CDN scripts/styles (no Tailwind CDN, no esm.sh,
    no unpkg).
  - Keep UI/slide/route state in JS memory rather than relying on \`history.pushState\`/\`replaceState\`
    URL changes, \`localStorage\`/\`sessionStorage\`, or \`document.cookie\`, and guard optional
    browser APIs (\`requestFullscreen()\`, \`window.print()\`, clipboard) with \`try/catch\` or
    \`.catch()\` so bundles run cleanly both in preview and when exported or shared.
  - Bundle every script, stylesheet, image, and dataset inside the artifact using **relative
    paths** (e.g. \`./app.js\`, \`./styles.css\`, \`./assets/chart.png\`, \`./data.json\`) via
    \`--files-dir <dir>\` or \`--file relPath=localPath\`, or embed data inline as JSON/inline
    scripts.
  - Never depend on \`window.codexhostUi\` inside a \`web\` artifact—that bridge exists only for
    in-chat \`codexhost-ui\` cards.

## Commands (invoke via \`"$CODEXHOST_CLI_PATH"\`)

- **Create**:
  \`"$CODEXHOST_CLI_PATH" artifact create --title "<Title>" --file - [--kind document|diagram|web|data|image] [--entry <relPath>] [--bind-workspace [relPath]] [--note "<note>"] [--json]\`
  Use \`--file <path>\`, \`--file relPath=localPath\`, or \`--files-dir <dir>\` for multi-file
  bundles, binary files, or files exceeding 1.5 MiB. Add \`--bind-workspace\` (auto-derived from
  \`--file <path>\`) or \`--bind-workspace <relPath>\` to bind the entry file to a project path with
  two-way sync.
- **Targeted patch update (preferred for revisions)**:
  \`"$CODEXHOST_CLI_PATH" artifact update <artifactId> --base-version <N> --patch-file document.md --old "<exact snippet>" --new "<replacement>" [--note "<note>"] [--json]\`
  For multiple patches in one atomic version, pipe a JSON array \`[{"path":"document.md","old":"...","new":"..."}]\` with \`--patches-stdin\`.
  Every \`old\` snippet must match **exactly once** in the target file.
- **Replace/add/remove files or update title**:
  \`"$CODEXHOST_CLI_PATH" artifact update <artifactId> --base-version <N> [--file <localPath|relPath=localPath>] [--files-dir <dir>] [--remove <relPath>] [--title "<Title>"] [--note "<note>"] [--json]\`
- **Read**:
  \`"$CODEXHOST_CLI_PATH" artifact read <artifactId> [--version <N>] [--path <relPath>] [--offset <N>] [--limit <N>] [--json]\`
- **List**:
  \`"$CODEXHOST_CLI_PATH" artifact list [--kind document|diagram|web|data|image] [--query "<text>"] [--json]\`
- **Version history**:
  \`"$CODEXHOST_CLI_PATH" artifact versions <artifactId> [--json]\`
- **Restore an earlier version (append-only, creates a new head version)**:
  \`"$CODEXHOST_CLI_PATH" artifact restore <artifactId> --version <targetN> --base-version <headN> [--note "<note>"] [--json]\`
- **Comments (user annotations sent to this session)**:
  - List open sent comments: \`"$CODEXHOST_CLI_PATH" artifact comments <artifactId> list [--all] [--json]\`
  - Reply to a comment: \`"$CODEXHOST_CLI_PATH" artifact comments reply <commentId> --text "<reply>" [--json]\`
  - Mark a comment resolved: \`"$CODEXHOST_CLI_PATH" artifact comments resolve <commentId> [--json]\`

## Handling User Comments & \`<artifact-annotations>\`

1. When the user sends inline annotations, their message includes an \`<artifact-annotations>\`
   JSON block (and you can inspect current sent comments via \`artifact comments <artifactId> list\`).
   Unsent user drafts are private and never visible to the CLI.
2. Read the latest artifact version if needed, apply the requested revisions in one atomic
   \`artifact update\`, then reply to each addressed comment (\`artifact comments reply\`) and
   resolve it (\`artifact comments resolve\`) once the revision is complete.

## Concurrency & Links

1. Always pass the current \`--base-version <N>\`. If the update fails with \`ARTIFACT_VERSION_CONFLICT\`
   (for example after a user inline edit), run \`artifact read <artifactId> --json\` to fetch the
   latest version and reapply your changes against the new head version.
2. When referencing an Artifact in your reply, link it using:
   \`[Title](codexhost://artifact/<artifactId>)\` or \`[Title v2](codexhost://artifact/<artifactId>?v=2)\`.
3. Keep chat prose brief after creating or updating an Artifact—summarize key changes and link the
   Artifact instead of pasting the entire document into the message.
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
  return {
    path: destination,
    status: existing === null ? "installed" : "updated",
    version: ARTIFACTS_SKILL_VERSION,
    digest: CURRENT_ARTIFACTS_SKILL_DIGEST,
  };
}

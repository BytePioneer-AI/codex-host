import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { codexhostDataDirectory } from "./external-clients.js";

const UI_CARDS_SKILL_VERSION = 1;
export const UI_CARDS_SKILL_NAME = "codexhost-ui";
const UI_CARDS_SKILL_RELATIVE_PATH = path.join("skills", UI_CARDS_SKILL_NAME, "SKILL.md");

export const CODEXHOST_UI_SKILL = `---
name: codexhost-ui
version: ${UI_CARDS_SKILL_VERSION}
description: >
  Private CodexHost-only Skill for rendering in-chat visual comparison decision
  cards and offline sandboxed HTML interactive cards via \`codexhost ui\`.
---

# CodexHost UI Cards

Use this CLI only inside a CodexHost-managed session (where \`CODEXHOST_CLI_PATH\`,
\`CODEXHOST_RUNTIME_TOKEN\`, and \`CODEXHOST_THREAD_ID\` / \`CODEX_THREAD_ID\` are set).

Run commands through \`"$CODEXHOST_CLI_PATH"\` (or \`codexhost\` if on PATH):

- \`"$CODEXHOST_CLI_PATH" ui --help\`
- \`"$CODEXHOST_CLI_PATH" ui decide --file <path|-> [--wait [seconds]] [--format json|text]\`
- \`"$CODEXHOST_CLI_PATH" ui render --mode html [--title <text>] [--description <text>] [--interaction passive|blocking] [--height <px>] --file <path|-> [--wait [seconds]] [--format json|text]\`
- \`"$CODEXHOST_CLI_PATH" ui withdraw <cardId> [--reason <text>]\`

## 1. Visual Comparison Decision Card (\`ui decide\`)

Use \`decide\` to compare 2–4 concrete options with local image files or offline HTML previews.
Host ingests local image paths into managed assets automatically—never expose raw host paths to HTML.

Example JSON (\`--file -\` accepts stdin):

\`\`\`json
{
  "title": "Choose header layout",
  "description": "Compare spacing and hierarchy before applying.",
  "defaultMode": "swipe",
  "allowNote": true,
  "notePlaceholder": "Optional adjustment notes...",
  "options": [
    {
      "id": "current",
      "label": "Current",
      "role": "current",
      "summary": "Baseline compact header.",
      "then": "Keep the current header unchanged.",
      "preview": { "image": "./screenshots/before.png", "alt": "Current header" }
    },
    {
      "id": "b",
      "label": "Option B",
      "recommended": true,
      "summary": "Cleaner hierarchy with aligned action bar.",
      "then": "Apply Option B styles and update tests.",
      "preview": { "image": "./screenshots/after-b.png", "alt": "Option B header" }
    }
  ]
}
\`\`\`

Each option's \`preview\` is either \`{ "image": "<local-path>", "alt": "..." }\` (PNG/JPEG/WebP/GIF, <= 10 MiB)
or \`{ "html": "<offline-html-snippet>" }\` (<= 512 KiB UTF-8).

## 2. Offline Sandboxed HTML Card (\`ui render --mode html\`)

Render self-contained interactive HTML (\`sandbox="allow-scripts"\`, no \`allow-same-origin\`,
offline CSP: no external scripts/stylesheets/network requests; use inline CSS/JS and \`data:\` URLs).
Theme tokens (\`--dsw-*\`) are injected automatically into the document.

- \`--interaction passive\` (default): interactive display/calculator/visualizer; does not block for submission.
- \`--interaction blocking\`: waits for the user to submit structured data or dismiss.

Inside the HTML document, use \`window.codexhostUi\`:

- \`window.codexhostUi.submit(value, { summary?, state? })\` — submit structured \`value\` (optional short \`summary\` and \`state\` snapshot restored in readonly review).
- \`window.codexhostUi.dismiss(reason?)\` — dismiss/skip the card.
- \`window.codexhostUi.getInitialState()\` — read previously submitted \`state\` when reopened in readonly review.
- \`window.codexhostUi.isReadonly()\` — \`true\` when reviewing a completed card; disable editing controls when readonly.

## 3. Waiting & Asynchronous Delivery (\`--wait\`)

- By default (without \`--wait\`), card creation returns immediately with \`cardId\` and \`status: "pending"\`; end your turn and CodexHost will deliver the user's decision back to this session asynchronously.
- With \`--wait [seconds]\` (default 60s, max 180s), the CLI waits for the user's response.
- If \`--wait\` times out, the CLI exits **0** with \`status: "pending_async"\` (the card stays pending, never expired). End your turn cleanly—CodexHost will wake this session with the user's decision once submitted, without duplicate delivery.
`;

const CURRENT_UI_SKILL_DIGEST = createHash("sha256").update(CODEXHOST_UI_SKILL).digest("hex");

export type UiCardsSkillInstallStatus = "installed" | "updated" | "current";

export interface UiCardsSkillInstallResult {
  readonly path: string;
  readonly status: UiCardsSkillInstallStatus;
  readonly version: number;
  readonly digest: string;
}

export interface UiCardsSkillLocationOptions {
  readonly dataDirectory?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}

/**
 * Private Skill path under CodexHost's own data directory (`~/.codexhost/skills/codexhost-ui/SKILL.md`).
 * Never written to global `~/.agents/skills/` or `~/.claude/skills/`.
 */
export function uiCardsSkillPath(options: UiCardsSkillLocationOptions = {}): string {
  const dataDir =
    options.dataDirectory ?? codexhostDataDirectory(options.environment ?? process.env);
  return path.join(path.resolve(dataDir), UI_CARDS_SKILL_RELATIVE_PATH);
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

/** Idempotently install or refresh the CodexHost-private `codexhost-ui` Skill file. */
export async function ensureUiCardsSkill(
  options: UiCardsSkillLocationOptions = {},
): Promise<UiCardsSkillInstallResult> {
  const destination = uiCardsSkillPath(options);
  const existing = await readOptionalFile(destination);
  if (existing === CODEXHOST_UI_SKILL) {
    return {
      path: destination,
      status: "current",
      version: UI_CARDS_SKILL_VERSION,
      digest: CURRENT_UI_SKILL_DIGEST,
    };
  }
  await atomicWrite(destination, CODEXHOST_UI_SKILL);
  return {
    path: destination,
    status: existing === null ? "installed" : "updated",
    version: UI_CARDS_SKILL_VERSION,
    digest: CURRENT_UI_SKILL_DIGEST,
  };
}

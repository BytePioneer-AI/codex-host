import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import { codexhostDataDirectory } from "./external-clients.js";

export const UI_CARDS_SKILL_VERSION = 3;
export const UI_CARDS_SKILL_NAME = "codexhost-ui";
const UI_CARDS_SKILL_RELATIVE_PATH = path.join("skills", UI_CARDS_SKILL_NAME, "SKILL.md");

export const CODEXHOST_UI_SKILL = `---
name: codexhost-ui
version: ${UI_CARDS_SKILL_VERSION}
description: >
  CodexHost session skill for publishing interactive UI cards via \`codexhost ui\`:
  visual option pickers (\`ui decide\`), native declarative cards (\`--mode spec\`),
  and offline sandboxed HTML micro-apps (\`--mode html\`).
---

# CodexHost Interactive Cards (\`codexhost ui\`)

Available inside CodexHost-managed sessions where \`CODEXHOST_CLI_PATH\`,
\`CODEXHOST_RUNTIME_TOKEN\`, and \`CODEXHOST_THREAD_ID\` (or \`CODEX_THREAD_ID\`) are exported.

## Invocation Summary

Pipe payloads directly via stdin (\`--file -\`); never create scratch \`.json\`/\`.html\` files inside the workspace or run extra \`node -e\` pre-checks:

- bash / zsh: \`"$CODEXHOST_CLI_PATH" ui ... --file - <<'EOF' ... EOF\`
- PowerShell: \`@' ... '@ | & $env:CODEXHOST_CLI_PATH ui ... --file -\`

Subcommands:

- \`"$CODEXHOST_CLI_PATH" ui decide --file - [--wait [seconds]] [--room <roomId>] [--format json|text]\`
- \`"$CODEXHOST_CLI_PATH" ui render --mode spec --file - [--title <text>] [--description <text>] [--interaction passive|blocking] [--wait [seconds]] [--room <roomId>] [--format json|text]\`
- \`"$CODEXHOST_CLI_PATH" ui render --mode html --file - [--title <text>] [--description <text>] [--interaction passive|blocking] [--height <px>] [--wait [seconds]] [--room <roomId>] [--format json|text]\`

## Authoring Guidelines

- **Choose the lightest mode**: start with \`--mode spec\` for forms, sliders, live KPIs, sortable tables, and bar/line charts (renders natively with theme polarity and zero iframe overhead). Reach for \`--mode html\` only for custom Canvas, interactive SVG diagrams, or rich offline micro-apps (up to 512 KiB UTF-8).
- **Use cards only when interactivity or visual comparison adds value**: do not emit a card for routine edits, plain text choices better served by native question tools, or static pros/cons where a plain Markdown table suffices.
- **Keep each turn focused**: publish at most one card per turn unless asked for more, with one short lead-in line before and one concise next-step line after. To revise an earlier card, publish a new card alongside it instead of attempting to withdraw the previous one.

## Delivery & Waiting (\`--wait\`)

- Without \`--wait\`, the CLI returns immediately with \`cardId\` and \`status: "pending"\`; end your turn and CodexHost resumes the session once the user responds.
- With \`--wait [seconds]\` (default 60s, max 180s), the CLI blocks until submission. On timeout it exits **0** with \`status: "pending_async"\` while keeping the card active for asynchronous delivery later.

## Mode Reference

### \`ui decide\` — Visual Option Comparison (2–4 Options)

Each option supplies \`id\`, \`label\`, \`summary\`, \`then\`, optional \`role: "current"\` / \`recommended: true\`, and a \`preview\`:
- \`{ "image": "<local-path>", "alt": "..." }\` (PNG/JPEG/WebP/GIF, <= 10 MiB; ingested automatically as a managed asset)
- \`{ "html": "<offline-html>" }\` (<= 512 KiB UTF-8)

\`\`\`bash
"$CODEXHOST_CLI_PATH" ui decide --file - <<'EOF'
{
  "title": "Select navigation layout",
  "description": "Review hierarchy and spacing before applying.",
  "defaultMode": "swipe",
  "allowNote": true,
  "options": [
    {
      "id": "baseline",
      "label": "Current",
      "role": "current",
      "summary": "Existing compact toolbar.",
      "then": "Leave navigation unchanged.",
      "preview": { "image": "./shots/before.png", "alt": "Current toolbar" }
    },
    {
      "id": "split",
      "label": "Grouped Actions",
      "recommended": true,
      "summary": "Separates primary and secondary controls.",
      "then": "Apply grouped toolbar layout and update tests.",
      "preview": { "image": "./shots/after.png", "alt": "Grouped toolbar" }
    }
  ]
}
EOF
\`\`\`

### \`ui render --mode spec\` — Native Declarative Card

Declarative JSON tree with local zero-\`eval\` expressions (\`{{expr}}\` in \`text\`/\`metric\`/\`table\`, \`valueExpr\` in \`progress\`/\`chart\`, and expression strings in \`visibleWhen\`).

\`\`\`bash
"$CODEXHOST_CLI_PATH" ui render --mode spec --interaction blocking --file - <<'EOF'
{
  "title": "Worker Pool Estimator",
  "submitLabel": "Apply Pool Config",
  "initialState": { "concurrency": 8, "autoscaling": true },
  "nodes": [
    {
      "type": "grid",
      "cols": 2,
      "children": [
        { "type": "metric", "label": "Est. Throughput", "value": "{{ formatNumber(round(concurrency * (autoscaling ? 45 : 30), 0)) }} req/s", "tone": "accent" },
        { "type": "metric", "label": "Memory Budget", "value": "{{ concurrency * 256 }} MiB", "tone": "neutral" }
      ]
    },
    { "type": "slider", "stateKey": "concurrency", "label": "Workers", "min": 2, "max": 32, "step": 2 },
    { "type": "switch", "stateKey": "autoscaling", "label": "Enable burst autoscaling" },
    {
      "type": "chart",
      "chartType": "bar",
      "title": "Capacity Breakdown",
      "data": [
        { "label": "Baseline", "valueExpr": "concurrency * 30", "tone": "accent" },
        { "label": "Burst", "valueExpr": "autoscaling ? concurrency * 15 : 0", "tone": "success" }
      ]
    }
  ]
}
EOF
\`\`\`

- **Node types** (optional \`id\` and \`visibleWhen\` expression string):
  - Display & layout: \`stack\`, \`grid\` (\`cols: 1..4\`), \`section\`, \`text\` (\`body|muted|heading|code\`), \`metric\`, \`callout\` (\`info|success|warn|error\`), \`badge\`, \`divider\`, \`progress\`.
  - Inputs (bound via \`stateKey\`): \`input\`, \`textarea\`, \`number\`, \`slider\`, \`switch\`, \`select\` (\`select|segmented\`), \`choice\`, \`date\`.
  - Data views: \`table\` (\`columns\`, \`rows\`, \`searchable?\`, \`selectableStateKey?\`) and \`chart\` (\`bar|line|horizontal_bar\`, \`data\`, \`valuePrefix?\`, \`valueSuffix?\`).
- **Expressions**: literals, state keys & safe indexing (prototype properties rejected), \`+ - * / %\`, \`== != < <= > >=\`, \`&& || !\`, \`?:\`, plus pure helpers \`round\`, \`floor\`, \`ceil\`, \`abs\`, \`min\`, \`max\`, \`clamp\`, \`formatNumber\`, \`len\`.
- **Budgets**: 192 KiB payload, 120 nodes, depth 8, 96 state keys, 64 options, 16 table columns × 250 rows, 72 chart points, 384 chars/expression.

### \`ui render --mode html\` — Offline Sandboxed HTML Card

Runs inside \`sandbox="allow-scripts"\` (no \`allow-same-origin\`) with an offline CSP (inline CSS/JS and \`data:\` URLs only) and injected \`--dsw-*\` theme variables. Use \`--interaction passive\` (default) for display or \`blocking\` when awaiting user submission.

Bridge API on \`window.codexhostUi\`:
- \`window.codexhostUi.submit(value, { summary?, state? })\` — send structured output (optional \`summary\` and \`state\` snapshot for readonly review).
- \`window.codexhostUi.dismiss(reason?)\` — dismiss the card.
- \`window.codexhostUi.getInitialState()\` — read stored \`state\` during readonly replay.
- \`window.codexhostUi.isReadonly()\` — returns \`true\` once finalized; disable editing controls when readonly.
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
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * Private Skill path under CodexHost's own data directory (`~/.codexhost/skills/codexhost-ui/SKILL.md`).
 * Never written to global `~/.agents/skills/` or `~/.claude/skills/`.
 */
export function uiCardsSkillPath(options: UiCardsSkillLocationOptions = {}): string {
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
    return pathImpl.join(baseDir, "skills", UI_CARDS_SKILL_NAME, "SKILL.md");
  }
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

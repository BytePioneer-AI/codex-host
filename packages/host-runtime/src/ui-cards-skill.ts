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
  Private CodexHost-only Skill for rendering in-chat visual comparison decision
  cards, native declarative interactive cards (--mode spec), and offline
  sandboxed HTML interactive cards (--mode html) via \`codexhost ui\`.
---

# CodexHost UI Cards

Use this CLI only inside a CodexHost-managed session (where \`CODEXHOST_CLI_PATH\`,
\`CODEXHOST_RUNTIME_TOKEN\`, and \`CODEXHOST_THREAD_ID\` / \`CODEX_THREAD_ID\` are set).

Commands (invoke via \`"$CODEXHOST_CLI_PATH"\`):

- \`"$CODEXHOST_CLI_PATH" ui decide --file - [--wait [seconds]] [--room <roomId>] [--format json|text]\`
- \`"$CODEXHOST_CLI_PATH" ui render --mode spec --file - [--title <text>] [--description <text>] [--interaction passive|blocking] [--wait [seconds]] [--room <roomId>] [--format json|text]\`
- \`"$CODEXHOST_CLI_PATH" ui render --mode html --file - [--title <text>] [--description <text>] [--interaction passive|blocking] [--height <px>] [--wait [seconds]] [--room <roomId>] [--format json|text]\`

## Rules & Mode Selection

1. **Prefer \`--mode spec\` for structured UI**: calculators, parameter tuners, config forms, toggles, date pickers, searchable/sortable tables, and bar/line charts should use \`render --mode spec\` (zero iframe, native light/dark theme & mobile layout, instant local evaluation). Use \`--mode html\` only for freeform Canvas, custom interactive SVG diagrams, or complex micro-apps that spec blocks cannot express.
2. **Single-step stdin pipe; never pollute the workspace**: pipe JSON/HTML directly to stdin (\`--file -\`):
   - macOS / Linux (bash/zsh): \`"$CODEXHOST_CLI_PATH" ui ... --file - <<'EOF' ... EOF\`
   - Windows (PowerShell): \`@' ... '@ | & $env:CODEXHOST_CLI_PATH ui ... --file -\`
   Never write temporary \`.json\`/\`.html\` files into the user's repository, and never run extra \`node -e\` pre-checks (the CLI validates immediately).
3. **Size naturally to the task**: build only what the user asked for without over-engineering; for \`--mode html\`, keep simple visualizations concise while complex micro-apps may freely use up to the 512 KiB safety ceiling (no artificial line or byte cap).
4. **Respect scope boundaries**: \`codexhost-ui\` is strictly a presentation and decision container—do not force multi-option comparisons for routine small edits, never use \`spec\` to replace a Harness's native question tool for plain text single/multi-select or yes/no confirmations, and **do not emit a card for static conceptual comparisons or tech-stack pros/cons where a plain Markdown table suffices**. Use cards only when visual option comparison, live parameter tuning/calculation, interactive filtering/sorting, or interactive diagrams add real value.
5. **Natural narrative pacing**: emit at most one focused card per turn unless the user explicitly asks for multiple; lead with 1 short framing sentence before the card and close with at most 1 concise next-step sentence after—never stack back-to-back forms or repeat the card's contents in prose.
6. **Send a new card to revise—never withdraw**: when you need to revise options, add variants, or update a previous card, simply emit a new card directly. Leave earlier cards in place so the user can compare revisions side by side; never attempt to withdraw or revoke an earlier card.

## 1. Visual Comparison Decision Card (\`ui decide\`)

Compare 2–4 concrete options with local image files or offline HTML previews.
Host ingests local image paths into managed assets automatically—never expose raw host paths to HTML.

\`\`\`bash
"$CODEXHOST_CLI_PATH" ui decide --file - <<'EOF'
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
EOF
\`\`\`

Each option's \`preview\` is \`{ "image": "<local-path>", "alt": "..." }\` (PNG/JPEG/WebP/GIF, <= 10 MiB)
or \`{ "html": "<offline-html-snippet>" }\` (<= 512 KiB UTF-8).

## 2. Declarative Native Interactive Card (\`ui render --mode spec\`)

Render native React controls, live KPI metrics, tables, and pure-SVG charts with zero-eval local expressions.
CLI flags \`--title\`, \`--description\`, and \`--interaction\` (\`passive\` default, or \`blocking\`) fill or override matching JSON fields.

\`\`\`bash
"$CODEXHOST_CLI_PATH" ui render --mode spec --interaction blocking --file - <<'EOF'
{
  "title": "Cache Tier Estimator",
  "description": "Tune concurrency and warm-cache policy to compare monthly cost.",
  "submitLabel": "Apply Configuration",
  "initialState": { "qps": 120, "warmCache": true },
  "nodes": [
    {
      "type": "grid",
      "cols": 2,
      "children": [
        { "type": "metric", "label": "Monthly Cost", "value": "\${{ formatNumber(round(qps * (warmCache ? 0.42 : 0.68), 0)) }}", "tone": "accent" },
        { "type": "metric", "label": "P95 Latency", "value": "{{ warmCache ? 18 : 64 }} ms", "tone": "success" }
      ]
    },
    { "type": "slider", "stateKey": "qps", "label": "Peak QPS", "min": 20, "max": 500, "step": 20, "unit": "req/s", "presets": [{ "label": "100", "value": 100 }, { "label": "300", "value": 300 }] },
    { "type": "switch", "stateKey": "warmCache", "label": "Enable warm cache (-38% cost)" },
    {
      "type": "chart",
      "chartType": "bar",
      "title": "Cost Breakdown ($/mo)",
      "valuePrefix": "$",
      "data": [
        { "label": "Compute", "valueExpr": "round(qps * 0.30, 0)", "tone": "accent" },
        { "label": "Cache", "valueExpr": "warmCache ? round(qps * 0.12, 0) : 0", "tone": "success" },
        { "label": "Origin DB", "valueExpr": "warmCache ? 0 : round(qps * 0.38, 0)", "tone": "warn" }
      ]
    },
    {
      "type": "table",
      "searchable": true,
      "columns": [
        { "key": "tier", "label": "Tier" },
        { "key": "est", "label": "Est. $/mo", "align": "right" }
      ],
      "rows": [
        { "tier": "Warm Cache", "est": "\${{ formatNumber(round(qps * 0.42, 0)) }}" },
        { "tier": "Direct Origin", "est": "\${{ formatNumber(round(qps * 0.68, 0)) }}" }
      ]
    }
  ]
}
EOF
\`\`\`

**Supported nodes** (all accept optional \`id\` and \`visibleWhen\`: \`{ key, eq?, neq?, truthy?, in? }\` or expression string):
- **Layout & display**: \`stack\` (\`direction\`, \`gap\`, \`align\`, \`justify\`, \`children\`), \`grid\` (\`cols: 1..4\`, \`gap\`, \`children\`), \`section\` (\`title\`, \`description\`, \`defaultOpen\`, \`children\`), \`text\` (\`content\`, \`variant: "body"|"muted"|"heading"|"code"\`), \`metric\` (\`label\`, \`value\`, \`delta\`, \`tone\`, \`caption\`), \`callout\` (\`title\`, \`content\`, \`tone: "info"|"success"|"warn"|"error"\`), \`badge\` (\`label\`, \`tone\`), \`divider\` (\`label?\`), \`progress\` (\`label?\`, \`value\`/\`valueExpr\`, \`max?\`, \`tone?\`, \`caption?\`).
- **Form controls** (bind \`stateKey\`, support \`label\`, \`description?\`, \`required?\`, \`disabled?\`): \`input\`, \`textarea\`, \`number\` (\`min?\`, \`max?\`, \`step?\`, \`unit?\`), \`slider\` (\`min\`, \`max\`, \`step?\`, \`unit?\`, \`presets?\`), \`switch\`, \`select\` (\`options\`, \`display: "select"|"segmented"\`), \`choice\` (\`multiple?\`, \`options\`), \`date\` (\`min?\`, \`max?\`, \`placeholder?\`).
- **Data visualization**: \`table\` (\`columns\`, \`rows\`, \`searchable?\`, \`selectableStateKey?\`, \`emptyText?\`), \`chart\` (\`chartType: "bar"|"line"|"horizontal_bar"\`, \`title?\`, \`data: [{ label, value|valueExpr, tone? }]\`, \`valuePrefix?\`, \`valueSuffix?\`, \`height?\`).

**Safe expressions** (\`{{expr}}\` in \`text\`/\`metric\`/\`table\`, \`valueExpr\` in \`progress\`/\`chart\`, or \`visibleWhen\`):
- Literals, own state keys (prototype keys rejected), \`+ - * / %\`, \`== != < <= > >=\`, \`&& || !\`, \`?:\`, parentheses.
- Whitelisted pure functions: \`round(x, d?)\`, \`floor(x)\`, \`ceil(x)\`, \`abs(x)\`, \`min(...)\`, \`max(...)\`, \`clamp(x, lo, hi)\`, \`formatNumber(x, d?)\`, \`len(x)\`.
- Limits: 128 KiB payload, 100 nodes, depth 6, 64 state keys, 50 options, 12 table columns, 200 rows, 60 chart points, 256 chars/expression.

## 3. Offline Sandboxed HTML Card (\`ui render --mode html\`)

Render self-contained interactive HTML (\`sandbox="allow-scripts"\`, no \`allow-same-origin\`,
offline CSP: no external scripts/stylesheets/network requests; use inline CSS/JS and \`data:\` URLs).
Theme tokens (\`--dsw-*\`) are injected automatically into the document.

- \`--interaction passive\` (default): interactive display/visualizer; does not block for submission.
- \`--interaction blocking\`: waits for the user to submit structured data or dismiss.

Inside the HTML document, use \`window.codexhostUi\`:

- \`window.codexhostUi.submit(value, { summary?, state? })\` — submit structured \`value\` (optional short \`summary\` and \`state\` snapshot restored in readonly review).
- \`window.codexhostUi.dismiss(reason?)\` — dismiss/ignore the card.
- \`window.codexhostUi.getInitialState()\` — read previously submitted \`state\` when reopened in readonly review.
- \`window.codexhostUi.isReadonly()\` — \`true\` when reviewing a completed card; disable editing controls when readonly.

## 4. Waiting & Asynchronous Delivery (\`--wait\`)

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

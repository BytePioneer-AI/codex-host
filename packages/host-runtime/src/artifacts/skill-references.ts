const DIAGRAMS_REFERENCE = `# Diagram Artifacts (\`--kind diagram\`)

Use this guide when creating or revising standalone Mermaid, SVG, or Excalidraw whiteboard artifacts.

## Format Selection & Entry

- **Mermaid (\`diagram.mmd\`)**: default entry for flowcharts, sequence, state, ER, and architecture diagrams.
- **Pure SVG (\`diagram.svg\`)**: self-contained vector graphics with inline styles only — no \`<script>\`, no external fonts, no remote image/CSS URLs. Pass \`--entry diagram.svg\` when reading from stdin (\`--file *.svg\` infers it automatically).
- **Excalidraw (\`*.excalidraw\`)**: editable collaborative whiteboards and architecture canvases (\`--file *.excalidraw\` infers \`--kind diagram\` and entry filename automatically).

## Excalidraw Whiteboard Rules (\`*.excalidraw\`)

### Standard v2 Envelope

Always emit valid Excalidraw v2 JSON:

\`\`\`json
{
  "type": "excalidraw",
  "version": 2,
  "source": "codexhost-artifacts",
  "elements": [],
  "appState": { "viewBackgroundColor": "#ffffff", "gridSize": null },
  "files": {}
}
\`\`\`

### Clean Modern Visual Defaults

- Prefer \`fontFamily: 2\` (sans-serif) and \`roughness: 0\` or \`1\` unless the user asks for hand-drawn sketch styling.
- Pair soft light fills (e.g. \`#e7f5ff\`, \`#ebfbee\`, \`#fff4e6\`, \`#f3f0ff\`) with crisp strokes and high-contrast text (\`#1e1e1e\`).
- Size containers generously for their labels (\`width\` / \`height\` with comfortable padding) and leave clear gutters between nodes so shapes, labels, and connectors never collide or clip.

### Complete Bidirectional Bindings

- Give every element a unique \`id\` (plus standard geometry fields: \`x\`, \`y\`, \`width\`, \`height\`, \`angle\`, \`strokeColor\`, \`backgroundColor\`, \`fillStyle\`, \`strokeWidth\`, \`roughness\`, \`opacity\`, \`seed\`, \`version\`, \`versionNonce\`, \`isDeleted: false\`).
- **Labeled shapes**: set \`containerId: "<shapeId>"\` on the \`text\` element **and** include \`{ "id": "<textId>", "type": "text" }\` in the shape's \`boundElements\`.
- **Connected arrows**: set \`startBinding\` / \`endBinding\` (\`{ "elementId": "<shapeId>", "focus": 0, "gap": 4 }\`) on the \`arrow\` element, include \`{ "id": "<arrowId>", "type": "arrow" }\` in both endpoints' \`boundElements\`, and place \`x\`/\`y\` and \`points\` right at the connected edges.

### Revising User-Edited Whiteboards

Before updating an existing \`.excalidraw\` artifact, run \`"$CODEXHOST_CLI_PATH" artifact read <artifactId> --json\` to inspect the latest head version. Preserve untouched user elements, IDs, \`appState\`, \`files\`, and any extra Excalidraw fields rather than regenerating the canvas from scratch.
`;

const WEB_OFFLINE_REFERENCE = `# Offline Web Artifacts (\`--kind web\`)

Use this guide when creating or revising offline HTML or React JSX/TSX artifacts.

## Sandbox Constraints (\`about:srcdoc\`)

- Rendered in an opaque-origin \`about:srcdoc\` iframe (\`origin === "null"\`, no \`allow-same-origin\`) with **\`connect-src 'none'\`**.
- All network calls (\`fetch\`, \`XHR\`, \`WebSocket\`, external CDNs such as Tailwind CDN / esm.sh / unpkg, remote fonts, remote images) are blocked.
- Keep UI, tab, route, and slide state in JS memory — never rely on \`localStorage\`, \`sessionStorage\`, \`document.cookie\`, or \`history.pushState\`/\`replaceState\`.
- Guard optional browser APIs (\`requestFullscreen()\`, \`window.print()\`, clipboard) with \`try/catch\` or \`.catch()\`.
- Never depend on \`window.codexhostUi\` — that bridge exists only for in-chat \`codexhost-ui\` cards.

## React 19 JSX / TSX Artifacts

- Supports single-file or multi-file React components (\`App.tsx\` / \`App.jsx\`; passing \`--file *.tsx|*.jsx\` auto-infers \`--kind web\` and entry filename) and HTML with inline \`<script type="text/jsx|text/tsx|text/babel">\`.
- Import from \`"react"\` (e.g. \`import React, { useState, useMemo } from "react"\`), export the root component via \`export default function App()\` (or \`export function App()\`), and split local modules with relative imports (\`./Card.tsx\`, \`./data.ts\`, \`./data.json\`, \`./styles.css\`).
- The runtime bundles offline React 19, wraps rendering in an \`ErrorBoundary\`, and automatically inherits host \`--dsw-*\` light/dark theme tokens (\`html[data-theme="dark"]\`). Never import external npm packages.

## Classic Static HTML Bundling

- Bundle every script, stylesheet, image, and dataset inside the artifact using relative paths (\`./app.js\`, \`./styles.css\`, \`./assets/chart.png\`, \`./data.json\`) via \`--files-dir <dir>\` or repeated \`--file relPath=localPath\`, or inline them directly so exports and shared links work offline.
`;

const COMMENTS_AND_REVISIONS_REFERENCE = `# Comments, Concurrency & Revisions

Use this guide when addressing \`<artifact-annotations>\` user comments, resolving \`ARTIFACT_VERSION_CONFLICT\`, or restoring an earlier version.

## Addressing \`<artifact-annotations>\` User Comments

1. User messages with inline annotations include an \`<artifact-annotations>\` JSON block. Unsent user drafts are private and never visible to the CLI.
2. Inspect open sent comments (and latest content if needed):
   - \`"$CODEXHOST_CLI_PATH" artifact comments <artifactId> list [--all] [--json]\`
   - \`"$CODEXHOST_CLI_PATH" artifact read <artifactId> --json\`
3. Apply all requested edits in **one atomic** \`artifact update\` against the current \`--base-version <N>\` (using \`--patch-file\`/\`--old\`/\`--new\`, \`--patches-stdin\`, or \`--file\`).
4. Reply to each addressed comment and mark it resolved:
   - \`"$CODEXHOST_CLI_PATH" artifact comments reply <commentId> --text "<reply>" --json\`
   - \`"$CODEXHOST_CLI_PATH" artifact comments resolve <commentId> --json\`

## Version Conflicts & Rollback

- **\`ARTIFACT_VERSION_CONFLICT\`**: every \`artifact update\` uses optimistic locking via \`--base-version <N>\`. If an inline user edit or workspace sync advanced head, run \`"$CODEXHOST_CLI_PATH" artifact read <artifactId> --json\` to fetch the latest head version and reapply your changes against it.
- **Inspect history & restore**: list versions with \`"$CODEXHOST_CLI_PATH" artifact versions <artifactId> --json\`, then restore append-only (creating a new head version) via:
  \`"$CODEXHOST_CLI_PATH" artifact restore <artifactId> --version <targetN> --base-version <headN> [--note "<note>"] [--json]\`
`;

export const CODEXHOST_ARTIFACTS_SKILL_REFERENCES: Readonly<Record<string, string>> = Object.freeze(
  {
    "references/diagrams.md": DIAGRAMS_REFERENCE,
    "references/web-offline.md": WEB_OFFLINE_REFERENCE,
    "references/comments-and-revisions.md": COMMENTS_AND_REVISIONS_REFERENCE,
  },
);

export const PREVIOUS_MANAGED_REFERENCE_DIGESTS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    "references/diagrams.md": [],
    "references/web-offline.md": [],
    "references/comments-and-revisions.md": [],
  });

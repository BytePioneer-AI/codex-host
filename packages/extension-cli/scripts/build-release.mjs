#!/usr/bin/env node
// Builds a single-file ESM CLI bundle for the npm platform package (`app/extension-cli.mjs`).
// Sources are plain ESM so unit tests can import them directly without bundling.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputIndex = process.argv.indexOf("--output");
const output = outputIndex >= 0
  ? path.resolve(process.argv[outputIndex + 1])
  : path.join(packageRoot, "dist", "extension-cli.mjs");

const sources = [
  "src/core.mjs",
  "src/read.mjs",
  "src/mutate.mjs",
  "src/index.mjs",
  "src/cli.mjs",
];

const builtinImports = [
  'import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";',
  'import { homedir } from "node:os";',
  'import path from "node:path";',
  'import { createInterface } from "node:readline/promises";',
].join("\n");

let bundle = `#!/usr/bin/env node\n${builtinImports}\n`;
for (const relative of sources) {
  const text = readFileSync(path.join(packageRoot, relative), "utf8");
  const body = text
    .replace(/^#![^\r\n]*(?:\r?\n|$)/, "")
    .replace(/^\s*import[\s\S]*?from\s+"[^"]+";\s*$/gm, "")
    .replace(/^\s*const\s+\{[^}]*\}\s*=\s*await\s+import\([^)]*\);\s*$/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?(?:function|class|const|let)\b)/gm, "");
  bundle += `\n// --- ${relative} ---\n${body.trim()}\n`;
}

mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(output, bundle, "utf8");

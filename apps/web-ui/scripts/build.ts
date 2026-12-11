/**
 * Build the unified CodexHost Web UI bundle directly from workspace ESM sources.
 *
 * All built-in client plugins compile inside `apps/web`'s single Vite/Rolldown
 * module graph with whole-program deduplication, tree-shaking, lazy secondary
 * chunks, active-language locale chunks, SHA-256 SRI integrity manifests, and
 * build-time `.br` (quality 11) / `.gz` (level 9) pre-compression.
 *
 * `@deepseek-ai/dsh-client-modules` is still built into `lib/client.js` as the
 * lightweight bootstrap carrier used only when external third-party DSH plugins
 * are installed.
 *
 * `--watch` runs Vite's unified watcher across all built-in plugin sources and
 * the shell so edits rebuild live without 43 separate tsdown watchers.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, globSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { build as buildShell } from "vite";
import { build as buildTsdown } from "tsdown";
import type { TsdownBundle, UserConfig } from "tsdown";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSION_THRESHOLD = 1024;
const COMPRESSIBLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".svg",
  ".json",
  ".webmanifest",
]);

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    watch: { type: "boolean", default: false },
    output: { type: "string" },
    "legacy-plugins": { type: "boolean", default: false },
  },
});
const watch = values.watch;
const output = values.output === undefined ? root : resolve(values.output);
const distDir = resolve(output, "apps/web/dist");
const { plugins } = JSON.parse(readFileSync(resolve(root, "import-manifest.json"), "utf8")) as {
  plugins: string[];
};
process.env.DSH_CLIENT_TITLE = "CodexHost";

const directories = new Map<string, string>();
for (const file of globSync("packages/*/*/package.json", { cwd: root })) {
  const manifest = JSON.parse(readFileSync(resolve(root, file), "utf8")) as { name: string };
  directories.set(manifest.name, resolve(root, file, ".."));
}

const tsdownTargets = values["legacy-plugins"] ? plugins : ["@deepseek-ai/dsh-client-modules"];

const bundles: TsdownBundle[] = [];
if (!watch || values["legacy-plugins"]) {
  if (watch) process.stdin.setMaxListeners(tsdownTargets.length + 10);
  let completed = 0;
  for (const name of tsdownTargets) {
    const directory = directories.get(name);
    if (directory === undefined) throw new Error(`Missing browser plugin ${name}`);
    const config = (await import(pathToFileURL(resolve(directory, "tsdown.config.ts")).href)) as {
      default: (options: object) => UserConfig[];
    };
    const browser = config
      .default({})
      .filter((item) => item.platform === "browser" && item.format === "cjs");
    if (browser.length !== 1) throw new Error(`Expected one browser build for ${name}`);
    bundles.push(
      ...(await buildTsdown({
        ...browser[0],
        cwd: directory,
        config: false,
        outDir: resolve(output, relative(root, directory), "lib"),
        minify: true,
        ...(values.output === undefined ? {} : { sourcemap: false }),
        watch,
        logLevel: watch ? "warn" : "info",
      })),
    );
    completed++;
    if (!watch)
      console.log(`codexhost web: runtime bootstrap ${completed}/${tsdownTargets.length}`);
  }
}

/** Update `dist/asset-integrity.json` with `codexhost-settings.js` after copying it in. */
function appendSettingsIntegrity(targetDist: string): void {
  const settingsPath = join(targetDist, "codexhost-settings.js");
  const manifestPath = join(targetDist, "asset-integrity.json");
  if (!existsSync(settingsPath) || !existsSync(manifestPath)) return;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, string>;
  const digest = createHash("sha256").update(readFileSync(settingsPath)).digest("base64");
  manifest["/codexhost-settings.js"] = `sha256-${digest}`;
  const sorted = Object.fromEntries(
    Object.entries(manifest).sort(([left], [right]) => left.localeCompare(right)),
  );
  writeFileSync(manifestPath, `${JSON.stringify(sorted, null, 2)}\n`);
}

/** Pre-compress eligible static assets into sibling `.br` (q11) and `.gz` (level 9) files. */
async function precompressDistAssets(targetDist: string): Promise<number> {
  const candidates = globSync("**/*", { cwd: targetDist })
    .map((rel) => rel.replaceAll("\\", "/"))
    .filter((rel) => {
      if (rel.endsWith(".map") || rel.endsWith(".br") || rel.endsWith(".gz")) return false;
      const ext = extname(rel).toLowerCase();
      if (!COMPRESSIBLE_EXTENSIONS.has(ext)) return false;
      const full = join(targetDist, rel);
      const stat = statSync(full);
      return stat.isFile() && stat.size >= COMPRESSION_THRESHOLD;
    })
    .sort();

  const concurrency = Math.max(2, Math.min(availableParallelism(), 8));
  let cursor = 0;
  let count = 0;

  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const rel = candidates[cursor++]!;
      const full = join(targetDist, rel);
      const body = await readFile(full);
      const [br, gz] = await Promise.all([
        brotliAsync(body, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.byteLength,
          },
        }),
        gzipAsync(body, { level: 9 }),
      ]);
      await Promise.all([writeFile(`${full}.br`, br), writeFile(`${full}.gz`, gz)]);
      count++;
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  return count;
}

const settingsPage = resolve(root, "../../packages/renderer-extension/dist/web-settings.js");
const settingsTarget = resolve(distDir, "codexhost-settings.js");

if (!watch) {
  console.log("codexhost web: building unified browser bundle");
  await buildShell({
    root: resolve(root, "apps/web"),
    build: {
      outDir: distDir,
      ...(values.output === undefined ? {} : { sourcemap: false }),
    },
  });
  if (existsSync(settingsPage)) {
    copyFileSync(settingsPage, settingsTarget);
    appendSettingsIntegrity(distDir);
  }
  const compressedCount = await precompressDistAssets(distDir);
  console.log(
    `codexhost web: pre-compressed ${String(compressedCount)} static asset(s) (.br + .gz)`,
  );
} else {
  const shell = await buildShell({
    root: resolve(root, "apps/web"),
    logLevel: "warn",
    build: { outDir: distDir, watch: {}, emptyOutDir: false },
  });
  if (existsSync(settingsPage)) copyFileSync(settingsPage, settingsTarget);
  console.log("codexhost web: watching unified browser bundle");
  const stop = async (): Promise<void> => {
    if ("close" in shell) await shell.close();
    for (const bundle of bundles) await bundle[Symbol.asyncDispose]();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

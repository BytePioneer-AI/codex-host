#!/usr/bin/env node
/**
 * Export missing/all i18n keys into chunked JSON manifests with glossary context,
 * and import translated manifests back into per-module `<dir>/<locale>.json` files
 * before normalizing keys and `@i18n-loaders-start` blocks via `checkI18n`.
 *
 * Usage:
 *   node tools/i18n-sync.mjs export --locale ja --out /tmp/i18n-ja [--chunk-size 250] [--all]
 *   node tools/i18n-sync.mjs import --locale ja /tmp/i18n-ja [--overwrite]
 */
import {
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkI18n, extractPlaceholders } from "./check-i18n.mjs";

const LOADER_BLOCK_RE =
  /\/\/ @i18n-loaders-start dir="([^"]+)" export="([^"]+)"\n[\s\S]*?\/\/ @i18n-loaders-end/gu;
const BCP47_TAG_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;
const DEFAULT_SCAN_BASE = "apps/web-ui/packages/client";
const DEFAULT_CHUNK_SIZE = 250;

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readJsonObject(absPath, label) {
  const raw = readFileSync(absPath, "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return parsed;
}

/**
 * Discover all unique locale JSON directories wired via `@i18n-loaders-start`
 * blocks under `scanBase`.
 * @param {string} rootDir
 * @param {string} [scanBase]
 * @returns {{ absDir: string, relDir: string }[]}
 */
export function discoverLocaleDirs(rootDir, scanBase = DEFAULT_SCAN_BASE) {
  const absScanBase = path.resolve(rootDir, scanBase);
  if (!existsSync(absScanBase)) {
    throw new Error(`Scan root not found: ${scanBase}`);
  }

  const tsFiles = globSync("**/*.ts", {
    cwd: absScanBase,
    exclude: (name) => name === "node_modules" || name === "dist" || name === "lib",
  })
    .map((rel) => path.join(absScanBase, rel))
    .sort(compareStrings);

  const byRelDir = new Map();
  for (const tsFile of tsFiles) {
    const content = readFileSync(tsFile, "utf8");
    if (!content.includes("@i18n-loaders-start")) continue;
    for (const match of content.matchAll(LOADER_BLOCK_RE)) {
      const relLoaderDir = match[1];
      const absDir = path.resolve(path.dirname(tsFile), relLoaderDir);
      const relDir = path.relative(rootDir, absDir).replaceAll("\\", "/");
      if (!byRelDir.has(relDir)) {
        byRelDir.set(relDir, { absDir, relDir });
      }
    }
  }

  return [...byRelDir.values()].sort((a, b) => compareStrings(a.relDir, b.relDir));
}

/**
 * Load a compact glossary summary for `locale` from `tools/i18n-glossary.json`
 * if present in `rootDir`.
 * @param {string} rootDir
 * @param {string} locale
 */
export function loadGlossarySummary(rootDir, locale) {
  const glossaryPath = path.join(rootDir, "tools/i18n-glossary.json");
  if (!existsSync(glossaryPath)) {
    return null;
  }
  const glossary = readJsonObject(glossaryPath, "tools/i18n-glossary.json");
  const guidelines = glossary.localeGuidelines ?? {};
  return {
    preserveTerms: Array.isArray(glossary.preserveTerms) ? glossary.preserveTerms : [],
    guideline: typeof guidelines[locale] === "string" ? guidelines[locale] : null,
    specialKeys: glossary.specialKeys ?? {},
  };
}

function validateTargetLocale(locale) {
  if (typeof locale !== "string" || !BCP47_TAG_RE.test(locale)) {
    throw new Error(`Invalid BCP-47 locale id: "${String(locale)}"`);
  }
  if (locale === "en") {
    throw new Error(
      'Locale "en" is the structural source of truth and cannot be exported/imported',
    );
  }
}

/**
 * Export missing keys (or all keys with `all: true`) for `locale` into chunked JSON files.
 * @param {{
 *   rootDir: string,
 *   locale: string,
 *   outDir: string,
 *   chunkSize?: number,
 *   all?: boolean,
 *   scanBase?: string,
 * }} options
 */
export function exportLocaleChunks(options) {
  const {
    rootDir,
    locale,
    outDir,
    chunkSize = DEFAULT_CHUNK_SIZE,
    all = false,
    scanBase = DEFAULT_SCAN_BASE,
  } = options;

  validateTargetLocale(locale);
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`chunkSize must be a positive integer, received ${String(chunkSize)}`);
  }

  const dirs = discoverLocaleDirs(rootDir, scanBase);
  const entries = [];

  for (const { absDir, relDir } of dirs) {
    const enPath = path.join(absDir, "en.json");
    if (!existsSync(enPath)) {
      throw new Error(`Missing source dictionary ${relDir}/en.json`);
    }
    const enDict = readJsonObject(enPath, `${relDir}/en.json`);
    const zhPath = path.join(absDir, "zh.json");
    const zhDict = existsSync(zhPath) ? readJsonObject(zhPath, `${relDir}/zh.json`) : {};
    const targetPath = path.join(absDir, `${locale}.json`);
    const targetDict = existsSync(targetPath)
      ? readJsonObject(targetPath, `${relDir}/${locale}.json`)
      : {};

    for (const key of Object.keys(enDict).sort(compareStrings)) {
      if (!all && Object.hasOwn(targetDict, key)) continue;
      entries.push({
        dir: relDir,
        key,
        en: String(enDict[key]),
        zh: Object.hasOwn(zhDict, key) ? String(zhDict[key]) : "",
      });
    }
  }

  const absOutDir = path.resolve(rootDir, outDir);
  mkdirSync(absOutDir, { recursive: true });

  const glossary = loadGlossarySummary(rootDir, locale);
  const files = [];
  const totalEntries = entries.length;
  const totalChunks = totalEntries === 0 ? 0 : Math.ceil(totalEntries / chunkSize);
  const padWidth = Math.max(3, String(totalChunks).length);

  for (let i = 0; i < totalChunks; i += 1) {
    const slice = entries.slice(i * chunkSize, (i + 1) * chunkSize);
    const fileName = `chunk-${String(i + 1).padStart(padWidth, "0")}.json`;
    const filePath = path.join(absOutDir, fileName);
    const payload = {
      locale,
      chunkIndex: i + 1,
      totalChunks,
      totalEntries,
      ...(glossary ? { glossary } : {}),
      entries: slice,
    };
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    files.push(filePath);
  }

  return {
    locale,
    totalDirs: dirs.length,
    totalEntries,
    chunkCount: totalChunks,
    outDir: absOutDir,
    files,
  };
}

function collectJsonInputFiles(rootDir, inputs) {
  const files = [];
  const visit = (absTarget) => {
    if (!existsSync(absTarget)) {
      throw new Error(`Input path does not exist: ${absTarget}`);
    }
    const stat = statSync(absTarget);
    if (stat.isDirectory()) {
      const children = readdirSync(absTarget).sort(compareStrings);
      for (const child of children) {
        visit(path.join(absTarget, child));
      }
      return;
    }
    if (stat.isFile() && absTarget.endsWith(".json")) {
      files.push(absTarget);
    }
  };

  for (const input of inputs) {
    visit(path.resolve(rootDir, input));
  }
  return [...new Set(files)].sort(compareStrings);
}

function extractEntryTranslation(entry) {
  if (typeof entry.translation === "string") return entry.translation;
  if (typeof entry.value === "string") return entry.value;
  if (typeof entry.target === "string") return entry.target;
  return null;
}

/**
 * Import translated JSON chunk files or directories into `<dir>/<locale>.json`
 * and run `checkI18n(rootDir, { fix: true })`.
 * @param {{
 *   rootDir: string,
 *   locale: string,
 *   inputs: string[],
 *   overwrite?: boolean,
 *   scanBase?: string,
 *   fix?: boolean,
 * }} options
 */
export function importLocaleChunks(options) {
  const {
    rootDir,
    locale,
    inputs,
    overwrite = false,
    scanBase = DEFAULT_SCAN_BASE,
    fix = true,
  } = options;

  validateTargetLocale(locale);
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("At least one input file or directory is required");
  }

  const inputFiles = collectJsonInputFiles(rootDir, inputs);
  if (inputFiles.length === 0) {
    throw new Error("No .json files found in import inputs");
  }

  const discoveredDirs = new Map(
    discoverLocaleDirs(rootDir, scanBase).map((item) => [item.relDir, item.absDir]),
  );

  const errors = [];
  const dirCache = new Map();
  const staged = new Map(); // `${relDir}\0${key}` -> { relDir, key, translation }

  const getDicts = (relDir) => {
    if (dirCache.has(relDir)) return dirCache.get(relDir);
    const absDir = discoveredDirs.get(relDir);
    if (!absDir) return null;
    const enPath = path.join(absDir, "en.json");
    if (!existsSync(enPath)) return null;
    const enDict = readJsonObject(enPath, `${relDir}/en.json`);
    const zhPath = path.join(absDir, "zh.json");
    const zhDict = existsSync(zhPath) ? readJsonObject(zhPath, `${relDir}/zh.json`) : {};
    const entry = { absDir, enDict, zhDict };
    dirCache.set(relDir, entry);
    return entry;
  };

  for (const filePath of inputFiles) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
      errors.push(
        `${filePath}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }

    let items;
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (typeof parsed === "object" && parsed !== null) {
      if (parsed.locale !== undefined && parsed.locale !== locale) {
        errors.push(
          `${filePath}: chunk locale "${String(parsed.locale)}" does not match --locale "${locale}"`,
        );
        continue;
      }
      if (Array.isArray(parsed.entries)) {
        items = parsed.entries;
      } else if (Array.isArray(parsed.items)) {
        items = parsed.items;
      } else {
        errors.push(`${filePath}: expected an "entries" array`);
        continue;
      }
    } else {
      errors.push(`${filePath}: root JSON value must be an object or array`);
      continue;
    }

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        errors.push(`${filePath}[${idx}]: entry must be an object`);
        continue;
      }
      const relDir = typeof item.dir === "string" ? item.dir.replaceAll("\\", "/") : "";
      const key = typeof item.key === "string" ? item.key : "";
      if (!relDir || !key) {
        errors.push(`${filePath}[${idx}]: entry must include string "dir" and "key"`);
        continue;
      }
      const translation = extractEntryTranslation(item);
      if (translation === null) {
        errors.push(`${filePath}[${idx}] (${relDir} :: ${key}): missing string "translation"`);
        continue;
      }

      const dicts = getDicts(relDir);
      if (!dicts) {
        errors.push(`${filePath}[${idx}]: unknown locale directory "${relDir}"`);
        continue;
      }
      if (!Object.hasOwn(dicts.enDict, key)) {
        errors.push(`${filePath}[${idx}]: unknown key "${key}" in ${relDir}/en.json`);
        continue;
      }

      const enValue = String(dicts.enDict[key]);
      if (enValue.trim() !== "" && translation.trim() === "") {
        errors.push(
          `${filePath}[${idx}] (${relDir} :: ${key}): empty translation for non-empty source`,
        );
        continue;
      }

      const allowed = new Set([
        ...extractPlaceholders(enValue),
        ...(Object.hasOwn(dicts.zhDict, key) ? extractPlaceholders(String(dicts.zhDict[key])) : []),
      ]);
      const unknownPh = extractPlaceholders(translation).filter((ph) => !allowed.has(ph));
      if (unknownPh.length > 0) {
        errors.push(
          `${filePath}[${idx}] (${relDir} :: ${key}): placeholder mismatch (unknown=[${unknownPh.join(",")}], allowed=[${[...allowed].sort(compareStrings).join(",")}])`,
        );
        continue;
      }

      const stagedKey = `${relDir}\0${key}`;
      const existingStage = staged.get(stagedKey);
      if (existingStage && existingStage.translation !== translation) {
        errors.push(
          `${filePath}[${idx}] (${relDir} :: ${key}): conflicting duplicate translation in batch`,
        );
        continue;
      }
      staged.set(stagedKey, { relDir, key, translation });
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      appliedCount: 0,
      skippedCount: 0,
      updatedDirs: [],
      fixedFiles: [],
      coverage: new Map(),
    };
  }

  const entriesByDir = new Map();
  for (const item of staged.values()) {
    let list = entriesByDir.get(item.relDir);
    if (!list) {
      list = [];
      entriesByDir.set(item.relDir, list);
    }
    list.push(item);
  }

  let appliedCount = 0;
  let skippedCount = 0;
  const updatedDirs = [];

  for (const relDir of [...entriesByDir.keys()].sort(compareStrings)) {
    const absDir = discoveredDirs.get(relDir);
    const targetPath = path.join(absDir, `${locale}.json`);
    const current = existsSync(targetPath)
      ? readJsonObject(targetPath, `${relDir}/${locale}.json`)
      : {};
    let dirChanged = false;

    for (const { key, translation } of entriesByDir.get(relDir)) {
      if (!overwrite && Object.hasOwn(current, key)) {
        skippedCount += 1;
        continue;
      }
      if (current[key] !== translation || !Object.hasOwn(current, key)) {
        current[key] = translation;
        dirChanged = true;
      }
      appliedCount += 1;
    }

    if (dirChanged || !existsSync(targetPath)) {
      const sorted = {};
      for (const k of Object.keys(current).sort(compareStrings)) {
        sorted[k] = current[k];
      }
      writeFileSync(targetPath, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
      updatedDirs.push(relDir);
    }
  }

  const checkResult = fix
    ? checkI18n(rootDir, { fix: true, scanBase })
    : checkI18n(rootDir, { fix: false, scanBase });

  return {
    ok: checkResult.ok,
    errors: checkResult.errors,
    appliedCount,
    skippedCount,
    updatedDirs,
    fixedFiles: checkResult.fixedFiles,
    coverage: checkResult.coverage,
  };
}

function printUsage() {
  console.error(
    [
      "Usage:",
      "  node tools/i18n-sync.mjs export --locale <id> --out <dir> [--chunk-size <n>] [--all]",
      "  node tools/i18n-sync.mjs import --locale <id> <file-or-dir>... [--overwrite]",
    ].join("\n"),
  );
}

const isCli =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const [subcommand, ...rest] = process.argv.slice(2);
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  if (subcommand === "export") {
    const { values } = parseArgs({
      args: rest,
      options: {
        locale: { type: "string" },
        out: { type: "string" },
        "chunk-size": { type: "string" },
        all: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    if (!values.locale || !values.out) {
      printUsage();
      process.exit(1);
    }
    const chunkSize =
      values["chunk-size"] !== undefined ? Number(values["chunk-size"]) : DEFAULT_CHUNK_SIZE;
    const result = exportLocaleChunks({
      rootDir,
      locale: values.locale,
      outDir: values.out,
      chunkSize,
      all: values.all,
    });
    console.log(
      `i18n-sync export: locale=${result.locale}, dirs=${result.totalDirs}, entries=${result.totalEntries}, chunks=${result.chunkCount}, out=${result.outDir}`,
    );
  } else if (subcommand === "import") {
    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        locale: { type: "string" },
        overwrite: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    if (!values.locale || positionals.length === 0) {
      printUsage();
      process.exit(1);
    }
    const result = importLocaleChunks({
      rootDir,
      locale: values.locale,
      inputs: positionals,
      overwrite: values.overwrite,
    });
    if (!result.ok) {
      console.error(`i18n-sync import: found ${result.errors.length} error(s):`);
      for (const err of result.errors) console.error(`  ✗ ${err}`);
      process.exit(1);
    }
    console.log(
      `i18n-sync import: locale=${values.locale}, applied=${result.appliedCount}, skipped=${result.skippedCount}, updatedDirs=${result.updatedDirs.length}, syncedFiles=${result.fixedFiles.length}`,
    );
  } else {
    printUsage();
    process.exit(1);
  }
}

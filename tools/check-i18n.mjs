#!/usr/bin/env node
/**
 * Validate and synchronize per-language flat JSON locale dictionaries and
 * builder-agnostic loader blocks across `apps/web-ui/packages/client`.
 *
 * Usage:
 *   node tools/check-i18n.mjs           # validate (CI / pre-commit)
 *   node tools/check-i18n.mjs --fix     # auto-sort JSON keys & sync loader blocks
 */
import { existsSync, globSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOADER_BLOCK_RE =
  /\/\/ @i18n-loaders-start dir="([^"]+)" export="([^"]+)"\n[\s\S]*?\/\/ @i18n-loaders-end/gu;
const BCP47_TAG_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u;

/** Extract unique `{param}` placeholder names sorted alphabetically. */
export function extractPlaceholders(value) {
  return [...new Set([...value.matchAll(/\{(\w+)\}/gu)].map((match) => match[1]))].sort();
}

/**
 * Scan raw JSON text for duplicate top-level object property names, which
 * `JSON.parse` silently overwrites.
 */
export function findDuplicateTopLevelKeys(raw) {
  const duplicates = [];
  const seen = new Set();
  let i = 0;
  const len = raw.length;
  let depth = 0;
  let expectKey = false;

  const skipWs = () => {
    while (i < len && /\s/u.test(raw[i])) i += 1;
  };

  const readString = () => {
    const start = i;
    i += 1; // opening quote
    while (i < len) {
      const ch = raw[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(raw.slice(start, i));
      }
      i += 1;
    }
    return null;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = raw[i];
    if (ch === "{") {
      depth += 1;
      i += 1;
      if (depth === 1) expectKey = true;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      i += 1;
      expectKey = false;
      continue;
    }
    if (ch === '"') {
      const str = readString();
      if (str === null) break;
      if (depth === 1 && expectKey) {
        if (seen.has(str)) duplicates.push(str);
        else seen.add(str);
        expectKey = false;
      }
      continue;
    }
    if (ch === "," && depth === 1) {
      expectKey = true;
      i += 1;
      continue;
    }
    i += 1;
  }
  return duplicates;
}

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortObject(obj) {
  const out = {};
  for (const key of Object.keys(obj).sort(compareKeys)) {
    out[key] = obj[key];
  }
  return out;
}

function formatLoaderBlock(relDir, exportName, locales) {
  const lines = [
    `// @i18n-loaders-start dir="${relDir}" export="${exportName}"`,
    `export const ${exportName} = {`,
  ];
  for (const locale of locales) {
    const prop = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(locale) ? locale : JSON.stringify(locale);
    lines.push(`  ${prop}: () => import("${relDir}/${locale}.json").then((m) => m.default),`);
  }
  lines.push("} as const;");
  lines.push("// @i18n-loaders-end");
  return lines.join("\n");
}

function sortLocaleIds(ids) {
  return [...ids].sort((a, b) => {
    if (a === "en") return -1;
    if (b === "en") return 1;
    if (a === "zh") return -1;
    if (b === "zh") return 1;
    return compareKeys(a, b);
  });
}

/**
 * Validate all locale JSON directories wired via `@i18n-loaders-start` blocks.
 * @param {string} rootDir - repository root directory
 * @param {{ fix?: boolean, scanBase?: string }} [options]
 */
export function checkI18n(rootDir, options = {}) {
  const fix = options.fix === true;
  const scanBase = options.scanBase ?? "apps/web-ui/packages/client";
  const absScanBase = path.resolve(rootDir, scanBase);

  const errors = [];
  const fixedFiles = [];
  const coverage = new Map(); // locale -> { translated, total }
  let totalBaseKeys = 0;
  let checkedDirs = 0;

  if (!existsSync(absScanBase)) {
    return {
      ok: false,
      errors: [`Scan root not found: ${scanBase}`],
      fixedFiles,
      coverage,
      totalBaseKeys,
      checkedDirs,
    };
  }

  const tsFiles = globSync("**/*.ts", {
    cwd: absScanBase,
    exclude: (name) => name === "node_modules" || name === "dist" || name === "lib",
  })
    .map((rel) => path.join(absScanBase, rel))
    .sort();

  const seenDirs = new Set();

  for (const tsFile of tsFiles) {
    const original = readFileSync(tsFile, "utf8");
    if (!original.includes("@i18n-loaders-start")) continue;

    const relTs = path.relative(rootDir, tsFile).replaceAll("\\", "/");
    let updatedTs = original;
    const fileFragments = [];

    for (const match of original.matchAll(LOADER_BLOCK_RE)) {
      const [fullBlock, relDir, exportName] = match;
      const absDir = path.resolve(path.dirname(tsFile), relDir);
      const relDirFromRoot = path.relative(rootDir, absDir).replaceAll("\\", "/");

      if (!existsSync(absDir)) {
        errors.push(`${relTs}: loader directory "${relDir}" does not exist`);
        continue;
      }

      const jsonFiles = readdirSync(absDir)
        .filter((name) => name.endsWith(".json"))
        .sort(compareKeys);
      const localeIds = sortLocaleIds(jsonFiles.map((name) => name.slice(0, -5)));

      for (const localeId of localeIds) {
        if (!BCP47_TAG_RE.test(localeId)) {
          errors.push(
            `${relDirFromRoot}/${localeId}.json: filename is not a valid BCP-47 locale id`,
          );
        }
      }

      const expectedBlock = formatLoaderBlock(relDir, exportName, localeIds);
      if (fullBlock !== expectedBlock) {
        if (fix) {
          updatedTs = updatedTs.replace(fullBlock, expectedBlock);
        } else {
          errors.push(
            `${relTs}: loader block "${exportName}" is out of sync with ${relDirFromRoot}/*.json (run \`npm run check:i18n -- --fix\`)`,
          );
        }
      }

      if (seenDirs.has(absDir)) continue;
      seenDirs.add(absDir);
      checkedDirs += 1;

      const parsedByLocale = new Map();
      for (const localeId of localeIds) {
        const absJson = path.join(absDir, `${localeId}.json`);
        const relJson = path.relative(rootDir, absJson).replaceAll("\\", "/");
        const raw = readFileSync(absJson, "utf8");

        const dups = findDuplicateTopLevelKeys(raw);
        for (const dup of dups) {
          errors.push(`${relJson}: duplicate key "${dup}"`);
        }

        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          errors.push(
            `${relJson}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
          );
          continue;
        }

        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          errors.push(`${relJson}: root value must be a flat JSON object`);
          continue;
        }

        const keys = Object.keys(parsed);
        let invalidValue = false;
        for (const key of keys) {
          const val = parsed[key];
          if (typeof val !== "string") {
            errors.push(
              `${relJson}: key "${key}" must map to a string (nested objects are disallowed)`,
            );
            invalidValue = true;
          }
        }
        if (invalidValue) continue;

        const expectedJson = `${JSON.stringify(sortObject(parsed), null, 2)}\n`;
        if (raw !== expectedJson) {
          if (fix) {
            writeFileSync(absJson, expectedJson, "utf8");
            fixedFiles.push(relJson);
          } else {
            errors.push(
              `${relJson}: keys are unsorted or non-canonical JSON formatting (run \`npm run check:i18n -- --fix\`)`,
            );
          }
        }

        parsedByLocale.set(localeId, parsed);
      }

      const enDict = parsedByLocale.get("en");
      if (!enDict) {
        errors.push(`${relDirFromRoot}: missing structural source-of-truth file en.json`);
        continue;
      }

      const enKeys = Object.keys(enDict);
      totalBaseKeys += enKeys.length;
      fileFragments.push({ exportName, relDirFromRoot, keys: new Set(enKeys) });

      const zhDict = parsedByLocale.get("zh");
      if (!zhDict) {
        errors.push(`${relDirFromRoot}: missing core maintained dictionary zh.json`);
      } else {
        for (const key of enKeys) {
          if (!Object.hasOwn(zhDict, key)) {
            errors.push(`${relDirFromRoot}/zh.json: missing key "${key}" required by en.json`);
          }
        }
        for (const key of Object.keys(zhDict)) {
          if (!Object.hasOwn(enDict, key)) {
            errors.push(`${relDirFromRoot}/zh.json: extra key "${key}" not present in en.json`);
          }
        }
      }

      for (const [localeId, dict] of parsedByLocale) {
        if (localeId === "en") continue;
        const relJson = `${relDirFromRoot}/${localeId}.json`;
        let translatedCount = 0;
        for (const key of Object.keys(dict)) {
          if (!Object.hasOwn(enDict, key)) {
            errors.push(`${relJson}: unknown key "${key}" not present in en.json`);
            continue;
          }
          translatedCount += 1;
          // Derived locales may omit optional placeholders idiomatically or choose between
          // en/zh variants (e.g. `{others}` vs `{count}`), but must never introduce unknown
          // placeholder names absent from the maintained en/zh templates.
          if (localeId !== "zh") {
            const allowed = new Set([
              ...extractPlaceholders(enDict[key]),
              ...(zhDict && Object.hasOwn(zhDict, key) ? extractPlaceholders(zhDict[key]) : []),
            ]);
            const unknownPh = extractPlaceholders(dict[key]).filter((ph) => !allowed.has(ph));
            if (unknownPh.length > 0) {
              errors.push(
                `${relJson}: placeholder mismatch on "${key}" (unknown=[${unknownPh.join(",")}], allowed=[${[...allowed].sort().join(",")}])`,
              );
            }
          }
        }
        const entry = coverage.get(localeId) ?? { translated: 0, total: 0 };
        entry.translated += translatedCount;
        coverage.set(localeId, entry);
      }
    }

    // Check cross-fragment key collisions when one façade owns tiered fragments (e.g. core + settings)
    if (fileFragments.length > 1) {
      for (let i = 0; i < fileFragments.length; i += 1) {
        for (let j = i + 1; j < fileFragments.length; j += 1) {
          const left = fileFragments[i];
          const right = fileFragments[j];
          // Only flag collisions for tiered fragments belonging to the same namespace (`coreLoaders` + `deferredLoaders`)
          if (!(
            (left.exportName === "coreLoaders" && right.exportName === "deferredLoaders") ||
            (left.exportName === "deferredLoaders" && right.exportName === "coreLoaders")
          )) {
            continue;
          }
          for (const key of left.keys) {
            if (right.keys.has(key)) {
              errors.push(
                `${relTs}: duplicate key "${key}" across ${left.relDirFromRoot} and ${right.relDirFromRoot}`,
              );
            }
          }
        }
      }
    }

    if (fix && updatedTs !== original) {
      writeFileSync(tsFile, updatedTs, "utf8");
      fixedFiles.push(relTs);
    }
  }

  for (const entry of coverage.values()) {
    entry.total = totalBaseKeys;
  }

  return {
    ok: errors.length === 0,
    errors,
    fixedFiles,
    coverage,
    totalBaseKeys,
    checkedDirs,
  };
}

const isCli =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const fix = process.argv.includes("--fix") || process.argv.includes("--sync-loaders");
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const start = performance.now();
  const result = checkI18n(rootDir, { fix });
  const elapsedMs = Math.round(performance.now() - start);

  if (result.fixedFiles.length > 0) {
    console.log(`check-i18n: updated ${result.fixedFiles.length} file(s):`);
    for (const file of result.fixedFiles) console.log(`  - ${file}`);
  }

  const coverageParts = [...result.coverage.entries()]
    .sort(([a], [b]) => compareKeys(a, b))
    .map(([locale, { translated, total }]) => {
      const pct = total === 0 ? "100.0" : ((translated / total) * 100).toFixed(1);
      return `${locale}=${translated}/${total} (${pct}%)`;
    });

  if (!result.ok) {
    console.error(`check-i18n: found ${result.errors.length} error(s) in ${elapsedMs}ms:`);
    for (const err of result.errors) console.error(`  ✗ ${err}`);
    process.exit(1);
  }

  console.log(
    `check-i18n: OK (${result.checkedDirs} dirs, ${result.totalBaseKeys} base keys, ${elapsedMs}ms)` +
      (coverageParts.length > 0 ? ` — ${coverageParts.join(", ")}` : ""),
  );
}

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const defaultRoot = path.resolve(import.meta.dirname, "../..");

export const SHARED_PLUGIN_CHUNK_DIRECTORY = "_shared";
const sharedChunkNamePattern = /^[A-Za-z0-9._-]+\.mjs$/u;
const pluginDirectoryPattern = /^packages\/adapters\/[a-z0-9-]+$/u;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "from",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["for", "if", "while", "with"]);

export function isSharedPluginChunkRelativePath(relative) {
  const prefix = `${SHARED_PLUGIN_CHUNK_DIRECTORY}/`;
  if (!relative.startsWith(prefix)) return false;
  const filename = relative.slice(prefix.length);
  return !filename.includes("/") && sharedChunkNamePattern.test(filename);
}

/**
 * Pure `node:*` metadata reader for release assembly when `node_modules` is absent.
 * Full Zod schema validation runs in `harness-plugins.mjs` during plugin building.
 */
export function readPreinstalledHarnessPluginManifests(root = defaultRoot) {
  const distribution = JSON.parse(
    readFileSync(path.join(root, "scripts/release/harness-plugins.json"), "utf8"),
  );
  if (!Array.isArray(distribution?.plugins)) {
    throw new Error("Invalid preinstalled plugin list in harness-plugins.json");
  }
  const plugins = distribution.plugins.map((directory) => {
    if (typeof directory !== "string" || !pluginDirectoryPattern.test(directory)) {
      throw new Error("Invalid preinstalled plugin package path");
    }
    const pluginRoot = path.join(root, directory);
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, "manifest.json"), "utf8"));
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      typeof manifest.id !== "string" ||
      manifest.id.length === 0 ||
      typeof manifest.entry !== "string" ||
      manifest.entry.length === 0 ||
      (manifest.icon !== undefined && typeof manifest.icon !== "string")
    ) {
      throw new Error(`Invalid preinstalled plugin manifest in ${directory}`);
    }
    return { pluginRoot, manifest };
  });
  return {
    plugins,
    allowedRuntimePackages: new Set(
      Array.isArray(distribution.runtimePackages) ? distribution.runtimePackages : [],
    ),
  };
}

export function preinstalledHarnessPluginPaths(prefix = "app/plugins", root = defaultRoot) {
  const { plugins } = readPreinstalledHarnessPluginManifests(root);
  return [
    `${prefix}/enabled.json`,
    ...plugins.flatMap(({ manifest }) => [
      `${prefix}/${manifest.id}/manifest.json`,
      `${prefix}/${manifest.id}/plugin.mjs`,
      ...(manifest.icon ? [path.posix.join(prefix, manifest.id, manifest.icon)] : []),
    ]),
  ].sort();
}

export function isPreinstalledHarnessPluginSharedChunk(relative, prefix = "app/plugins") {
  const normalizedPrefix = `${prefix.replace(/\/+$/u, "")}/`;
  if (!relative.startsWith(normalizedPrefix)) return false;
  return isSharedPluginChunkRelativePath(relative.slice(normalizedPrefix.length));
}

function decodeEscape(source, index) {
  if (index >= source.length) return { char: "", next: index };
  const escaped = source[index];
  switch (escaped) {
    case "n":
      return { char: "\n", next: index + 1 };
    case "r":
      return { char: "\r", next: index + 1 };
    case "t":
      return { char: "\t", next: index + 1 };
    case "b":
      return { char: "\b", next: index + 1 };
    case "f":
      return { char: "\f", next: index + 1 };
    case "v":
      return { char: "\v", next: index + 1 };
    case "0":
      return { char: "\0", next: index + 1 };
    case "\r":
      return { char: "", next: source[index + 1] === "\n" ? index + 2 : index + 1 };
    case "\n":
      return { char: "", next: index + 1 };
    case "x": {
      const hex = source.slice(index + 1, index + 3);
      if (/^[0-9A-Fa-f]{2}$/u.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 3 };
      }
      return { char: escaped, next: index + 1 };
    }
    case "u": {
      if (source[index + 1] === "{") {
        const end = source.indexOf("}", index + 2);
        if (end > index + 2) {
          const hex = source.slice(index + 2, end);
          if (/^[0-9A-Fa-f]+$/u.test(hex)) {
            return { char: String.fromCodePoint(Number.parseInt(hex, 16)), next: end + 1 };
          }
        }
      } else {
        const hex = source.slice(index + 1, index + 5);
        if (/^[0-9A-Fa-f]{4}$/u.test(hex)) {
          return { char: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 5 };
        }
      }
      return { char: escaped, next: index + 1 };
    }
    default:
      return { char: escaped, next: index + 1 };
  }
}

function readQuotedString(source, start, quote) {
  let value = "";
  let index = start + 1;
  while (index < source.length) {
    const ch = source[index];
    if (ch === quote) return { value, next: index + 1 };
    if (ch === "\\") {
      const decoded = decodeEscape(source, index + 1);
      value += decoded.char;
      index = decoded.next;
      continue;
    }
    value += ch;
    index += 1;
  }
  return { value, next: index };
}

function readTemplateSegment(source, start) {
  let value = "";
  let index = start;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "`") return { value, hasExpression: false, next: index + 1 };
    if (ch === "$" && source[index + 1] === "{") {
      return { value, hasExpression: true, next: index + 2 };
    }
    if (ch === "\\") {
      const decoded = decodeEscape(source, index + 1);
      value += decoded.char;
      index = decoded.next;
      continue;
    }
    value += ch;
    index += 1;
  }
  return { value, hasExpression: false, next: index };
}

function skipRegexLiteral(source, start) {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      index += 1;
      continue;
    }
    if (ch === "]") {
      inClass = false;
      index += 1;
      continue;
    }
    if (ch === "/" && !inClass) {
      index += 1;
      while (index < source.length && /[A-Za-z]/u.test(source[index])) index += 1;
      return index;
    }
    if (ch === "\n" || ch === "\r") return index;
    index += 1;
  }
  return index;
}

function isIdentifierStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$" ||
    ch.charCodeAt(0) >= 0x80
  );
}

function isIdentifierPart(ch) {
  return isIdentifierStart(ch) || (ch >= "0" && ch <= "9");
}

function tokenizeJs(source) {
  const tokens = [];
  const length = source.length;
  let index = 0;
  let canStartRegex = true;
  let braceDepth = 0;
  const templateBraceDepths = [];
  const parenStack = [];

  if (source.startsWith("#!")) {
    const newline = source.indexOf("\n");
    index = newline < 0 ? length : newline + 1;
  }

  while (index < length) {
    const ch = source[index];

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      index += 1;
      continue;
    }

    if (ch === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < length && source[index] !== "\n" && source[index] !== "\r") index += 1;
      continue;
    }
    if (ch === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? length : end + 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const { value, next } = readQuotedString(source, index, ch);
      tokens.push({ type: "string", value });
      canStartRegex = false;
      index = next;
      continue;
    }

    if (ch === "`") {
      const segment = readTemplateSegment(source, index + 1);
      if (segment.hasExpression) {
        braceDepth += 1;
        templateBraceDepths.push(braceDepth);
        tokens.push({ type: "punct", value: "${" });
        canStartRegex = true;
      } else {
        tokens.push({ type: "string", value: segment.value });
        canStartRegex = false;
      }
      index = segment.next;
      continue;
    }

    if (ch === "/" && canStartRegex) {
      index = skipRegexLiteral(source, index);
      tokens.push({ type: "regex", value: "" });
      canStartRegex = false;
      continue;
    }

    if (isIdentifierStart(ch)) {
      const start = index;
      index += 1;
      while (index < length && isIdentifierPart(source[index])) index += 1;
      const value = source.slice(start, index);
      tokens.push({ type: "ident", value });
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(value);
      continue;
    }

    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && source[index + 1] >= "0" && source[index + 1] <= "9")
    ) {
      index += 1;
      while (index < length && /[\w.$]/u.test(source[index])) index += 1;
      tokens.push({ type: "number", value: "" });
      canStartRegex = false;
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
      tokens.push({ type: "punct", value: "{" });
      canStartRegex = true;
      index += 1;
      continue;
    }
    if (ch === "}") {
      if (templateBraceDepths.length > 0 && templateBraceDepths.at(-1) === braceDepth) {
        templateBraceDepths.pop();
        braceDepth -= 1;
        const segment = readTemplateSegment(source, index + 1);
        if (segment.hasExpression) {
          braceDepth += 1;
          templateBraceDepths.push(braceDepth);
          tokens.push({ type: "punct", value: "${" });
          canStartRegex = true;
        } else {
          tokens.push({ type: "template-tail", value: "" });
          canStartRegex = false;
        }
        index = segment.next;
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ type: "punct", value: "}" });
      canStartRegex = true;
      index += 1;
      continue;
    }

    if (ch === "(") {
      const previous = tokens.at(-1);
      const isControl = previous?.type === "ident" && CONTROL_PAREN_KEYWORDS.has(previous.value);
      parenStack.push(isControl);
      tokens.push({ type: "punct", value: "(" });
      canStartRegex = true;
      index += 1;
      continue;
    }
    if (ch === ")") {
      const isControl = parenStack.pop() ?? false;
      tokens.push({ type: "punct", value: ")" });
      canStartRegex = isControl;
      index += 1;
      continue;
    }
    if (ch === "]") {
      tokens.push({ type: "punct", value: "]" });
      canStartRegex = false;
      index += 1;
      continue;
    }

    if ((ch === "+" && source[index + 1] === "+") || (ch === "-" && source[index + 1] === "-")) {
      tokens.push({ type: "punct", value: ch + ch });
      canStartRegex = false;
      index += 2;
      continue;
    }
    if (ch === "=" && source[index + 1] === ">") {
      tokens.push({ type: "punct", value: "=>" });
      canStartRegex = true;
      index += 2;
      continue;
    }

    tokens.push({ type: "punct", value: ch });
    canStartRegex = true;
    index += 1;
  }

  return tokens;
}

function skipBalancedBraces(tokens, openIndex) {
  let depth = 0;
  let index = openIndex;
  while (index < tokens.length) {
    if (tokens[index].type === "punct" && tokens[index].value === "{") depth += 1;
    else if (tokens[index].type === "punct" && tokens[index].value === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  return tokens.length;
}

/**
 * Pure `node:*` extractor for relative static/dynamic ESM specifiers in compiled JS bundles.
 */
export function relativeModuleSpecifiers(sourceText) {
  const tokens = tokenizeJs(sourceText);
  const specifiers = [];
  const record = (token) => {
    if (token?.type === "string" && token.value.startsWith(".")) {
      specifiers.push(token.value);
    }
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "ident") continue;
    const previous = index > 0 ? tokens[index - 1] : null;
    if (previous?.type === "punct" && previous.value === ".") continue;

    if (token.value === "import") {
      const next = tokens[index + 1];
      if (!next) continue;
      if (next.type === "punct" && next.value === ":") continue;

      if (next.type === "punct" && next.value === "(") {
        const arg = tokens[index + 2];
        const afterArg = tokens[index + 3];
        if (
          arg?.type === "string" &&
          afterArg?.type === "punct" &&
          (afterArg.value === ")" || afterArg.value === ",")
        ) {
          record(arg);
        }
        continue;
      }

      if (next.type === "string") {
        record(next);
        index += 1;
        continue;
      }

      if (
        next.type === "ident" ||
        (next.type === "punct" && (next.value === "{" || next.value === "*"))
      ) {
        let cursor = index + 1;
        while (cursor < tokens.length) {
          const current = tokens[cursor];
          if (current.type === "punct" && current.value === "{") {
            cursor = skipBalancedBraces(tokens, cursor);
            continue;
          }
          if (current.type === "ident" && current.value === "from") {
            const target = tokens[cursor + 1];
            record(target);
            index = cursor + 1;
            break;
          }
          if (
            current.type === "punct" &&
            (current.value === ";" || current.value === "(" || current.value === "=")
          ) {
            break;
          }
          cursor += 1;
        }
      }
      continue;
    }

    if (token.value === "export") {
      const next = tokens[index + 1];
      if (!next) continue;
      if (next.type === "punct" && next.value === ":") continue;

      if (next.type === "punct" && next.value === "*") {
        let cursor = index + 2;
        if (
          tokens[cursor]?.type === "ident" &&
          tokens[cursor].value === "as" &&
          tokens[cursor + 1]?.type === "ident"
        ) {
          cursor += 2;
        }
        if (tokens[cursor]?.type === "ident" && tokens[cursor].value === "from") {
          record(tokens[cursor + 1]);
          index = cursor + 1;
        }
        continue;
      }

      if (next.type === "punct" && next.value === "{") {
        const afterBraces = skipBalancedBraces(tokens, index + 1);
        if (tokens[afterBraces]?.type === "ident" && tokens[afterBraces].value === "from") {
          record(tokens[afterBraces + 1]);
          index = afterBraces + 1;
        }
      }
    }
  }

  return specifiers;
}

/**
 * Verify that the `_shared/*.mjs` files present under `<prefix>` match the exact transitive
 * relative-import closure reachable from the preinstalled `<id>/plugin.mjs` entrypoints.
 */
export async function validatePreinstalledHarnessPluginSharedChunks({
  rootDirectory,
  actualFiles,
  prefix = "app/plugins",
  label = "release package",
  root = defaultRoot,
  extractSpecifiers = relativeModuleSpecifiers,
}) {
  const normalizedPrefix = prefix.replace(/\/+$/u, "");
  const sharedDirectoryPrefix = `${normalizedPrefix}/_shared/`;
  const actualSet = new Set(actualFiles);
  const { plugins } = readPreinstalledHarnessPluginManifests(root);
  const queue = plugins.map(({ manifest }) => `${normalizedPrefix}/${manifest.id}/plugin.mjs`);
  const visited = new Set();
  const reachableSharedChunks = new Set();
  const missingSharedChunks = new Set();

  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const sourceText = await readFile(path.join(rootDirectory, ...current.split("/")), "utf8");
    for (const specifier of extractSpecifiers(sourceText, current)) {
      if (/[\\?#%]/u.test(specifier)) {
        throw new Error(
          `${label} plugin '${current}' has an invalid relative import: ${specifier}`,
        );
      }
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(current), specifier));
      if (!target.startsWith(sharedDirectoryPrefix)) {
        if (target === `${normalizedPrefix}/_shared` || target.startsWith("../")) {
          throw new Error(
            `${label} plugin '${current}' has an invalid relative import: ${specifier}`,
          );
        }
        continue;
      }
      if (!isPreinstalledHarnessPluginSharedChunk(target, normalizedPrefix)) {
        throw new Error(
          `${label} plugin '${current}' references an invalid shared chunk: ${target}`,
        );
      }
      if (!actualSet.has(target)) {
        missingSharedChunks.add(target);
        continue;
      }
      if (!reachableSharedChunks.has(target)) {
        reachableSharedChunks.add(target);
        queue.push(target);
      }
    }
  }

  if (missingSharedChunks.size > 0) {
    throw new Error(
      `${label} is missing referenced shared plugin chunks: ${[...missingSharedChunks].sort().join(", ")}`,
    );
  }

  const unreferenced = actualFiles.filter(
    (relative) =>
      isPreinstalledHarnessPluginSharedChunk(relative, normalizedPrefix) &&
      !reachableSharedChunks.has(relative),
  );
  if (unreferenced.length > 0) {
    throw new Error(
      `${label} contains unreferenced shared plugin chunks: ${unreferenced.sort().join(", ")}`,
    );
  }
}

// Ratchet gate for the apps/web-ui styling rules in DESIGN.md.
//
// New and changed code must take colors, font sizes, radii, shadows and transition timings from
// the --dsw-* tokens, take icons from Hugeicons Free (via UiIcon) or ui-primitives instead of inline SVG, and
// avoid OS-native <select>. Existing
// violations are recorded per file in tools/ui-style-baseline.json; a file may never exceed its
// recorded count, and the count is lowered with --update once violations are removed.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const repositoryRoot = resolve(import.meta.dirname, "..");
const webUiRoot = resolve(repositoryRoot, "apps", "web-ui");
const baselinePath = resolve(repositoryRoot, "tools", "ui-style-baseline.json");
const skippedDirectories = new Set(["node_modules", "dist", "vendor", ".turbo"]);

/** Token definitions live here; every other stylesheet consumes them. */
const themeDirectory = ["packages", "client", "ui-theme"].join(sep);
/** Shared controls and the product icon set; the only place that draws SVG or wraps <select>. */
const primitivesDirectory = ["packages", "client", "ui-primitives"].join(sep);

export const ALLOW_MARKER = "ui-style-allow:";

/** Libraries that overlap a concern already owned by the library table in DESIGN.md. */
export const OVERLAPPING_LIBRARIES = new Map([
  ...[
    "lucide-react",
    "react-icons",
    "@heroicons/react",
    "@phosphor-icons/react",
    "@tabler/icons-react",
    "@radix-ui/react-icons",
  ].map((name) => [name, "icons"]),
  ...["framer-motion", "motion", "react-spring", "@react-spring/web", "gsap", "animejs"].map(
    (name) => [name, "animation"],
  ),
  ...[
    "@mui/material",
    "antd",
    "@chakra-ui/react",
    "@mantine/core",
    "@radix-ui/themes",
    "@headlessui/react",
    "react-bootstrap",
    "tailwindcss",
    "styled-components",
    "@emotion/react",
    "@emotion/styled",
  ].map((name) => [name, "components and styling"]),
]);

const COLOR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/iu;
const NONZERO_FONT_LENGTH = /(?<![\w-])(?:\d*\.\d*[1-9]|\d*[1-9]\d*(?:\.\d+)?)(?:px|rem|pt)\b/u;
const NONZERO_LENGTH = /(?<![\w-])(?:\d*\.\d*[1-9]|\d*[1-9]\d*(?:\.\d+)?)px\b/u;
const NONZERO_DURATION = /(?<![\w-])(?:\d*\.\d*[1-9]|\d*[1-9]\d*(?:\.\d+)?)m?s\b/u;
const KEYWORD_SHADOW =
  /^(?:none|0|inherit|initial|unset|revert|(?:inset\s+)?0(?:px)?(?:\s+0(?:px)?){1,3}\s+transparent)$/iu;
const MASK_PROPERTY = /^(?:-webkit-)?mask(?:-image)?$/u;

/** Replaces CSS comments, quoted strings, and url(...) bodies with spaces (preserving newlines). */
function stripCssNonValues(text) {
  const allowedLines = new Set();
  const out = [];
  let line = 1;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // Block comment: /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      const startLine = line;
      out.push(" ", " ");
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") {
          line += 1;
          out.push("\n");
        } else {
          out.push(" ");
        }
        i += 1;
      }
      if (i < text.length) {
        out.push(" ", " ");
        i += 2;
      }
      if (text.slice(start, i).includes(ALLOW_MARKER)) {
        for (let l = startLine; l <= line; l += 1) allowedLines.add(l);
      }
      continue;
    }

    // Quoted string: "..." or '...'
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < text.length) {
        const cur = text[i];
        if (cur === "\\") {
          out.push(" ");
          i += 1;
          if (i < text.length) {
            if (text[i] === "\n") {
              line += 1;
              out.push("\n");
            } else {
              out.push(" ");
            }
            i += 1;
          }
          continue;
        }
        if (cur === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        if (cur === "\n") {
          line += 1;
          out.push("\n");
        } else {
          out.push(" ");
        }
        i += 1;
      }
      continue;
    }

    // url(...) — fragment IDs (#abc) and data URIs are not color tokens
    if (
      (ch === "u" || ch === "U") &&
      (i === 0 || !/[\w-]/u.test(text[i - 1])) &&
      /^url\(/iu.test(text.slice(i, i + 4))
    ) {
      out.push("u", "r", "l", "(");
      i += 4;
      let quote = null;
      while (i < text.length) {
        const cur = text[i];
        if (cur === "\\") {
          out.push(" ");
          i += 1;
          if (i < text.length) {
            if (text[i] === "\n") {
              line += 1;
              out.push("\n");
            } else {
              out.push(" ");
            }
            i += 1;
          }
          continue;
        }
        if (quote) {
          if (cur === quote) quote = null;
          if (cur === "\n") {
            line += 1;
            out.push("\n");
          } else {
            out.push(" ");
          }
          i += 1;
          continue;
        }
        if (cur === '"' || cur === "'") {
          quote = cur;
          out.push(" ");
          i += 1;
          continue;
        }
        if (cur === ")") {
          out.push(")");
          i += 1;
          break;
        }
        if (cur === "\n") {
          line += 1;
          out.push("\n");
        } else {
          out.push(" ");
        }
        i += 1;
      }
      continue;
    }

    if (ch === "\n") line += 1;
    out.push(ch);
    i += 1;
  }

  return { stripped: out.join(""), allowedLines };
}

/** Replaces var(...) calls (including arbitrarily nested fallback expressions) with var(). */
function stripVarCalls(value) {
  let result = "";
  let i = 0;
  while (i < value.length) {
    if (
      (value[i] === "v" || value[i] === "V") &&
      (i === 0 || !/[\w-]/u.test(value[i - 1])) &&
      /^var\(/iu.test(value.slice(i, i + 4))
    ) {
      let depth = 1;
      i += 4;
      while (i < value.length && depth > 0) {
        if (value[i] === "(") depth += 1;
        else if (value[i] === ")") depth -= 1;
        i += 1;
      }
      result += "var()";
      continue;
    }
    result += value[i];
    i += 1;
  }
  return result;
}

function lineAt(text, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (text.charCodeAt(index) === 10) line += 1;
  return line;
}

function cssRulesFor(property, value) {
  const rules = [];
  const usesToken = value.includes("var(");
  // A literal fallback inside var(--token, ...) only applies when the token is missing.
  const withoutVarCalls = stripVarCalls(value);
  if (!MASK_PROPERTY.test(property) && COLOR_LITERAL.test(withoutVarCalls)) rules.push("color");
  if (property === "font-size" && !usesToken && NONZERO_FONT_LENGTH.test(value)) {
    rules.push("font-size");
  }
  if (/^border(?:-[a-z]+)*-radius$/u.test(property) && !usesToken && NONZERO_LENGTH.test(value)) {
    rules.push("radius");
  }
  if (property === "box-shadow" && !usesToken && !KEYWORD_SHADOW.test(value)) rules.push("shadow");
  if (
    (property === "transition" || property === "transition-duration") &&
    NONZERO_DURATION.test(withoutVarCalls)
  ) {
    rules.push("duration");
  }
  return rules;
}

/** Returns one finding per declaration and rule that bypasses the theme tokens. */
export function scanCss(text) {
  const { stripped, allowedLines } = stripCssNonValues(text);
  const findings = [];
  // A declaration ends at `;` or `}`; selectors and at-rule preludes end at `{` and never match.
  const declaration = /([-\w]+)\s*:\s*([^;{}]*)(?=[;}])/gu;
  for (const match of stripped.matchAll(declaration)) {
    const startLine = lineAt(stripped, match.index);
    const endLine = lineAt(stripped, match.index + match[0].length);
    let allowed = false;
    for (let line = startLine - 1; line <= endLine; line += 1) {
      if (allowedLines.has(line)) {
        allowed = true;
        break;
      }
    }
    if (allowed) continue;
    const property = match[1].toLowerCase();
    const value = match[2].trim();
    for (const rule of cssRulesFor(property, value)) findings.push({ rule, line: startLine });
  }
  return findings;
}

/** Strips TSX comments and string/template literals (preserving newlines) and records allow lines. */
function stripTsxNonCode(text) {
  const allowedLines = new Set();
  const out = [];
  let line = 1;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // Block / JSDoc / JSX comment: /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      const startLine = line;
      out.push(" ", " ");
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") {
          line += 1;
          out.push("\n");
        } else {
          out.push(" ");
        }
        i += 1;
      }
      if (i < text.length) {
        out.push(" ", " ");
        i += 2;
      }
      if (text.slice(start, i).includes(ALLOW_MARKER)) {
        for (let l = startLine; l <= line; l += 1) allowedLines.add(l);
      }
      continue;
    }

    // Line comment: // ...
    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      while (i < text.length && text[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      if (text.slice(start, i).includes(ALLOW_MARKER)) allowedLines.add(line);
      continue;
    }

    // Single-line JS/attribute string literals ("..." / '...'), skipping JSX text quotes
    if (
      (ch === '"' || ch === "'") &&
      /(?:^|[=([,:{?+!&|;]\s*|\b(?:return|case|throw|import|from|export)\s+)$/u.test(
        text.slice(Math.max(0, i - 16), i),
      )
    ) {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < text.length && text[j] !== "\n") {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === quote) {
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out.push(quote);
        for (let k = i + 1; k < j; k += 1) out.push(" ");
        out.push(quote);
        i = j + 1;
        continue;
      }
    }

    // Static template literal chunks (`...`), preserving ${...} expressions
    if (ch === "`") {
      out.push("`");
      i += 1;
      let braceDepth = 0;
      while (i < text.length) {
        const cur = text[i];
        if (braceDepth === 0) {
          if (cur === "\\") {
            out.push(" ");
            i += 1;
            if (i < text.length) {
              if (text[i] === "\n") {
                line += 1;
                out.push("\n");
              } else {
                out.push(" ");
              }
              i += 1;
            }
            continue;
          }
          if (cur === "`") {
            out.push("`");
            i += 1;
            break;
          }
          if (cur === "$" && text[i + 1] === "{") {
            out.push("$", "{");
            braceDepth = 1;
            i += 2;
            continue;
          }
          if (cur === "\n") {
            line += 1;
            out.push("\n");
          } else {
            out.push(" ");
          }
          i += 1;
        } else {
          if (cur === "{") braceDepth += 1;
          else if (cur === "}") braceDepth -= 1;
          if (cur === "\n") line += 1;
          out.push(cur);
          i += 1;
        }
      }
      continue;
    }

    if (ch === "\n") line += 1;
    out.push(ch);
    i += 1;
  }

  return { stripped: out.join(""), allowedLines };
}

/** Returns inline icons and native selects that bypass ui-primitives. */
export function scanTsx(text) {
  const { stripped, allowedLines } = stripTsxNonCode(text);
  const findings = [];
  const lines = stripped.split("\n");
  lines.forEach((content, index) => {
    const line = index + 1;
    if (allowedLines.has(line) || allowedLines.has(line - 1)) return;
    if (/<svg(?:[\s/>]|$)/u.test(content)) findings.push({ rule: "inline-svg", line });
    if (/<select(?:[\s/>]|$)/u.test(content)) findings.push({ rule: "native-select", line });
  });
  return findings;
}

export function findOverlappingDependencies(manifest) {
  const names = Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
  });
  return names
    .filter((name) => OVERLAPPING_LIBRARIES.has(name))
    .map((name) => ({ name, concern: OVERLAPPING_LIBRARIES.get(name) }));
}

export function countByRule(findings) {
  const counts = {};
  for (const { rule } of findings) counts[rule] = (counts[rule] ?? 0) + 1;
  return counts;
}

/**
 * Compares current per-file counts with the baseline. A count above the baseline is a regression;
 * a count below it (or a removed file) leaves the baseline stale until --update lowers it.
 */
export function compareToBaseline(current, baseline) {
  const regressions = [];
  const stale = [];
  for (const [file, counts] of Object.entries(current)) {
    for (const [rule, count] of Object.entries(counts)) {
      const allowed = baseline[file]?.[rule] ?? 0;
      if (count > allowed) regressions.push({ file, rule, count, allowed });
    }
  }
  for (const [file, counts] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(counts)) {
      const count = current[file]?.[rule] ?? 0;
      if (count < allowed) stale.push({ file, rule, count, allowed });
    }
  }
  return { regressions, stale };
}

async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) yield* walk(resolve(directory, entry.name));
    } else {
      yield resolve(directory, entry.name);
    }
  }
}

async function scanRepository() {
  const findingsByFile = {};
  const dependencyViolations = [];
  for await (const filePath of walk(webUiRoot)) {
    const fromWebUi = relative(webUiRoot, filePath);
    const fromRoot = relative(repositoryRoot, filePath).split(sep).join("/");
    let findings = [];
    if (filePath.endsWith(".css") && !fromWebUi.startsWith(themeDirectory)) {
      findings = scanCss(await readFile(filePath, "utf8"));
    } else if (
      filePath.endsWith(".tsx") &&
      !filePath.endsWith(".test.tsx") &&
      !fromWebUi.startsWith(primitivesDirectory)
    ) {
      findings = scanTsx(await readFile(filePath, "utf8"));
    } else if (filePath.endsWith(`${sep}package.json`)) {
      const manifest = JSON.parse(await readFile(filePath, "utf8"));
      for (const violation of findOverlappingDependencies(manifest)) {
        dependencyViolations.push({ file: fromRoot, ...violation });
      }
    }
    if (findings.length > 0) findingsByFile[fromRoot] = findings;
  }
  return { findingsByFile, dependencyViolations };
}

function toCounts(findingsByFile) {
  return Object.fromEntries(
    Object.keys(findingsByFile)
      .sort()
      .map((file) => [file, countByRule(findingsByFile[file])]),
  );
}

async function readBaseline() {
  try {
    return JSON.parse(await readFile(baselinePath, "utf8")).files ?? {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

const ruleHelp = {
  color: "use a --dsw-* color token",
  "font-size": "use a --dsw-font-*-font-size token or --dsh-content-font-size",
  radius: "use a --dsw-radius-* token",
  shadow: "use --dsw-control-shadow or a --dsw-elevation-* token",
  duration: "use --dsw-duration-* with a --dsw-ease-* curve",
  "inline-svg": "use a Hugeicons Free icon via UiIcon, or add the glyph to ui-primitives/src/icons",
  "native-select": "use SelectField or Menu from ui-primitives",
};

async function main() {
  const update = process.argv.includes("--update");
  const { findingsByFile, dependencyViolations } = await scanRepository();
  const current = toCounts(findingsByFile);

  if (update) {
    const body = { files: current };
    await writeFile(baselinePath, `${JSON.stringify(body, null, 2)}\n`);
    console.log(`Updated ${relative(repositoryRoot, baselinePath)}.`);
    return;
  }

  const { regressions, stale } = compareToBaseline(current, await readBaseline());
  const messages = [];
  for (const { file, name, concern } of dependencyViolations) {
    messages.push(
      `${file}: ${name} overlaps the ${concern} row of DESIGN.md's library table; use that library or update the table.`,
    );
  }
  for (const { file, rule, count, allowed } of regressions) {
    const lines = findingsByFile[file]
      .filter((finding) => finding.rule === rule)
      .map((finding) => finding.line);
    const shown = lines.slice(0, 12).join(", ") + (lines.length > 12 ? ", ..." : "");
    messages.push(
      `${file}: ${count} ${rule} finding(s), baseline allows ${allowed} (lines ${shown}); ${ruleHelp[rule]}.`,
    );
  }
  if (stale.length > 0) {
    console.warn(
      `UI style baseline notice: tools/ui-style-baseline.json is stale for ${stale.length} entr${stale.length === 1 ? "y" : "ies"} ` +
        `(for example ${stale[0].file} ${stale[0].rule}: ${stale[0].allowed} -> ${stale[0].count}); ` +
        "run `node tools/check-ui-style.mjs --update` when convenient to lower the baseline.",
    );
  }

  if (messages.length > 0) {
    console.error(`UI style check failed (see DESIGN.md):\n${messages.join("\n")}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();

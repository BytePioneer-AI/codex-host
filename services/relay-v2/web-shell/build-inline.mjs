#!/usr/bin/env node
/**
 * Zero-dependency single-document inline builder for Relay v2 Web Shell.
 *
 * Compiles the readable source files (`index.html`, `styles.css`, `crypto.js`,
 * `mux.js`, `qr.js`, `boot.js`) into a single self-contained `embedded/index.html` while
 * `sw.js` remains standalone for Service Worker registration.
 *
 * Usage:
 *   node services/relay-v2/web-shell/build-inline.mjs
 *   node services/relay-v2/web-shell/build-inline.mjs --check
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(ROOT, "embedded");

function stripLocalImportsAndExports(source) {
  // Remove relative imports between sibling web-shell modules (single or multi-line).
  let out = source.replace(
    /^import\s+[\s\S]*?\s+from\s+["']\.\/(?:crypto|mux|qr|native-transport|account-signal|account-pair|boot)\.js["'];?\s*$/gm,
    "",
  );
  // Strip top-level `export ` modifiers while keeping declarations intact in module scope.
  out = out.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "");
  return out;
}

/**
 * Strip line-leading block comments (`/* ... *\/`), full-line `//` comments,
 * leading/trailing line indentation, and blank lines without touching regex or string literals.
 */
function compactJs(source) {
  const lines = [];
  let inBlockComment = false;
  for (const rawLine of source.split("\n")) {
    const trimmed = rawLine.trim();
    if (inBlockComment) {
      const endIdx = trimmed.indexOf("*/");
      if (endIdx !== -1) {
        inBlockComment = false;
        const rest = trimmed.slice(endIdx + 2).trim();
        if (rest && !rest.startsWith("//")) lines.push(rest);
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("/*")) {
      const endIdx = trimmed.indexOf("*/", 2);
      if (endIdx === -1) {
        inBlockComment = true;
      } else {
        const rest = trimmed.slice(endIdx + 2).trim();
        if (rest && !rest.startsWith("//")) lines.push(rest);
      }
      continue;
    }
    lines.push(trimmed);
  }
  return lines.join("\n");
}

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,>~])\s*/g, "$1")
    .replace(/;}/g, "}")
    .replace(/@media\(/g, "@media (")
    .replace(/and\(/g, "and (")
    .trim();
}

function checkJsSyntax(code, isModule) {
  execFileSync(process.execPath, [...(isModule ? ["--input-type=module"] : []), "--check"], {
    input: code,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

export function buildInlinedWebShell() {
  const htmlSrc = readFileSync(join(ROOT, "index.html"), "utf8");
  const cssSrc = readFileSync(join(ROOT, "styles.css"), "utf8");
  const cryptoSrc = readFileSync(join(ROOT, "crypto.js"), "utf8");
  const muxSrc = readFileSync(join(ROOT, "mux.js"), "utf8");
  const qrSrc = readFileSync(join(ROOT, "qr.js"), "utf8");
  const nativeTransportSrc = readFileSync(join(ROOT, "native-transport.js"), "utf8");
  const accountPairSrc = readFileSync(join(ROOT, "account-pair.js"), "utf8");
  const accountSignalSrc = readFileSync(join(ROOT, "account-signal.js"), "utf8");
  const bootSrc = readFileSync(join(ROOT, "boot.js"), "utf8");
  const swSrc = readFileSync(join(ROOT, "sw.js"), "utf8");

  const combinedModuleJs = compactJs(
    [
      stripLocalImportsAndExports(cryptoSrc),
      stripLocalImportsAndExports(muxSrc),
      stripLocalImportsAndExports(qrSrc),
      stripLocalImportsAndExports(nativeTransportSrc),
      stripLocalImportsAndExports(accountPairSrc),
      stripLocalImportsAndExports(accountSignalSrc),
      stripLocalImportsAndExports(bootSrc),
    ].join("\n"),
  );
  checkJsSyntax(combinedModuleJs, true);

  const compactedSwJs = compactJs(swSrc);
  checkJsSyntax(compactedSwJs, false);

  const minifiedCss = minifyCss(cssSrc);
  const safeInlineJs = combinedModuleJs.replace(/<\/script/gi, "<\\/script");

  const stylesLinkRe =
    /<link\s+id="shell-styles"\s+rel="stylesheet"\s+href="\.?\/styles\.css"\s*\/?>/;
  const bootScriptRe = /<script\s+type="module"\s+src="\.?\/boot\.js"\s*><\/script>/;
  if (!stylesLinkRe.test(htmlSrc)) {
    throw new Error("Could not find #shell-styles link tag in index.html");
  }
  if (!bootScriptRe.test(htmlSrc)) {
    throw new Error("Could not find boot.js module script tag in index.html");
  }

  let inlinedHtml = htmlSrc
    .replace(
      /\s*<link\s+rel="modulepreload"\s+href="\.?\/(?:boot|mux|crypto|qr|native-transport|account-signal|account-pair)\.js"\s*\/?>/g,
      "",
    )
    .replace(stylesLinkRe, `<style id="shell-styles">${minifiedCss}</style>`)
    .replace(bootScriptRe, () => `<script type="module">\n${safeInlineJs}\n</script>`);

  // Compact whitespace in the static HTML shell outside <style> and <script>.
  const styleStart = inlinedHtml.indexOf('<style id="shell-styles">');
  const styleEnd = inlinedHtml.indexOf("</style>", styleStart) + "</style>".length;
  const scriptStart = inlinedHtml.indexOf('<script type="module">');
  const headPrefix = inlinedHtml
    .slice(0, styleStart)
    .replace(/>\s+</g, "><")
    .replace(/\s{2,}/g, " ")
    .trim();
  const styleBlock = inlinedHtml.slice(styleStart, styleEnd);
  const middleBody = inlinedHtml
    .slice(styleEnd, scriptStart)
    .replace(/>\s+</g, "><")
    .replace(/\s{2,}/g, " ")
    .trim();
  const scriptAndTail = inlinedHtml
    .slice(scriptStart)
    .replace(/<\/script>\s*<\/body>\s*<\/html>\s*$/, "</script></body></html>\n");
  const compactDoc = `${headPrefix}${styleBlock}${middleBody}${scriptAndTail}`;
  inlinedHtml = `<!doctype html>\n<!-- prettier-ignore -->\n${compactDoc.replace(/^<!doctype html>/i, "")}`;

  return {
    indexHtml: inlinedHtml,
    swJs: swSrc,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const checkOnly = process.argv.includes("--check");
  const { indexHtml, swJs } = buildInlinedWebShell();
  const outIndex = join(OUT_DIR, "index.html");

  if (checkOnly) {
    const currentIndex = readFileSync(outIndex, "utf8");
    if (currentIndex !== indexHtml) {
      console.error(
        "services/relay-v2/web-shell/embedded/index.html is out of date. Run: node services/relay-v2/web-shell/build-inline.mjs",
      );
      process.exit(1);
    }
    console.log("web-shell embedded/index.html is up to date.");
  } else {
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(outIndex, indexHtml, "utf8");
  }

  const indexRaw = Buffer.byteLength(indexHtml, "utf8");
  const indexGz = gzipSync(Buffer.from(indexHtml, "utf8"), { level: 9 }).byteLength;
  const swRaw = Buffer.byteLength(swJs, "utf8");
  const swGz = gzipSync(Buffer.from(swJs, "utf8"), { level: 9 }).byteLength;
  console.log(
    `embedded/index.html: ${indexRaw} B raw (${(indexRaw / 1024).toFixed(2)} KiB) | ${indexGz} B gzip (${(indexGz / 1024).toFixed(2)} KiB)`,
  );
  console.log(
    `standalone sw.js:    ${swRaw} B raw (${(swRaw / 1024).toFixed(2)} KiB) | ${swGz} B gzip (${(swGz / 1024).toFixed(2)} KiB)`,
  );
}

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const webUiRoot = path.resolve(import.meta.dirname, "../../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "vendor", ".turbo"]);

const FULL_ROUND_TOKENS = ["50%", "100%", "999px", "9999px", "radius-pill", "radius-full"];
const CIRCLE_SELECTOR_TOKENS = [
  "dot",
  "orb",
  "swatch",
  "radio",
  "globe",
  "burst",
  "portraitaura",
  "navbadge",
  "subsessionbadge",
  "triggereditbadge",
  "selectionmark",
  "clickring",
  "selectedbadge",
  "presetcheck",
  "resultbadge",
  "stepbadge",
  "updatedcheck",
  "mentionallbadge",
  "attachmenterrorbadge",
  "syncminilocalbadge",
];

function collectCssFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) collectCssFiles(fullPath, out);
    else if (entry.name.endsWith(".css")) out.push(fullPath);
  }
  return out;
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

function isCircularSelector(selector: string, body: string, radiusValue: string): boolean {
  const widthMatch = body.match(/(?:^|[;\s])(?:width|inline-size)\s*:\s*([^;]+)/);
  const heightMatch = body.match(/(?:^|[;\s])(?:height|block-size)\s*:\s*([^;]+)/);
  if (widthMatch && heightMatch && widthMatch[1]!.trim() === heightMatch[1]!.trim()) {
    return true;
  }
  if (radiusValue === "50%" || radiusValue === "100%") {
    return true;
  }
  const lowerSelector = selector.toLowerCase();
  if (lowerSelector.includes("divider") && !lowerSelector.includes("paramdivider")) {
    return false;
  }
  return (
    lowerSelector.includes("paramdivider") ||
    CIRCLE_SELECTOR_TOKENS.some((token) => lowerSelector.includes(token))
  );
}

describe("ui-theme corner-shape round pairing", () => {
  it("pairs corner-shape: round with full-round circular rules in apps/web-ui", () => {
    const violations: string[] = [];

    for (const filePath of collectCssFiles(webUiRoot).sort()) {
      const text = readFileSync(filePath, "utf8");
      const clean = stripCssComments(text);

      for (const match of clean.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
        const selector = match[1]!.trim().replace(/\s+/g, " ");
        const body = match[2]!;
        if (!body.includes("border-radius") || /corner-shape\s*:\s*round\b/.test(body)) {
          continue;
        }
        for (const brMatch of body.matchAll(/border-radius\s*:\s*([^;]+);/g)) {
          const radiusValue = brMatch[1]!.trim();
          if (!FULL_ROUND_TOKENS.some((token) => radiusValue.includes(token))) {
            continue;
          }
          if (isCircularSelector(selector, body, radiusValue)) {
            const line = text.slice(0, match.index ?? 0).split("\n").length;
            violations.push(`${path.relative(webUiRoot, filePath)}:${line} (${selector})`);
            break;
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

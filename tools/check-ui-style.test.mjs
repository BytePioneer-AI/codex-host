import { describe, expect, it } from "vitest";
import {
  compareToBaseline,
  countByRule,
  findOverlappingDependencies,
  scanCss,
  scanTsx,
} from "./check-ui-style.mjs";

const rulesOf = (findings) => findings.map(({ rule }) => rule);

describe("UI style scanning", () => {
  it.each([
    ["token values", ".a { color: var(--dsw-alias-label-primary); font-size: var(--x); }", []],
    ["literal color", ".a { color: #fff; }", ["color"]],
    ["literal color in a local custom property", ".a { --tint: rgb(0 0 0 / 4%); }", ["color"]],
    ["fallback inside var()", ".a { color: var(--dsw-static-neutral-00, #fff); }", []],
    [
      "nested fallback inside var()",
      ".a { color: var(--a, color-mix(in srgb, var(--b, #fff) 50%, #000)); transition: opacity var(--a, 140ms var(--b)); }",
      [],
    ],
    ["url fragment ID and CSS strings", '.a { fill: url(#fade); content: "#abc"; }', []],
    ["@import URL with fragment", '@import url("https://example.com/a.css#abc");', []],
    [
      "alpha mask gradients",
      ".a { -webkit-mask-image: linear-gradient(to bottom, #000, transparent); mask: radial-gradient(transparent, rgb(0 0 0 / 50%)); }",
      [],
    ],
    ["literal font size", ".a { font-size: 12.5px; }", ["font-size"]],
    ["zero and relative font size", ".a { font-size: 0px; font-size: 0.9em; }", []],
    ["literal radius", ".a { border-radius: 0 9999px 9999px 0; }", ["radius"]],
    ["zero and percentage radius", ".a { border-radius: 0; border-top-left-radius: 50%; }", []],
    ["literal shadow", ".a { box-shadow:\n  0 1px 2px black; }", ["shadow"]],
    [
      "keyword and zero transparent shadow",
      "@keyframes pulse { 100% { box-shadow: 0 0 0 0 transparent; } } .a { box-shadow: none; }",
      [],
    ],
    ["literal transition", ".a { transition: opacity 120ms ease; }", ["duration"]],
    [
      "token transition",
      ".a { transition: opacity var(--dsw-duration-fast) var(--dsw-ease-out); }",
      [],
    ],
    ["selectors and at-rule preludes", "@media (max-width: 600px) { a:hover { top: 0; } }", []],
    ["allow marker", ".a {\n  /* ui-style-allow: brand */\n  color: #ff5500;\n}", []],
    [
      "allow marker on closing line of multiline declaration",
      ".a {\n  background: linear-gradient(\n    #111,\n    #222\n  ); /* ui-style-allow: expressive */\n}",
      [],
    ],
  ])("%s", (_name, css, expected) => {
    expect(rulesOf(scanCss(css))).toEqual(expected);
  });

  it("reports the declaration line", () => {
    expect(scanCss(".a {\n  top: 0;\n  color: #000;\n}")).toEqual([{ rule: "color", line: 3 }]);
  });

  it("flags inline icons and native selects unless allowed or in comments/strings", () => {
    const source = [
      "/** zero native `<select>` — uses SelectField */",
      "// never inline <svg> here",
      'const sample = "<svg width=16></svg>";',
      "const note = `avoid <select> elements`;",
      "<p>Don't</p><select value={v}><option>can't</option></select>",
      "<svg viewBox='0 0 16 16' xmlns=\"http://www.w3.org/2000/svg\">",
      "<svg",
      "  viewBox='0 0 16 16'",
      "/>",
      "<select",
      "  value={v}",
      "/>",
      "{/* ui-style-allow: chart canvas */}",
      "<svg width={4} />",
    ].join("\n");
    expect(scanTsx(source)).toEqual([
      { rule: "native-select", line: 5 },
      { rule: "inline-svg", line: 6 },
      { rule: "inline-svg", line: 7 },
      { rule: "native-select", line: 10 },
    ]);
  });

  it("rejects libraries that overlap the library table", () => {
    expect(
      findOverlappingDependencies({
        dependencies: {
          "@hugeicons/react": "^1.0.0",
          "@hugeicons/core-free-icons": "^4.0.0",
          "lucide-react": "^1.0.0",
          "framer-motion": "^12.0.0",
        },
        devDependencies: { tailwindcss: "^4.0.0" },
      }),
    ).toEqual([
      { name: "lucide-react", concern: "icons" },
      { name: "framer-motion", concern: "animation" },
      { name: "tailwindcss", concern: "components and styling" },
    ]);
  });
});

describe("UI style baseline", () => {
  const baseline = { "a.css": { color: 2 }, "gone.css": { radius: 1 } };

  it("fails files that grow past the baseline and new files with findings", () => {
    const current = {
      "a.css": countByRule([{ rule: "color" }, { rule: "color" }, { rule: "color" }]),
      "gone.css": { radius: 1 },
      "new.css": { shadow: 1 },
    };
    expect(compareToBaseline(current, baseline)).toEqual({
      regressions: [
        { file: "a.css", rule: "color", count: 3, allowed: 2 },
        { file: "new.css", rule: "shadow", count: 1, allowed: 0 },
      ],
      stale: [],
    });
  });

  it("reports a stale baseline separately without regressions once findings are removed", () => {
    expect(compareToBaseline({ "a.css": { color: 1 } }, baseline)).toEqual({
      regressions: [],
      stale: [
        { file: "a.css", rule: "color", count: 1, allowed: 2 },
        { file: "gone.css", rule: "radius", count: 0, allowed: 1 },
      ],
    });
  });
});

import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { hoverGatePostcssPlugin } from "../hover-gate-postcss.ts";

/** Collapse formatting so the tests compare rules, not whitespace. */
function squash(css: string): string {
  return css
    .replace(/\s+/gu, " ")
    .replace(/\s*([{};])\s*/gu, "$1")
    .trim();
}

async function transformCss(input: string): Promise<string> {
  const result = await postcss([hoverGatePostcssPlugin()]).process(input, { from: undefined });
  return squash(result.css);
}

describe("hoverGatePostcssPlugin", () => {
  it("wraps plain :hover rules and merges neighbouring ones into one block", async () => {
    const output = await transformCss(`
.button { color: red; }
.button:hover { background: gray; }
.row:hover .actions { opacity: 1; }
`);
    expect(output).toBe(
      ".button{color: red;}@media (hover: hover){.button:hover{background: gray;}.row:hover .actions{opacity: 1;}}",
    );
  });

  it("keeps :active and :focus selectors ungated when they share a rule with :hover", async () => {
    const output = await transformCss(
      `.chip:hover, .chip:focus-visible, .chip:active { box-shadow: none; }`,
    );
    expect(output).toBe(
      ".chip:focus-visible, .chip:active{box-shadow: none;}@media (hover: hover){.chip:hover{box-shadow: none;}}",
    );
  });

  it("splits mixed :is() groups so the non-hover alternatives still apply on touch", async () => {
    const output = await transformCss(
      `.row:is(:hover, [aria-expanded="true"]) .diff { color: green; }`,
    );
    expect(output).toBe(
      '.row:is([aria-expanded="true"]) .diff{color: green;}@media (hover: hover){.row:is(:hover) .diff{color: green;}}',
    );
  });

  it("leaves rules already behind a hover media query, :not(:hover) and other pseudos alone", async () => {
    const input = `
@media (hover: hover) and (pointer: fine) { .a:hover { color: red; } }
@media (any-hover: hover) { .b:hover { color: red; } }
@media (hover: none) { .c:hover { color: red; } }
.d:not(:hover, :focus-within) .e { opacity: 0; }
.f:hover-ish, .g:active { color: blue; }
`;
    expect(await transformCss(input)).toBe(squash(input));
  });

  it("nests the gate inside other at-rules", async () => {
    const output = await transformCss(`@media (max-width: 640px) { .tab:hover { color: red; } }`);
    expect(output).toBe(
      "@media (max-width: 640px){@media (hover: hover){.tab:hover{color: red;}}}",
    );
  });
});

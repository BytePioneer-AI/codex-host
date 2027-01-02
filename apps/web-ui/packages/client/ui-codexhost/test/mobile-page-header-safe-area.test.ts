import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const clientDir = path.resolve(import.meta.dirname, "../src/client");

function readCss(relativePath) {
  return readFileSync(path.join(clientDir, relativePath), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^\${}()|[\]\\]/gu, "\\$&");
}

function ruleBody(css, selector) {
  const match = css.match(
    new RegExp("(?:^|\\})\\s*" + escapeRegExp(selector) + "\\s*\\{([^}]*)\\}", "u"),
  );
  expect(match, "missing rule " + selector).not.toBeNull();
  return match?.[1] ?? "";
}

// Plugin Center phone header: the head row reserves max(52px, safe area + 48px) and the
// page inside the panel adds 8px, so its close button starts 8px below that reserve.
const pluginsCss = readCss("PluginsSection.module.css");
const pluginReserve = "max(52px, env(safe-area-inset-top) + 48px)";
const pageReserve = "max(52px, env(safe-area-inset-top, 0px) + 48px)";
const alignedTop = "calc(" + pageReserve + " + 8px)";
// Schedules starts its title line 9px lower so the 26px title centers on the 44px close button.
const schedulesTop = "calc(" + pageReserve + " + 17px)";

const pages = [
  {
    name: "Roles",
    css: readCss("roles/RolesPage.module.css"),
    header: ":global([data-phone]) .header",
    scroller: ".page",
  },
  {
    name: "Schedules",
    css: readCss("schedules/SchedulesPage.module.css"),
    header: ":global([data-phone]) .header",
    scroller: ".page",
  },
  {
    name: "Import sessions",
    css: readCss("ImportPage.module.css"),
    header: ":global([data-phone]) .page:not(.embedded) .header",
    scroller: ".page:not(.embedded)",
  },
  {
    name: "Artifacts library",
    css: readCss("artifacts/library/ArtifactsLibraryPage.module.css"),
    header: ":global([data-phone]) .header",
    scroller: ".scroller",
  },
];

describe("phone page headers clear the status bar and the floating menu button (#3768)", () => {
  it("keeps the Plugin Center safe-area reserve that the other pages align to", () => {
    expect(ruleBody(pluginsCss, ":global([data-phone]) .head")).toContain(
      "padding-top: max(52px, calc(env(safe-area-inset-top) + 48px));",
    );
  });

  it.each(pages)(
    "$name starts its phone header level with the Plugin Center",
    ({ name, css, header }) => {
      const expected = name === "Schedules" ? schedulesTop : alignedTop;
      expect(ruleBody(css, header)).toContain("padding-top: " + expected + ";");
    },
  );

  it.each(pages)(
    "$name covers the status bar strip while its phone content scrolls",
    ({ css, scroller }) => {
      const cover = ruleBody(css, ":global([data-phone]) " + scroller + "::before");
      expect(cover).toMatch(/position:\s*sticky;/u);
      expect(cover).toMatch(/top:\s*0;/u);
      expect(cover).toMatch(/height:\s*env\(safe-area-inset-top,\s*0px\);/u);
      expect(cover).toMatch(/margin-bottom:\s*calc\(-1 \* env\(safe-area-inset-top,\s*0px\)\);/u);
    },
  );

  it("keeps the Schedules actions and close button on the phone title row", () => {
    const header = ruleBody(pages[1].css, ":global([data-phone]) .header");
    expect(header).toMatch(/flex-direction:\s*row;/u);
  });

  it("moves the Artifacts close button onto the phone title row and drops the menu-button indent", () => {
    const css = pages[3].css;
    const header = ruleBody(css, ":global([data-phone]) .header");
    expect(header).toMatch(/padding-left:\s*0;/u);
    const close = ruleBody(css, ":global([data-phone]) .headerActions > [data-panel-close]");
    expect(close).toMatch(/position:\s*absolute;/u);
    expect(close).toContain("top: " + alignedTop + ";");
  });
});

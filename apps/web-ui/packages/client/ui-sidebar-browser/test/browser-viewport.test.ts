import { describe, expect, it } from "vitest";
import {
  ADAPTIVE_VIEWPORT_VALUE,
  BROWSER_VIEWPORT_MAX,
  BROWSER_VIEWPORT_MIN,
  BROWSER_VIEWPORT_PRESETS,
  computeBrowserViewportFit,
  createCustomViewportTemplate,
  customViewportSettingValue,
  decodeBrowserViewportSetting,
  encodeBrowserViewportSelection,
  isValidBrowserViewportDimension,
  nextCustomViewportTemplateId,
  normalizeCustomViewports,
  parseBrowserViewportDimensionInput,
  removeCustomViewportTemplate,
  resolveBrowserViewportSelection,
  resolveBrowserViewportSetting,
  upsertCustomViewportTemplate,
  type BrowserCustomViewportTemplate,
} from "../src/browser-viewport.ts";

const TEMPLATES: readonly BrowserCustomViewportTemplate[] = [
  { id: "custom-1", name: "Laptop", width: 1440, height: 900 },
];

describe("browser viewport presets and custom templates", () => {
  it("offers adaptive plus the required common device presets", () => {
    expect(BROWSER_VIEWPORT_PRESETS.map((preset) => `${preset.width}x${preset.height}`)).toEqual([
      "1920x1080",
      "1440x900",
      "1280x720",
      "768x1024",
      "390x844",
    ]);
  });

  it("decodes adaptive, presets, and custom templates with safe fallbacks", () => {
    expect(decodeBrowserViewportSetting(undefined, [])).toEqual({ kind: "adaptive" });
    expect(decodeBrowserViewportSetting("unknown", TEMPLATES)).toEqual({ kind: "adaptive" });
    expect(decodeBrowserViewportSetting("custom:missing", TEMPLATES)).toEqual({ kind: "adaptive" });
    expect(decodeBrowserViewportSetting("1440x900", [])).toEqual({
      kind: "preset",
      id: "1440x900",
      width: 1440,
      height: 900,
    });
    expect(decodeBrowserViewportSetting("custom:custom-1", TEMPLATES)).toEqual({
      kind: "custom",
      id: "custom-1",
      name: "Laptop",
      width: 1440,
      height: 900,
    });
    expect(resolveBrowserViewportSetting("390x844", [])).toEqual({
      kind: "fixed",
      width: 390,
      height: 844,
    });
    expect(resolveBrowserViewportSelection({ kind: "adaptive" })).toEqual({ kind: "adaptive" });
    expect(encodeBrowserViewportSelection({ kind: "adaptive" })).toBe(ADAPTIVE_VIEWPORT_VALUE);
    expect(
      encodeBrowserViewportSelection({
        kind: "custom",
        id: "custom-1",
        name: "Laptop",
        width: 1440,
        height: 900,
      }),
    ).toBe(customViewportSettingValue("custom-1"));
  });

  it("validates integer pixel bounds for custom sizes", () => {
    expect(isValidBrowserViewportDimension(BROWSER_VIEWPORT_MIN)).toBe(true);
    expect(isValidBrowserViewportDimension(BROWSER_VIEWPORT_MAX)).toBe(true);
    expect(isValidBrowserViewportDimension(BROWSER_VIEWPORT_MIN - 1)).toBe(false);
    expect(isValidBrowserViewportDimension(BROWSER_VIEWPORT_MAX + 1)).toBe(false);
    expect(isValidBrowserViewportDimension(1280.5)).toBe(false);
    expect(parseBrowserViewportDimensionInput(" 1440 ")).toBe(1440);
    expect(parseBrowserViewportDimensionInput("1440.5")).toBeUndefined();
    expect(parseBrowserViewportDimensionInput("abc")).toBeUndefined();
    expect(parseBrowserViewportDimensionInput("")).toBeUndefined();
  });

  it("creates, edits, and deletes named custom templates", () => {
    const created = createCustomViewportTemplate(TEMPLATES, {
      name: " Tablet ",
      width: 768,
      height: 1024,
    });
    expect(created).toEqual({
      ok: true,
      template: { id: "custom-2", name: "Tablet", width: 768, height: 1024 },
    });
    if (!created.ok) throw new Error("expected valid template");
    const updated = upsertCustomViewportTemplate(TEMPLATES, {
      ...created.template,
      name: "Tablet portrait",
      height: 1000,
    });
    expect(updated).toHaveLength(2);
    expect(updated[1]).toEqual({
      id: "custom-2",
      name: "Tablet portrait",
      width: 768,
      height: 1000,
    });
    expect(removeCustomViewportTemplate(updated, "custom-1")).toEqual([updated[1]]);
    expect(nextCustomViewportTemplateId([{ ...TEMPLATES[0]!, id: "custom-1" }])).toBe("custom-2");
    expect(createCustomViewportTemplate(TEMPLATES, { name: " ", width: 800, height: 600 })).toEqual(
      { ok: false, reason: "name" },
    );
    expect(
      createCustomViewportTemplate(TEMPLATES, { name: "Small", width: 119, height: 600 }),
    ).toEqual({ ok: false, reason: "dimensions" });
    expect(
      normalizeCustomViewports([
        ...TEMPLATES,
        { id: "custom-1", name: "Duplicate", width: 800, height: 600 },
        { id: "bad", name: "Bad", width: 10, height: 600 },
        null,
      ]),
    ).toEqual(TEMPLATES);
  });
});

describe("computeBrowserViewportFit", () => {
  it("scales down proportionally to fit and centers the viewport", () => {
    expect(computeBrowserViewportFit(1440, 900, 640, 860)).toEqual({
      scale: 640 / 1440,
      displayWidth: 640,
      displayHeight: 400,
      offsetX: 0,
      offsetY: 230,
    });
    expect(computeBrowserViewportFit(390, 844, 640, 700)).toEqual({
      scale: 700 / 844,
      displayWidth: 323,
      displayHeight: 700,
      offsetX: 159,
      offsetY: 0,
    });
  });

  it("keeps smaller viewports at 1:1 and centered without upscaling", () => {
    expect(computeBrowserViewportFit(390, 844, 640, 900)).toEqual({
      scale: 1,
      displayWidth: 390,
      displayHeight: 844,
      offsetX: 125,
      offsetY: 28,
    });
  });

  it("handles tiny and unmeasured containers without cropping", () => {
    const tiny = computeBrowserViewportFit(1920, 1080, 80, 60);
    expect(tiny.scale).toBeCloseTo(80 / 1920, 6);
    expect(tiny.displayWidth).toBe(80);
    expect(tiny.displayHeight).toBe(45);
    expect(tiny.offsetX).toBe(0);
    expect(tiny.offsetY).toBe(8);
    expect(computeBrowserViewportFit(1280, 720, 0, 0)).toEqual({
      scale: 1,
      displayWidth: 1280,
      displayHeight: 720,
      offsetX: 0,
      offsetY: 0,
    });
  });
});

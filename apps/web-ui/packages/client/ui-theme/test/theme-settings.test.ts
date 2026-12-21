import { describe, expect, it } from "vitest";
import Schema from "@deepseek-ai/schemastery";

import { bootThemeInjections } from "../src/boot-theme.ts";
import {
  ACCENT_COLOR_PRESETS,
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_REDUCED_MOTION,
  DEFAULT_UI_FONT_STACK,
  FONT_NAME_MAX_LENGTH,
  getAccentSwatchColor,
  isReducedMotionPreference,
  normalizeAccentColor,
  normalizeFontName,
  normalizeReducedMotion,
  parseAccentColorInput,
  parseFontNameInput,
  REDUCED_MOTION_ATTRIBUTE,
  REDUCED_MOTION_SOURCE_ATTRIBUTE,
  resolveAccentColorTokens,
  serializeCssFontName,
  ThemeSettingsSchema,
} from "../src/theme-settings.ts";

describe("ui-theme font settings", () => {
  it("preserves legacy theme documents without font, accent, or reducedMotion fields", () => {
    const legacy = ThemeSettingsSchema({ preference: "dark", fontSize: 16 });
    expect(legacy).toEqual({
      preference: "dark",
      fontSize: 16,
      uiFont: "",
      codeFont: "",
      accentColor: DEFAULT_ACCENT_COLOR,
      reducedMotion: DEFAULT_REDUCED_MOTION,
    });
  });

  it("accepts single local font names including CJK and unwraps matching quotes", () => {
    expect(parseFontNameInput("  Maple Mono  ")).toEqual({ ok: true, value: "Maple Mono" });
    expect(parseFontNameInput('"JetBrains Mono"')).toEqual({ ok: true, value: "JetBrains Mono" });
    expect(parseFontNameInput("'PingFang SC'")).toEqual({ ok: true, value: "PingFang SC" });
    expect(parseFontNameInput("思源黑体")).toEqual({ ok: true, value: "思源黑体" });
    expect(parseFontNameInput("M+ 1m")).toEqual({ ok: true, value: "M+ 1m" });
    expect(parseFontNameInput("   ")).toEqual({ ok: true, value: "" });
    expect(parseFontNameInput("")).toEqual({ ok: true, value: "" });
  });

  it.each([
    "a".repeat(FONT_NAME_MAX_LENGTH + 1),
    "Maple Mono; color: red",
    "Maple {Mono}",
    "Maple Mono, sans-serif",
    "Maple\\Mono",
    'Maple "Mono"',
    "Maple\nMono",
    "Maple\u0000Mono",
    "</script><img src=x onerror=alert(1)>",
  ])("rejects unsafe or overlong font input and falls back to default: %j", (invalid) => {
    expect(parseFontNameInput(invalid)).toEqual({ ok: false });
    expect(normalizeFontName(invalid)).toBe("");
    expect(serializeCssFontName(invalid)).toBeUndefined();
    expect(buildUiFontFamilyStack(invalid)).toBeUndefined();
    expect(buildCodeFontFamilyStack(invalid)).toBeUndefined();
    expect(() => ThemeSettingsSchema({ uiFont: invalid })).toThrow();
    expect(() => ThemeSettingsSchema({ codeFont: invalid })).toThrow();
  });

  it("serializes safe CSS font stacks preserving built-in CJK fallbacks", () => {
    expect(serializeCssFontName("Maple Mono")).toBe('"Maple Mono"');
    expect(buildUiFontFamilyStack("Maple Mono")).toBe(`"Maple Mono", ${DEFAULT_UI_FONT_STACK}`);
    expect(buildCodeFontFamilyStack("JetBrains Mono")).toBe(
      `"JetBrains Mono", ${DEFAULT_CODE_FONT_STACK}`,
    );
    expect(buildUiFontFamilyStack("")).toBeUndefined();
    expect(buildCodeFontFamilyStack("   ")).toBeUndefined();
    expect(DEFAULT_UI_FONT_STACK).toContain('"PingFang SC"');
    expect(DEFAULT_UI_FONT_STACK).toContain('"Microsoft YaHei"');
    expect(DEFAULT_CODE_FONT_STACK).toContain('"PingFang SC"');
    expect(DEFAULT_CODE_FONT_STACK).toContain('"Microsoft YaHei"');
  });

  it("round-trips ThemeSettingsSchema through JSON serialization", () => {
    const rehydrated = new Schema(ThemeSettingsSchema.toJSON() as Schema);
    expect(
      rehydrated({
        preference: "light",
        fontSize: 15,
        uiFont: "Inter",
        codeFont: "Fira Code",
        accentColor: "purple",
        reducedMotion: "reduce",
      }),
    ).toEqual({
      preference: "light",
      fontSize: 15,
      uiFont: "Inter",
      codeFont: "Fira Code",
      accentColor: "purple",
      reducedMotion: "reduce",
    });
    expect(rehydrated({ preference: "dark" })).toEqual({
      preference: "dark",
      fontSize: 14,
      uiFont: "",
      codeFont: "",
      accentColor: "default",
      reducedMotion: "system",
    });
  });

  it("validates reducedMotion preferences and emits boot attributes", () => {
    expect(isReducedMotionPreference("system")).toBe(true);
    expect(isReducedMotionPreference("reduce")).toBe(true);
    expect(isReducedMotionPreference("invalid")).toBe(false);
    expect(normalizeReducedMotion("reduce")).toBe("reduce");
    expect(normalizeReducedMotion("other")).toBe("system");
    expect(() => ThemeSettingsSchema({ reducedMotion: "invalid" as never })).toThrow();

    const systemBoot = bootThemeInjections("dark", 15)[1]?.text ?? "";
    expect(systemBoot).toContain(REDUCED_MOTION_SOURCE_ATTRIBUTE);
    expect(systemBoot).toContain(REDUCED_MOTION_ATTRIBUTE);
    expect(systemBoot).toContain("prefers-reduced-motion: reduce");
    expect(systemBoot).toContain("codexhost.web.preferences.v1:ui-theme");

    const forcedBoot = bootThemeInjections("dark", 15, "", "", "default", "reduce")[1]?.text ?? "";
    expect(forcedBoot).toContain('let reducedMotion = "reduce"');
    expect(forcedBoot).toContain("reducedMotion === 'reduce'");
  });

  it("validates accent color presets and custom hex values", () => {
    for (const preset of ACCENT_COLOR_PRESETS) {
      expect(parseAccentColorInput(preset)).toEqual({ ok: true, value: preset });
      expect(normalizeAccentColor(preset)).toBe(preset);
      expect(getAccentSwatchColor(preset)).toMatch(/^#[0-9a-f]{6}$/u);
    }
    expect(parseAccentColorInput(" #3A83F7 ")).toEqual({ ok: true, value: "#3a83f7" });
    expect(parseAccentColorInput("")).toEqual({ ok: true, value: "default" });
    expect(parseAccentColorInput("#fff")).toEqual({ ok: false });
    expect(parseAccentColorInput("red")).toEqual({ ok: false });
    expect(parseAccentColorInput("#123456; color: red")).toEqual({ ok: false });
    expect(normalizeAccentColor("bad-value")).toBe("default");
    expect(() => ThemeSettingsSchema({ accentColor: "not-a-color" as never })).toThrow();

    const defaultLight = resolveAccentColorTokens("default", "light");
    expect(defaultLight["--dsw-specific-bubble"]).toBe("#e8f3fe");
    expect(defaultLight["--dsw-specific-bubble-text"]).toBe("#0c274a");
    expect(defaultLight["--dsw-alias-button-primary-fill"]).toBe("#2c67c5");
    expect(defaultLight["--dsw-alias-label-primary-foreground"]).toBe("#ffffff");

    const defaultDark = resolveAccentColorTokens("default", "dark");
    expect(defaultDark["--dsw-specific-bubble"]).toBe("#173e76");
    expect(defaultDark["--dsw-specific-bubble-text"]).toBe("#f6fafe");
    expect(defaultDark["--dsw-alias-button-primary-fill"]).toBe("#3a83f7");
    expect(defaultDark["--dsw-alias-label-primary-foreground"]).toBe("#ffffff");

    const greenLight = resolveAccentColorTokens("green", "light");
    expect(greenLight["--dsw-alias-button-primary-fill"]).toBe("#53b559");
    expect(greenLight["--dsw-alias-label-primary-foreground"]).toBe("#ffffff");

    const yellowLight = resolveAccentColorTokens("yellow", "light");
    expect(yellowLight["--dsw-alias-button-primary-fill"]).toBe("#f6c543");
    expect(yellowLight["--dsw-alias-label-primary-foreground"]).toBe("#1a1c1f");

    const customLight = resolveAccentColorTokens("#10b981", "light");
    expect(customLight["--dsw-alias-state-business-primary"]).toBe("#10b981");
    expect(customLight["--dsw-alias-button-primary-fill"]).toBe("#10b981");
    expect(customLight["--dsw-specific-bubble"]).toContain("#10b981");
    expect(
      resolveAccentColorTokens("#f8fafc", "light")["--dsw-alias-label-primary-foreground"],
    ).toBe("#1a1c1f");
  });

  it("injects custom font and accent CSS variables only when configured", () => {
    const defaultScript = bootThemeInjections("dark", 15)[1]?.text ?? "";
    expect(defaultScript).not.toContain("--dsw-font-family");
    expect(defaultScript).not.toContain("--dsh-ui-font-family");
    expect(defaultScript).not.toContain("--ds-font-family-code");
    expect(defaultScript).not.toContain("dshAccentColor");

    const customScript =
      bootThemeInjections("dark", 15, "Maple Mono", "JetBrains Mono", "green")[1]?.text ?? "";
    expect(customScript).toContain("--dsw-font-family");
    expect(customScript).toContain("--dsh-ui-font-family");
    expect(customScript).toContain('\\"Maple Mono\\"');
    expect(customScript).toContain("--ds-font-family-code");
    expect(customScript).toContain('\\"JetBrains Mono\\"');
    expect(customScript).toContain("dshAccentColor");
    expect(customScript).toContain("#def3e5");
    expect(customScript).toContain("#2c6732");

    const unsafeScript =
      bootThemeInjections("light", 14, "</script><img src=x onerror=alert(1)>", "Bad{Font}")[1]
        ?.text ?? "";
    expect(unsafeScript).not.toContain("--dsw-font-family");
    expect(unsafeScript).not.toContain("--dsh-ui-font-family");
    expect(unsafeScript).not.toContain("--ds-font-family-code");
    expect(unsafeScript.toLowerCase()).not.toContain("</script");
  });
});

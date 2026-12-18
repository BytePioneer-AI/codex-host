import { describe, expect, it } from "vitest";
import Schema from "@deepseek-ai/schemastery";

import { bootThemeInjections } from "../src/boot-theme.ts";
import {
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_UI_FONT_STACK,
  FONT_NAME_MAX_LENGTH,
  normalizeFontName,
  parseFontNameInput,
  serializeCssFontName,
  ThemeSettingsSchema,
} from "../src/theme-settings.ts";

describe("ui-theme font settings", () => {
  it("preserves legacy theme documents without font fields", () => {
    const legacy = ThemeSettingsSchema({ preference: "dark", fontSize: 16 });
    expect(legacy).toEqual({
      preference: "dark",
      fontSize: 16,
      uiFont: "",
      codeFont: "",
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
      rehydrated({ preference: "light", fontSize: 15, uiFont: "Inter", codeFont: "Fira Code" }),
    ).toEqual({
      preference: "light",
      fontSize: 15,
      uiFont: "Inter",
      codeFont: "Fira Code",
    });
    expect(rehydrated({ preference: "dark" })).toEqual({
      preference: "dark",
      fontSize: 14,
      uiFont: "",
      codeFont: "",
    });
  });

  it("injects custom font CSS variables only when configured", () => {
    const defaultScript = bootThemeInjections("dark", 15)[1]?.text ?? "";
    expect(defaultScript).toContain("document.documentElement.classList.toggle('dark', dark)");
    expect(defaultScript).toContain("document.body.toggleAttribute('data-ds-dark-theme', dark)");
    expect(defaultScript).not.toContain("--dsw-font-family");
    expect(defaultScript).not.toContain("--dsh-ui-font-family");
    expect(defaultScript).not.toContain("--ds-font-family-code");

    const customScript =
      bootThemeInjections("dark", 15, "Maple Mono", "JetBrains Mono")[1]?.text ?? "";
    expect(customScript).toContain("--dsw-font-family");
    expect(customScript).toContain("--dsh-ui-font-family");
    expect(customScript).toContain('\\"Maple Mono\\"');
    expect(customScript).toContain("--ds-font-family-code");
    expect(customScript).toContain('\\"JetBrains Mono\\"');

    const unsafeScript =
      bootThemeInjections("light", 14, "</script><img src=x onerror=alert(1)>", "Bad{Font}")[1]
        ?.text ?? "";
    expect(unsafeScript).not.toContain("--dsw-font-family");
    expect(unsafeScript).not.toContain("--dsh-ui-font-family");
    expect(unsafeScript).not.toContain("--ds-font-family-code");
    expect(unsafeScript.toLowerCase()).not.toContain("</script");
  });
});

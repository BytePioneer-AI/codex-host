import { describe, expect, it, vi } from "vitest";
import Schema from "@deepseek-ai/schemastery";

import { bootThemeInjections } from "../src/boot-theme.ts";
import { installThemeStyles } from "../src/client/styles.ts";
import {
  ACCENT_COLOR_PRESETS,
  APP_ICON_PRESETS,
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_APP_ICON,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_MENU_BAR_ICON_STYLE,
  DEFAULT_UI_FONT_STACK,
  FONT_NAME_MAX_LENGTH,
  getAccentSwatchColor,
  getAppIconDataUri,
  MENU_BAR_ICON_STYLES,
  normalizeAccentColor,
  normalizeAppIcon,
  normalizeFontName,
  normalizeMenuBarIconStyle,
  parseAccentColorInput,
  parseFontNameInput,
  resolveAccentColorTokens,
  serializeCssFontName,
  ThemeSettingsSchema,
} from "../src/theme-settings.ts";

describe("ui-theme font settings", () => {
  it("preserves legacy theme documents without font or accent fields", () => {
    const legacy = ThemeSettingsSchema({ preference: "dark", fontSize: 16 });
    expect(legacy).toEqual({
      preference: "dark",
      fontSize: 16,
      uiFont: "",
      codeFont: "",
      accentColor: DEFAULT_ACCENT_COLOR,
      appIcon: DEFAULT_APP_ICON,
      menuBarIconStyle: DEFAULT_MENU_BAR_ICON_STYLE,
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
    expect(DEFAULT_UI_FONT_STACK).toContain('"Segoe UI Variable"');
    expect(DEFAULT_UI_FONT_STACK).toContain('"Segoe UI"');
    expect(DEFAULT_UI_FONT_STACK).toContain('"PingFang SC"');
    expect(DEFAULT_UI_FONT_STACK).toContain('"Microsoft YaHei UI"');
    expect(DEFAULT_UI_FONT_STACK).toContain('"Microsoft YaHei"');
    expect(DEFAULT_CODE_FONT_STACK.startsWith('"JetBrains Mono",')).toBe(true);
    expect(DEFAULT_CODE_FONT_STACK).toContain('"Cascadia Mono"');
    expect(DEFAULT_CODE_FONT_STACK).toContain("Consolas");
    expect(DEFAULT_CODE_FONT_STACK).toContain('"PingFang SC"');
    expect(DEFAULT_CODE_FONT_STACK).toContain('"Microsoft YaHei UI"');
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
        appIcon: "otter-wave",
        menuBarIconStyle: "white",
      }),
    ).toEqual({
      preference: "light",
      fontSize: 15,
      uiFont: "Inter",
      codeFont: "Fira Code",
      accentColor: "purple",
      appIcon: "otter-wave",
      menuBarIconStyle: "white",
    });
    expect(rehydrated({ preference: "dark" })).toEqual({
      preference: "dark",
      fontSize: 14,
      uiFont: "",
      codeFont: "",
      accentColor: "default",
      appIcon: DEFAULT_APP_ICON,
      menuBarIconStyle: DEFAULT_MENU_BAR_ICON_STYLE,
    });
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

  it("derives legible tinted button labels for presets and custom hex colors", () => {
    expect(resolveAccentColorTokens("yellow", "light")["--dsw-alias-button-tinted-label"]).toBe(
      "#95611f",
    );
    expect(resolveAccentColorTokens("yellow", "dark")["--dsw-alias-button-tinted-label"]).toBe(
      "#f9dc78",
    );
    expect(resolveAccentColorTokens("black", "light")["--dsw-alias-button-tinted-label"]).toBe(
      "#1a1c1f",
    );
    expect(resolveAccentColorTokens("black", "dark")["--dsw-alias-button-tinted-label"]).toBe(
      "#e5e5e5",
    );

    const parseRgb = (hex: string): [number, number, number] => [
      Number.parseInt(hex.slice(1, 3), 16) / 255,
      Number.parseInt(hex.slice(3, 5), 16) / 255,
      Number.parseInt(hex.slice(5, 7), 16) / 255,
    ];
    const luminance = ([r, g, b]: [number, number, number]): number => {
      const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const contrast = (a: [number, number, number], b: [number, number, number]): number => {
      const la = luminance(a);
      const lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const mix = (
      a: [number, number, number],
      b: [number, number, number],
      w: number,
    ): [number, number, number] => [
      a[0] * w + b[0] * (1 - w),
      a[1] * w + b[1] * (1 - w),
      a[2] * w + b[2] * (1 - w),
    ];

    const customHexes = [
      "#0f9d8a",
      "#f6c543",
      "#00ff00",
      "#f8fafc",
      "#ffffff",
      "#000000",
      "#1e3a8a",
    ];
    for (const hex of customHexes) {
      const rgb = parseRgb(hex);
      const lightLabel = resolveAccentColorTokens(hex, "light")["--dsw-alias-button-tinted-label"]!;
      expect(lightLabel).toMatch(/^#[0-9a-f]{6}$/u);
      expect(contrast(parseRgb(lightLabel), mix(rgb, [1, 1, 1], 0.1))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(parseRgb(lightLabel), mix(rgb, [1, 1, 1], 0.15))).toBeGreaterThanOrEqual(4.5);

      const darkLabel = resolveAccentColorTokens(hex, "dark")["--dsw-alias-button-tinted-label"]!;
      expect(darkLabel).toMatch(/^#[0-9a-f]{6}$/u);
      const darkSurface = parseRgb("#242424");
      expect(contrast(parseRgb(darkLabel), mix(rgb, darkSurface, 0.16))).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrast(parseRgb(darkLabel), mix(rgb, darkSurface, 0.23))).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it("injects custom font and accent CSS variables only when configured", () => {
    const defaultScript = bootThemeInjections("dark", 15)[1]?.text ?? "";
    expect(defaultScript).not.toContain("--dsw-font-family");
    expect(defaultScript).not.toContain("--dsh-ui-font-family");
    expect(defaultScript).not.toContain("--dsw-font-mono");
    expect(defaultScript).not.toContain("--ds-font-family-code");
    expect(defaultScript).not.toContain("dshAccentColor");
    expect(defaultScript).not.toContain("dshAppIcon");
    expect(defaultScript).not.toContain("dshMenuBarIconStyle");

    const customScript =
      bootThemeInjections(
        "dark",
        15,
        "Maple Mono",
        "JetBrains Mono",
        "green",
        "otter-wave",
        "color",
      )[1]?.text ?? "";
    expect(customScript).toContain("--dsw-font-family");
    expect(customScript).toContain("--dsh-ui-font-family");
    expect(customScript).toContain('\\"Maple Mono\\"');
    expect(customScript).toContain("--dsw-font-mono");
    expect(customScript).toContain("--ds-font-family-code");
    expect(customScript).toContain('\\"JetBrains Mono\\"');
    expect(customScript).toContain("dshAccentColor");
    expect(customScript).toContain("dshAppIcon");
    expect(customScript).toContain("otter-wave");
    expect(customScript).toContain("dshMenuBarIconStyle");
    expect(customScript).toContain("color");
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

  it("normalizes app icon presets, defaults unknown values, and resolves PNG data URIs", () => {
    for (const preset of APP_ICON_PRESETS) {
      expect(normalizeAppIcon(preset)).toBe(preset);
      expect(getAppIconDataUri(preset)).toMatch(/^data:image\/png;base64,/u);
    }
    expect(normalizeAppIcon("  OTTER-MIDNIGHT ")).toBe("otter-midnight");
    expect(normalizeAppIcon("unknown-icon")).toBe(DEFAULT_APP_ICON);
    expect(normalizeAppIcon(null)).toBe(DEFAULT_APP_ICON);
    expect(ThemeSettingsSchema({}).appIcon).toBe(DEFAULT_APP_ICON);
    expect(ThemeSettingsSchema({ appIcon: "otter-white" }).appIcon).toBe("otter-white");
    for (const style of MENU_BAR_ICON_STYLES) {
      expect(normalizeMenuBarIconStyle(style)).toBe(style);
    }
    expect(normalizeMenuBarIconStyle(" WHITE ")).toBe("white");
    expect(normalizeMenuBarIconStyle("unknown")).toBe(DEFAULT_MENU_BAR_ICON_STYLE);
    expect(ThemeSettingsSchema({}).menuBarIconStyle).toBe(DEFAULT_MENU_BAR_ICON_STYLE);
  });

  it("stamps data-dsh-os for Windows without setting data-platform when installing theme styles", () => {
    const runForNavigator = (navigatorStub: Record<string, unknown>): Map<string, string> => {
      const attrs = new Map<string, string>();
      vi.stubGlobal("document", {
        documentElement: {
          hasAttribute: (name: string) => attrs.has(name),
          setAttribute: (name: string, value: string) => {
            attrs.set(name, value);
          },
        },
      });
      vi.stubGlobal("navigator", navigatorStub);
      try {
        installThemeStyles({} as never);
        return attrs;
      } finally {
        vi.unstubAllGlobals();
      }
    };

    const darwinAttrs = runForNavigator({
      platform: "darwin",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    });
    expect(darwinAttrs.has("data-dsh-os")).toBe(false);
    expect(darwinAttrs.has("data-platform")).toBe(false);

    const windowsAttrs = runForNavigator({
      platform: "Win32",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
    expect(windowsAttrs.get("data-dsh-os")).toBe("win32");
    expect(windowsAttrs.has("data-platform")).toBe(false);
  });
});

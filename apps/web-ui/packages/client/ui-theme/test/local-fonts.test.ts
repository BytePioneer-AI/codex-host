import { describe, expect, it, vi } from "vitest";
import {
  buildFontPreviewFamily,
  createLocalFontsSessionCache,
  enumerateLocalFonts,
  filterFontFamilies,
  findMatchingFamily,
  normalizeFontFamilies,
} from "../src/client/local-fonts.ts";

describe("local font normalization & enumeration", () => {
  it("normalizes, filters invalid/hidden names, deduplicates case-insensitively, and sorts", () => {
    const families = normalizeFontFamilies([
      "  PingFang SC ",
      "JetBrains Mono",
      "jetbrains mono",
      ".AppleSystemUIFont",
      ".SF NS Mono",
      "Maple Mono; color: red",
      "Bad, Stack",
      '"Fira Code"',
      "   ",
      null,
      42,
      "Arial",
      "思源黑体",
    ]);

    const expected = ["Arial", "Fira Code", "JetBrains Mono", "PingFang SC", "思源黑体"];
    const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
    expect(families).toHaveLength(expected.length);
    expect(new Set(families)).toEqual(new Set(expected));
    expect(families).toEqual([...expected].sort((left, right) => collator.compare(left, right)));
    expect(families.filter((name) => /^[A-Za-z]/u.test(name))).toEqual([
      "Arial",
      "Fira Code",
      "JetBrains Mono",
      "PingFang SC",
    ]);
  });

  it("prefers window.__codexhostFonts bridge over window.queryLocalFonts", async () => {
    const listFamilies = vi.fn(async () => ["Maple Mono", "Inter", "inter"]);
    const queryLocalFonts = vi.fn(async () => [{ family: "Browser Font" }]);

    const result = await enumerateLocalFonts({
      codexhostFonts: { listFamilies },
      queryLocalFonts,
    });

    expect(result).toEqual({
      status: "loaded",
      source: "bridge",
      families: ["Inter", "Maple Mono"],
    });
    expect(listFamilies).toHaveBeenCalledTimes(1);
    expect(queryLocalFonts).not.toHaveBeenCalled();
  });

  it("falls back to window.queryLocalFonts when bridge rejects", async () => {
    const listFamilies = vi.fn(async () => {
      throw new Error("bridge unavailable");
    });
    const queryLocalFonts = vi.fn(async () => [
      { family: "Menlo" },
      { family: "Inter" },
      { family: "inter" },
    ]);

    const result = await enumerateLocalFonts({
      codexhostFonts: { listFamilies },
      queryLocalFonts,
    });

    expect(result).toEqual({
      status: "loaded",
      source: "browser",
      families: ["Inter", "Menlo"],
    });
    expect(listFamilies).toHaveBeenCalledTimes(1);
    expect(queryLocalFonts).toHaveBeenCalledTimes(1);
  });

  it("falls back to window.queryLocalFonts and deduplicates faces by family", async () => {
    const queryLocalFonts = vi.fn(async () => [
      { family: "JetBrains Mono" },
      { family: "JetBrains Mono" },
      { family: "PingFang SC" },
      { family: ".SF NS" },
      { family: "" },
    ]);

    const result = await enumerateLocalFonts({ queryLocalFonts });

    expect(result).toEqual({
      status: "loaded",
      source: "browser",
      families: ["JetBrains Mono", "PingFang SC"],
    });
  });

  it("reports unsupported when neither bridge nor browser API is available", async () => {
    await expect(enumerateLocalFonts({})).resolves.toEqual({
      status: "unsupported",
      families: [],
    });
  });

  it("classifies permission denial separately from generic scan errors", async () => {
    const denied = Object.assign(new Error("permission denied"), { name: "NotAllowedError" });
    await expect(
      enumerateLocalFonts({
        queryLocalFonts: async () => {
          throw denied;
        },
      }),
    ).resolves.toEqual({
      status: "error",
      source: "browser",
      reason: "denied",
    });

    await expect(
      enumerateLocalFonts({
        codexhostFonts: {
          listFamilies: async () => {
            throw new Error("CoreText failed");
          },
        },
      }),
    ).resolves.toEqual({
      status: "error",
      source: "bridge",
      reason: "failed",
    });
  });

  it("stays idle until explicitly scanned and coalesces concurrent scans in session cache", async () => {
    let resolveScan: ((families: string[]) => void) | undefined;
    const listFamilies = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveScan = resolve;
        }),
    );

    const cache = createLocalFontsSessionCache(() => ({
      codexhostFonts: { listFamilies },
    }));

    expect(cache.getSnapshot()).toEqual({
      status: "idle",
      source: null,
      families: [],
      errorReason: null,
    });
    expect(listFamilies).not.toHaveBeenCalled();

    const first = cache.scan();
    const second = cache.scan();
    expect(cache.getSnapshot().status).toBe("loading");
    expect(listFamilies).toHaveBeenCalledTimes(1);

    resolveScan?.(["Menlo", "Inter"]);
    const [firstSnap, secondSnap] = await Promise.all([first, second]);
    expect(firstSnap).toEqual({
      status: "loaded",
      source: "bridge",
      families: ["Inter", "Menlo"],
      errorReason: null,
    });
    expect(secondSnap).toBe(firstSnap);
  });
});

describe("local font filtering, ranking & preview safety", () => {
  const sampleFamilies = [
    "Cascadia Code",
    "Fira Code",
    "Inter",
    "JetBrains Mono",
    "Maple Mono",
    "Menlo",
    "SF Mono",
    "Source Code Pro",
  ];

  it("ranks exact matches ahead of prefix matches ahead of substring matches", () => {
    const byMono = filterFontFamilies({
      families: ["Mono", "Monospace Serif", "JetBrains Mono", "Maple Mono", "SF Mono"],
      query: "mono",
    });
    expect(byMono.items).toEqual([
      "Mono",
      "Monospace Serif",
      "JetBrains Mono",
      "Maple Mono",
      "SF Mono",
    ]);
    expect(byMono.customOption).toBeNull();
    expect(byMono.queryInvalid).toBe(false);

    const byCode = filterFontFamilies({
      families: ["Code New Roman", "Cascadia Code", "Fira Code", "Source Code Pro"],
      query: "code",
    });
    expect(byCode.items).toEqual([
      "Code New Roman",
      "Cascadia Code",
      "Fira Code",
      "Source Code Pro",
    ]);
    expect(byCode.customOption).toBe("code");
  });

  it("caps long lists, reports truncation, and surfaces active selected font when query is blank", () => {
    const filtered = filterFontFamilies({
      families: sampleFamilies,
      query: "",
      limit: 3,
      selectedFont: "sf mono",
    });

    expect(filtered.items).toEqual(["SF Mono", "Cascadia Code", "Fira Code"]);
    expect(filtered.totalMatches).toBe(sampleFamilies.length);
    expect(filtered.truncated).toBe(true);
    expect(filtered.customOption).toBeNull();
    expect(findMatchingFamily(sampleFamilies, "sf mono")).toBe("SF Mono");
  });

  it("surfaces a validated custom option when query has no exact match and rejects invalid input", () => {
    const custom = filterFontFamilies({
      families: sampleFamilies,
      query: '  "LXGW WenKai"  ',
    });
    expect(custom).toEqual({
      items: [],
      totalMatches: 0,
      truncated: false,
      customOption: "LXGW WenKai",
      queryInvalid: false,
    });

    const invalid = filterFontFamilies({
      families: sampleFamilies,
      query: "Maple Mono; color: red",
    });
    expect(invalid).toEqual({
      items: [],
      totalMatches: 0,
      truncated: false,
      customOption: null,
      queryInvalid: true,
    });
  });

  it("builds safely quoted preview font families and rejects unsafe names", () => {
    expect(buildFontPreviewFamily("PingFang SC", "ui")).toMatch(/^"PingFang SC", /);
    expect(buildFontPreviewFamily("JetBrains Mono", "code")).toMatch(/^"JetBrains Mono", /);
    expect(buildFontPreviewFamily("Bad; font", "ui")).toBeUndefined();
    expect(buildFontPreviewFamily("", "code")).toBeUndefined();
  });
});

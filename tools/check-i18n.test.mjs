import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkI18n, extractPlaceholders, findDuplicateTopLevelKeys } from "./check-i18n.mjs";

const tempDirs = [];

function createFixture(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-check-i18n-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("check-i18n", () => {
  it("passes on sorted valid dictionaries and allows sparse derived locales", () => {
    const root = createFixture({
      "apps/web-ui/packages/client/sample/locales.ts": [
        '// @i18n-loaders-start dir="./locales" export="loaders"',
        "export const loaders = {",
        '  en: () => import("./locales/en.json").then((m) => m.default),',
        '  zh: () => import("./locales/zh.json").then((m) => m.default),',
        '  "zh-TW": () => import("./locales/zh-TW.json").then((m) => m.default),',
        "} as const;",
        "// @i18n-loaders-end",
        "",
      ].join("\n"),
      "apps/web-ui/packages/client/sample/locales/en.json":
        '{\n  "a": "Hello {name}",\n  "b": "World"\n}\n',
      "apps/web-ui/packages/client/sample/locales/zh.json":
        '{\n  "a": "你好 {name}",\n  "b": "世界"\n}\n',
      "apps/web-ui/packages/client/sample/locales/zh-TW.json": '{\n  "a": "哈囉 {name}"\n}\n',
    });

    const result = checkI18n(root);
    expect(result.ok).toBe(true);
    expect(result.totalBaseKeys).toBe(2);
    expect(result.coverage.get("zh-TW")).toEqual({ translated: 1, total: 2 });
  });

  it("catches duplicate JSON keys, missing zh keys, unknown derived keys, and placeholder mismatches", () => {
    const root = createFixture({
      "apps/web-ui/packages/client/sample/locales.ts": [
        '// @i18n-loaders-start dir="./locales" export="loaders"',
        "export const loaders = {",
        '  en: () => import("./locales/en.json").then((m) => m.default),',
        '  zh: () => import("./locales/zh.json").then((m) => m.default),',
        '  "zh-TW": () => import("./locales/zh-TW.json").then((m) => m.default),',
        "} as const;",
        "// @i18n-loaders-end",
        "",
      ].join("\n"),
      "apps/web-ui/packages/client/sample/locales/en.json":
        '{\n  "a": "Hello {name}",\n  "a": "Dup {name}",\n  "b": "World"\n}\n',
      "apps/web-ui/packages/client/sample/locales/zh.json": '{\n  "a": "你好 {name}"\n}\n',
      "apps/web-ui/packages/client/sample/locales/zh-TW.json":
        '{\n  "a": "哈囉 {wrong}",\n  "ghost": "不存在"\n}\n',
    });

    const result = checkI18n(root);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('duplicate key "a"'))).toBe(true);
    expect(result.errors.some((e) => e.includes('missing key "b"'))).toBe(true);
    expect(result.errors.some((e) => e.includes('unknown key "ghost"'))).toBe(true);
    expect(result.errors.some((e) => e.includes('placeholder mismatch on "a"'))).toBe(true);
  });

  it("detects cross-fragment key collisions between coreLoaders and deferredLoaders", () => {
    const root = createFixture({
      "apps/web-ui/packages/client/tiered/locales.ts": [
        '// @i18n-loaders-start dir="./locales" export="coreLoaders"',
        "export const coreLoaders = {",
        '  en: () => import("./locales/en.json").then((m) => m.default),',
        '  zh: () => import("./locales/zh.json").then((m) => m.default),',
        "} as const;",
        "// @i18n-loaders-end",
        '// @i18n-loaders-start dir="./settings-locales" export="deferredLoaders"',
        "export const deferredLoaders = {",
        '  en: () => import("./settings-locales/en.json").then((m) => m.default),',
        '  zh: () => import("./settings-locales/zh.json").then((m) => m.default),',
        "} as const;",
        "// @i18n-loaders-end",
        "",
      ].join("\n"),
      "apps/web-ui/packages/client/tiered/locales/en.json": '{\n  "dup": "Core"\n}\n',
      "apps/web-ui/packages/client/tiered/locales/zh.json": '{\n  "dup": "核心"\n}\n',
      "apps/web-ui/packages/client/tiered/settings-locales/en.json": '{\n  "dup": "Deferred"\n}\n',
      "apps/web-ui/packages/client/tiered/settings-locales/zh.json": '{\n  "dup": "延迟"\n}\n',
    });

    const result = checkI18n(root);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('duplicate key "dup" across'))).toBe(true);
  });

  it("auto-sorts JSON keys and regenerates out-of-sync loader blocks with --fix", () => {
    const root = createFixture({
      "apps/web-ui/packages/client/sample/locales.ts": [
        '// @i18n-loaders-start dir="./locales" export="loaders"',
        "export const loaders = {",
        '  en: () => import("./locales/en.json").then((m) => m.default),',
        "} as const;",
        "// @i18n-loaders-end",
        "",
      ].join("\n"),
      "apps/web-ui/packages/client/sample/locales/en.json": '{\n  "b": "B",\n  "a": "A"\n}\n',
      "apps/web-ui/packages/client/sample/locales/zh.json": '{\n  "b": "乙",\n  "a": "甲"\n}\n',
      "apps/web-ui/packages/client/sample/locales/ja.json": '{\n  "a": "エー"\n}\n',
    });

    expect(checkI18n(root).ok).toBe(false);

    const fixed = checkI18n(root, { fix: true });
    expect(fixed.ok).toBe(true);
    expect(fixed.fixedFiles).toHaveLength(3);

    const syncedTs = readFileSync(
      path.join(root, "apps/web-ui/packages/client/sample/locales.ts"),
      "utf8",
    );
    expect(syncedTs).toContain('ja: () => import("./locales/ja.json").then((m) => m.default)');
    expect(checkI18n(root).ok).toBe(true);
  });

  it("extracts unique placeholders and detects raw duplicate keys accurately", () => {
    expect(extractPlaceholders("{host} is offline; reconnect {host} for {name}")).toEqual([
      "host",
      "name",
    ]);
    expect(
      findDuplicateTopLevelKeys('{\n  "x": "1",\n  "y": "{not:a:key}",\n  "x": "2"\n}'),
    ).toEqual(["x"]);
  });
});

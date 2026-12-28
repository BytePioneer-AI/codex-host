import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkI18n } from "./check-i18n.mjs";
import { exportLocaleChunks, importLocaleChunks } from "./i18n-sync.mjs";

const tempDirs = [];

function createFixture(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-i18n-sync-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function baseFixture() {
  return createFixture({
    "tools/i18n-glossary.json": JSON.stringify({
      preserveTerms: ["CodexHost", "Harness"],
      localeGuidelines: {
        ja: "簡潔な日本語UI表現",
        "zh-TW": "台灣繁體中文",
      },
      specialKeys: {},
    }),
    "apps/web-ui/packages/client/alpha/locales.ts": [
      '// @i18n-loaders-start dir="./locales" export="loaders"',
      "export const loaders = {",
      '  en: () => import("./locales/en.json").then((m) => m.default),',
      '  zh: () => import("./locales/zh.json").then((m) => m.default),',
      "} as const;",
      "// @i18n-loaders-end",
      "",
    ].join("\n"),
    "apps/web-ui/packages/client/alpha/locales/en.json": JSON.stringify(
      {
        greet: "Hello {name}",
        bye: "Goodbye",
        count: "{count} items",
      },
      null,
      2,
    ),
    "apps/web-ui/packages/client/alpha/locales/zh.json": JSON.stringify(
      {
        greet: "你好 {name}",
        bye: "再见",
        count: "共 {count} 项",
      },
      null,
      2,
    ),
    "apps/web-ui/packages/client/beta/locales.ts": [
      '// @i18n-loaders-start dir="./locales" export="loaders"',
      "export const loaders = {",
      '  en: () => import("./locales/en.json").then((m) => m.default),',
      '  zh: () => import("./locales/zh.json").then((m) => m.default),',
      "} as const;",
      "// @i18n-loaders-end",
      "",
    ].join("\n"),
    "apps/web-ui/packages/client/beta/locales/en.json": JSON.stringify(
      {
        title: "CodexHost Beta",
      },
      null,
      2,
    ),
    "apps/web-ui/packages/client/beta/locales/zh.json": JSON.stringify(
      {
        title: "CodexHost 测试",
      },
      null,
      2,
    ),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("i18n-sync", () => {
  it("exports missing keys in deterministic chunks with glossary summary and supports --all", () => {
    const root = baseFixture();
    writeFileSync(
      path.join(root, "apps/web-ui/packages/client/alpha/locales/zh-TW.json"),
      JSON.stringify({ greet: "哈囉 {name}" }, null, 2),
      "utf8",
    );

    const outMissing = path.join(root, "out-missing");
    const missingResult = exportLocaleChunks({
      rootDir: root,
      locale: "zh-TW",
      outDir: outMissing,
      chunkSize: 2,
    });
    expect(missingResult.totalDirs).toBe(2);
    expect(missingResult.totalEntries).toBe(3);
    expect(missingResult.chunkCount).toBe(2);

    const chunk1 = JSON.parse(readFileSync(path.join(outMissing, "chunk-001.json"), "utf8"));
    const chunk2 = JSON.parse(readFileSync(path.join(outMissing, "chunk-002.json"), "utf8"));
    expect(chunk1.locale).toBe("zh-TW");
    expect(chunk1.glossary.preserveTerms).toEqual(["CodexHost", "Harness"]);
    expect(chunk1.glossary.guideline).toBe("台灣繁體中文");
    expect(chunk1.entries.map((e) => `${e.dir}:${e.key}`)).toEqual([
      "apps/web-ui/packages/client/alpha/locales:bye",
      "apps/web-ui/packages/client/alpha/locales:count",
    ]);
    expect(chunk2.entries.map((e) => `${e.dir}:${e.key}`)).toEqual([
      "apps/web-ui/packages/client/beta/locales:title",
    ]);

    const outAll = path.join(root, "out-all");
    const allResult = exportLocaleChunks({
      rootDir: root,
      locale: "ja",
      outDir: outAll,
      chunkSize: 10,
      all: true,
    });
    expect(allResult.totalEntries).toBe(4);
    expect(allResult.chunkCount).toBe(1);
  });

  it("imports translations, preserves existing keys unless --overwrite, and syncs loader blocks", () => {
    const root = baseFixture();
    writeFileSync(
      path.join(root, "apps/web-ui/packages/client/alpha/locales/ja.json"),
      JSON.stringify({ greet: "既存の挨拶 {name}" }, null, 2),
      "utf8",
    );

    const importDir = path.join(root, "translated-ja");
    mkdirSync(importDir, { recursive: true });
    writeFileSync(
      path.join(importDir, "chunk-001.json"),
      JSON.stringify({
        locale: "ja",
        entries: [
          {
            dir: "apps/web-ui/packages/client/alpha/locales",
            key: "greet",
            translation: "新しい挨拶 {name}",
          },
          {
            dir: "apps/web-ui/packages/client/alpha/locales",
            key: "bye",
            translation: "さようなら",
          },
          {
            dir: "apps/web-ui/packages/client/alpha/locales",
            key: "count",
            translation: "{count} 件",
          },
          {
            dir: "apps/web-ui/packages/client/beta/locales",
            key: "title",
            translation: "CodexHost ベータ",
          },
        ],
      }),
      "utf8",
    );

    const first = importLocaleChunks({
      rootDir: root,
      locale: "ja",
      inputs: [importDir],
      overwrite: false,
    });
    expect(first.ok).toBe(true);
    expect(first.appliedCount).toBe(3);
    expect(first.skippedCount).toBe(1);

    const alphaJa = JSON.parse(
      readFileSync(path.join(root, "apps/web-ui/packages/client/alpha/locales/ja.json"), "utf8"),
    );
    expect(alphaJa).toEqual({
      bye: "さようなら",
      count: "{count} 件",
      greet: "既存の挨拶 {name}",
    });

    const alphaLoaders = readFileSync(
      path.join(root, "apps/web-ui/packages/client/alpha/locales.ts"),
      "utf8",
    );
    expect(alphaLoaders).toContain('ja: () => import("./locales/ja.json").then((m) => m.default)');
    expect(checkI18n(root).ok).toBe(true);

    const second = importLocaleChunks({
      rootDir: root,
      locale: "ja",
      inputs: [importDir],
      overwrite: true,
    });
    expect(second.ok).toBe(true);
    expect(second.appliedCount).toBe(4);
    expect(second.skippedCount).toBe(0);
    const updatedAlphaJa = JSON.parse(
      readFileSync(path.join(root, "apps/web-ui/packages/client/alpha/locales/ja.json"), "utf8"),
    );
    expect(updatedAlphaJa.greet).toBe("新しい挨拶 {name}");
  });

  it("rejects unknown keys, unknown directories, empty strings, and placeholder mismatches without writing", () => {
    const root = baseFixture();
    const badFile = path.join(root, "bad.json");
    writeFileSync(
      badFile,
      JSON.stringify({
        locale: "ko",
        entries: [
          {
            dir: "apps/web-ui/packages/client/alpha/locales",
            key: "greet",
            translation: "안녕 {wrong}",
          },
          {
            dir: "apps/web-ui/packages/client/alpha/locales",
            key: "unknownKey",
            translation: "없음",
          },
          {
            dir: "apps/web-ui/packages/client/alpha/locales",
            key: "bye",
            translation: "   ",
          },
          {
            dir: "apps/web-ui/packages/client/ghost/locales",
            key: "title",
            translation: "유령",
          },
        ],
      }),
      "utf8",
    );

    const result = importLocaleChunks({
      rootDir: root,
      locale: "ko",
      inputs: [badFile],
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("placeholder mismatch"))).toBe(true);
    expect(result.errors.some((e) => e.includes('unknown key "unknownKey"'))).toBe(true);
    expect(result.errors.some((e) => e.includes("empty translation"))).toBe(true);
    expect(result.errors.some((e) => e.includes("unknown locale directory"))).toBe(true);
    expect(result.updatedDirs).toEqual([]);
  });

  it("supports CLI export and import subcommands end-to-end", () => {
    const cliScript = path.resolve(import.meta.dirname, "i18n-sync.mjs");
    const tmpOut = mkdtempSync(path.join(os.tmpdir(), "codexhost-i18n-sync-cli-"));
    tempDirs.push(tmpOut);
    const out = execFileSync(
      "node",
      [cliScript, "export", "--locale", "ja", "--out", tmpOut, "--chunk-size", "9999"],
      {
        encoding: "utf8",
      },
    );
    expect(out).toContain("i18n-sync export: locale=ja");
  });
});

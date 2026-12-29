import { describe, expect, it } from "vitest";
import { SlotCore, resolveSlotKeywords } from "@deepseek-ai/dsh-client-ui-slots";
import {
  APPEARANCE_KEYWORD_KEYS,
  GENERAL_KEYWORD_KEYS,
  buildAppearanceSectionKeywords,
  buildGeneralSectionKeywords,
  buildLocalizedSearchKeywords,
  filterSettingsGroups,
  splitSearchKeywords,
  type SettingsNavGroupBucket,
} from "../src/client/settings-search.ts";
import {
  ACCOUNT_SYNC_KEYWORD_KEYS,
  CONNECT_DEVICES_KEYWORD_KEYS,
  HOST_SETTINGS_PAGE_SPECS,
  buildAccountSyncSectionKeywords,
  buildConnectDevicesSectionKeywords,
  buildHostSettingsPageKeywords,
} from "../../ui-codexhost/src/client/host-settings-pages.ts";
import {
  buildCommandPaletteResults,
  buildPaletteSettingKeywords,
} from "../../ui-codexhost/src/client/command-palette/model.ts";
import type { SettingsKey } from "../src/client/locales.ts";
import type { ImportLocaleKey } from "../../ui-codexhost/src/client/locales.ts";
import settingsEn from "../src/client/locales/en.json";
import settingsJa from "../src/client/locales/ja.json";
import settingsKo from "../src/client/locales/ko.json";
import settingsZh from "../src/client/locales/zh.json";
import settingsZhTw from "../src/client/locales/zh-TW.json";
import codexhostCoreEn from "../../ui-codexhost/src/client/locales/en.json";
import codexhostCoreJa from "../../ui-codexhost/src/client/locales/ja.json";
import codexhostCoreKo from "../../ui-codexhost/src/client/locales/ko.json";
import codexhostCoreZh from "../../ui-codexhost/src/client/locales/zh.json";
import codexhostCoreZhTw from "../../ui-codexhost/src/client/locales/zh-TW.json";
import codexhostSettingsEn from "../../ui-codexhost/src/client/settings-locales/en.json";
import codexhostSettingsJa from "../../ui-codexhost/src/client/settings-locales/ja.json";
import codexhostSettingsKo from "../../ui-codexhost/src/client/settings-locales/ko.json";
import codexhostSettingsZh from "../../ui-codexhost/src/client/settings-locales/zh.json";
import codexhostSettingsZhTw from "../../ui-codexhost/src/client/settings-locales/zh-TW.json";
import paletteEn from "../../ui-codexhost/src/client/command-palette/locales/en.json";
import paletteJa from "../../ui-codexhost/src/client/command-palette/locales/ja.json";
import paletteKo from "../../ui-codexhost/src/client/command-palette/locales/ko.json";
import paletteZh from "../../ui-codexhost/src/client/command-palette/locales/zh.json";
import paletteZhTw from "../../ui-codexhost/src/client/command-palette/locales/zh-TW.json";

type Dict = Readonly<Record<string, string>>;

interface LocaleBundle {
  readonly settings: Dict;
  readonly codexhost: Dict;
  readonly palette: Dict;
  readonly fallbackSettings?: Dict;
  readonly fallbackCodexhost?: Dict;
}

const CODEXHOST_EN: Dict = { ...codexhostCoreEn, ...codexhostSettingsEn };
const CODEXHOST_ZH: Dict = { ...codexhostCoreZh, ...codexhostSettingsZh };

const LOCALE_BUNDLES: Readonly<Record<"en" | "zh" | "zh-TW" | "ja" | "ko", LocaleBundle>> = {
  en: {
    settings: settingsEn,
    codexhost: CODEXHOST_EN,
    palette: paletteEn,
  },
  zh: {
    settings: settingsZh,
    codexhost: CODEXHOST_ZH,
    palette: paletteZh,
    fallbackSettings: settingsEn,
    fallbackCodexhost: CODEXHOST_EN,
  },
  "zh-TW": {
    settings: settingsZhTw,
    codexhost: { ...codexhostCoreZhTw, ...codexhostSettingsZhTw },
    palette: paletteZhTw,
    fallbackSettings: settingsZh,
    fallbackCodexhost: CODEXHOST_ZH,
  },
  ja: {
    settings: settingsJa,
    codexhost: { ...codexhostCoreJa, ...codexhostSettingsJa },
    palette: paletteJa,
    fallbackSettings: settingsEn,
    fallbackCodexhost: CODEXHOST_EN,
  },
  ko: {
    settings: settingsKo,
    codexhost: { ...codexhostCoreKo, ...codexhostSettingsKo },
    palette: paletteKo,
    fallbackSettings: settingsEn,
    fallbackCodexhost: CODEXHOST_EN,
  },
};

function createTranslator<K extends string>(
  primary: Dict,
  ...fallbacks: readonly (Dict | undefined)[]
) {
  return (key: K): string => {
    if (Object.hasOwn(primary, key)) return primary[key]!;
    for (const fallback of fallbacks) {
      if (fallback && Object.hasOwn(fallback, key)) return fallback[key]!;
    }
    return key;
  };
}

function buildBuiltInGroups(
  locale: keyof typeof LOCALE_BUNDLES = "zh",
): readonly SettingsNavGroupBucket[] {
  const bundle = LOCALE_BUNDLES[locale];
  const tSettings = createTranslator<SettingsKey>(
    bundle.settings,
    bundle.fallbackSettings,
    settingsEn,
  );
  const tHost = createTranslator<ImportLocaleKey>(
    bundle.codexhost,
    bundle.fallbackCodexhost,
    CODEXHOST_EN,
  );

  const hostRowsByGroup = (group: string) =>
    HOST_SETTINGS_PAGE_SPECS.filter((spec) => spec.group === group).map((spec) => ({
      id: `codexhost-${spec.pageId}`,
      order: spec.order,
      label: tHost(spec.label),
      group: spec.group,
      icon: spec.icon,
      keywords: buildHostSettingsPageKeywords(spec, tHost),
    }));

  return [
    {
      key: "preferences",
      label: tSettings("group.preferences"),
      rows: [
        {
          id: "appearance",
          order: 0,
          label: tSettings("appearance.nav"),
          group: "preferences",
          icon: "appearance",
          keywords: buildAppearanceSectionKeywords(tSettings),
        },
        {
          id: "general",
          order: 1,
          label: tSettings("general.nav"),
          group: "preferences",
          icon: "settings",
          keywords: buildGeneralSectionKeywords(tSettings),
        },
      ],
    },
    {
      key: "agents",
      label: tSettings("group.agents"),
      rows: hostRowsByGroup("agents"),
    },
    {
      key: "connectivity",
      label: tSettings("group.connectivity"),
      rows: [
        {
          id: "codexhost-connect-devices",
          order: 20,
          label: tHost("remoteAccess"),
          group: "connectivity",
          icon: "remote",
          keywords: buildConnectDevicesSectionKeywords(tHost),
        },
        {
          id: "codexhost-account-sync",
          order: 21,
          label: tHost("settings.accountSync"),
          group: "connectivity",
          icon: "accounts",
          keywords: buildAccountSyncSectionKeywords(tHost),
        },
      ],
    },
    {
      key: "system",
      label: tSettings("group.system"),
      rows: hostRowsByGroup("system"),
    },
    {
      key: "extensions",
      label: tSettings("group.extensions"),
      rows: [
        {
          id: "cx-ext-settings:demo:panel",
          order: 100,
          label: "Demo Plugin",
          group: "extensions",
        },
      ],
    },
  ];
}

function matchedRowIds(groups: readonly SettingsNavGroupBucket[], query: string): string[] {
  return filterSettingsGroups(groups, query).flatMap((group) => group.rows.map((row) => row.id));
}

describe("settings navigation search", () => {
  const zhGroups = buildBuiltInGroups("zh");

  it.each([
    ["主题", "appearance"],
    ["字号", "appearance"],
    ["字体", "appearance"],
    ["壁纸", "appearance"],
    ["背景", "appearance"],
    ["语言", "appearance"],
    ["快捷键", "general"],
    ["通知", "general"],
    ["推送", "general"],
    ["代理", "codexhost-connections"],
    ["代理", "codexhost-connect-devices"],
    ["模型", "codexhost-connections"],
    ["权限", "codexhost-connections"],
    ["工作区", "general"],
    ["工作区", "codexhost-resources"],
    ["同步", "codexhost-account-sync"],
    ["远程", "codexhost-connect-devices"],
    ["用量", "codexhost-usage-statistics"],
    ["额度", "codexhost-accounts"],
    ["更新", "codexhost-updates"],
    ["关于", "codexhost-about"],
    ["赞助", "codexhost-about"],
  ])("matches Chinese keyword %s to section %s", (query, expectedId) => {
    expect(matchedRowIds(zhGroups, query)).toContain(expectedId);
  });

  it("omits a standalone sponsor entry in the system group", () => {
    const allIds = zhGroups.flatMap((group) => group.rows.map((row) => row.id));
    expect(allIds).not.toContain("codexhost-sponsor");
    expect(allIds).toContain("codexhost-about");
  });

  it.each([
    ["theme", "appearance"],
    ["THEME", "appearance"],
    ["font", "appearance"],
    ["Font Size", "appearance"],
    ["wallpaper", "appearance"],
    ["notification", "general"],
    ["shortcut", "general"],
    ["proxy", "codexhost-connections"],
    ["proxy", "codexhost-connect-devices"],
    ["usage", "codexhost-usage-statistics"],
    ["quota", "codexhost-accounts"],
    ["worktree", "codexhost-resources"],
    ["sync", "codexhost-account-sync"],
    ["remote", "codexhost-connect-devices"],
    ["update", "codexhost-updates"],
    ["sponsor", "codexhost-about"],
    ["donate", "codexhost-about"],
  ])("matches English keyword %s to section %s under Chinese locale", (query, expectedId) => {
    expect(matchedRowIds(zhGroups, query)).toContain(expectedId);
  });

  it.each([
    ["ja", "テーマ", "appearance"],
    ["ja", "壁紙", "appearance"],
    ["ja", "フォントサイズ", "appearance"],
    ["ja", "通知", "general"],
    ["ja", "コーディングビュー", "general"],
    ["ja", "スマートフォン", "codexhost-connect-devices"],
    ["ja", "QR コード", "codexhost-connect-devices"],
    ["ja", "リモート", "codexhost-connect-devices"],
    ["zh-TW", "主題", "appearance"],
    ["zh-TW", "字型", "appearance"],
    ["zh-TW", "側邊欄", "appearance"],
    ["zh-TW", "通知", "general"],
    ["zh-TW", "遠端", "codexhost-connect-devices"],
    ["ko", "테마", "appearance"],
    ["ko", "배경화면", "appearance"],
    ["ko", "글꼴", "appearance"],
    ["ko", "알림", "general"],
    ["ko", "원격", "codexhost-connect-devices"],
  ] as const)(
    "matches native %s dictionary keyword %s to section %s",
    (locale, query, expectedId) => {
      const groups = buildBuiltInGroups(locale);
      expect(matchedRowIds(groups, query)).toContain(expectedId);
    },
  );

  it.each(["zh", "zh-TW", "ja", "ko"] as const)(
    "preserves English fallback keywords under non-English locale %s",
    (locale) => {
      const groups = buildBuiltInGroups(locale);
      expect(matchedRowIds(groups, "theme")).toContain("appearance");
      expect(matchedRowIds(groups, "proxy")).toContain("codexhost-connections");
      expect(matchedRowIds(groups, "tailscale")).toContain("codexhost-connect-devices");
      expect(matchedRowIds(groups, "sandbox")).toContain("codexhost-connections");
      expect(matchedRowIds(groups, "worktree")).toContain("codexhost-resources");
    },
  );

  it("splits delimited keywords cleanly, deduplicates, and ignores unresolved raw keys", () => {
    expect(splitSearchKeywords(" theme, 壁紙、테마; proxy \n dark ")).toEqual([
      "theme",
      "壁紙",
      "테마",
      "proxy",
      "dark",
    ]);

    const keywords = buildLocalizedSearchKeywords(
      (key) => (key === "known.key" ? "Theme, テーマ" : key),
      ["known.key", "missing.deferred.key"],
      ["theme", "wallpaper"],
    );
    expect(keywords).toEqual(["Theme", "テーマ", "wallpaper"]);
    expect(keywords).not.toContain("missing.deferred.key");
  });

  it("defines non-empty searchKeywords entries in both en.json and zh.json for every built-in section", () => {
    const requiredSettingsKeys = [...APPEARANCE_KEYWORD_KEYS, ...GENERAL_KEYWORD_KEYS];
    for (const key of requiredSettingsKeys) {
      expect(settingsEn[key]?.trim().length).toBeGreaterThan(0);
      expect(settingsZh[key]?.trim().length).toBeGreaterThan(0);
    }

    const requiredHostKeys = [
      ...CONNECT_DEVICES_KEYWORD_KEYS,
      ...ACCOUNT_SYNC_KEYWORD_KEYS,
      ...HOST_SETTINGS_PAGE_SPECS.flatMap((spec) => spec.keywordKeys),
    ];
    for (const key of requiredHostKeys) {
      expect(CODEXHOST_EN[key]?.trim().length).toBeGreaterThan(0);
      expect(CODEXHOST_ZH[key]?.trim().length).toBeGreaterThan(0);
    }

    expect(
      HOST_SETTINGS_PAGE_SPECS.every((spec) =>
        spec.keywordKeys.some((key) => key.startsWith("settings.searchKeywords.")),
      ),
    ).toBe(true);
  });

  it("feeds dynamic locale keywords and localized settings label into command palette search", () => {
    const buildPaletteSourcesFor = (locale: keyof typeof LOCALE_BUNDLES) => {
      const groups = buildBuiltInGroups(locale);
      const localizedSettingsLabel = LOCALE_BUNDLES[locale].palette["scope.settings"] ?? "Settings";
      const settings = groups.flatMap((group) =>
        group.rows.map((row) => ({
          id: row.id,
          title: row.label,
          category: "settings" as const,
          sectionId: row.id,
          keywords: buildPaletteSettingKeywords(
            { id: row.id, group: row.group, keywords: row.keywords ?? [] },
            localizedSettingsLabel,
          ),
        })),
      );
      return {
        threads: [],
        messages: [],
        projects: [],
        settings,
      };
    };

    const jaTheme = buildCommandPaletteResults(buildPaletteSourcesFor("ja"), "テーマ", "settings");
    expect(jaTheme.flatItems.map((item) => item.source.id)).toContain("appearance");

    const jaSettings = buildCommandPaletteResults(buildPaletteSourcesFor("ja"), "設定", "settings");
    expect(jaSettings.flatItems.map((item) => item.source.id)).toContain("codexhost-connections");

    const koSettings = buildCommandPaletteResults(buildPaletteSourcesFor("ko"), "설정", "settings");
    expect(koSettings.flatItems.map((item) => item.source.id)).toContain("appearance");

    const koProxy = buildCommandPaletteResults(buildPaletteSourcesFor("ko"), "proxy", "settings");
    expect(koProxy.flatItems.map((item) => item.source.id)).toContain("codexhost-connections");

    const zhTwTheme = buildCommandPaletteResults(
      buildPaletteSourcesFor("zh-TW"),
      "主題",
      "settings",
    );
    expect(zhTwTheme.flatItems.map((item) => item.source.id)).toContain("appearance");
  });

  it("supports multi-word whitespace-tokenized queries and group labels", () => {
    expect(matchedRowIds(zhGroups, "dark theme")).toEqual(["appearance"]);
    expect(matchedRowIds(zhGroups, "偏好 主题")).toEqual(["appearance"]);
    expect(matchedRowIds(zhGroups, "偏好")).toEqual(["appearance", "general"]);
    expect(matchedRowIds(zhGroups, "   ")).toEqual(
      zhGroups.flatMap((group) => group.rows.map((row) => row.id)),
    );
  });

  it("returns empty results for unrelated queries", () => {
    expect(filterSettingsGroups(zhGroups, "完全不存在的设置项")).toEqual([]);
    expect(filterSettingsGroups(zhGroups, "zzzzzz-no-match")).toEqual([]);
    expect(filterSettingsGroups(zhGroups, "theme zzzzzz")).toEqual([]);
  });

  it("remains backward compatible for extension sections without keywords", () => {
    expect(matchedRowIds(zhGroups, "Demo Plugin")).toEqual(["cx-ext-settings:demo:panel"]);
    expect(matchedRowIds(zhGroups, "cx-ext-settings:demo")).toEqual(["cx-ext-settings:demo:panel"]);
    expect(matchedRowIds(zhGroups, "扩展设置")).toEqual(["cx-ext-settings:demo:panel"]);
  });

  it("preserves and resolves optional static and thunk keywords through SlotCore", () => {
    const core = new SlotCore();
    core.register(
      {
        name: "root",
        children: {
          "settings.section": { kind: "list", scope: "root" },
        } as never,
      },
      () => null,
    );
    let currentLang: "en" | "zh" | "ja" = "zh";
    core.register(
      {
        name: "settings.section" as never,
        id: "static-section",
        order: 0,
        label: "Static",
        keywords: ["proxy", "代理"],
      } as never,
      () => null,
    );
    core.register(
      {
        name: "settings.section" as never,
        id: "thunk-section",
        order: 1,
        label: "Thunk",
        keywords: () =>
          buildAppearanceSectionKeywords(
            createTranslator<SettingsKey>(LOCALE_BUNDLES[currentLang].settings, settingsEn),
          ),
      } as never,
      () => null,
    );
    core.register(
      {
        name: "settings.section" as never,
        id: "plain-section",
        order: 2,
        label: "Plain",
      } as never,
      () => null,
    );

    const entries = core.entries("settings.section");
    expect(resolveSlotKeywords(entries[0]?.options.keywords)).toEqual(["proxy", "代理"]);
    expect(resolveSlotKeywords(entries[1]?.options.keywords)).toContain("主题");
    expect(resolveSlotKeywords(entries[1]?.options.keywords)).toContain("theme");
    expect(resolveSlotKeywords(entries[2]?.options.keywords)).toBeUndefined();

    currentLang = "ja";
    expect(resolveSlotKeywords(entries[1]?.options.keywords)).toContain("テーマ");
    expect(resolveSlotKeywords(entries[1]?.options.keywords)).toContain("theme");
  });
});

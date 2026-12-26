import { describe, expect, it } from "vitest";
import { SlotCore, resolveSlotKeywords } from "@deepseek-ai/dsh-client-ui-slots";
import {
  APPEARANCE_SECTION_KEYWORDS,
  GENERAL_SECTION_KEYWORDS,
  filterSettingsGroups,
  type SettingsNavGroupBucket,
} from "../src/client/settings-search.ts";
import {
  ACCOUNT_SYNC_SECTION_KEYWORDS,
  CONNECT_DEVICES_SECTION_KEYWORDS,
  HOST_SETTINGS_PAGE_SPECS,
} from "../../ui-codexhost/src/client/host-settings-pages.ts";
import settingsZh from "../src/client/locales/zh.json";
import codexhostZh from "../../ui-codexhost/src/client/locales/zh.json";

function buildBuiltInGroups(): readonly SettingsNavGroupBucket[] {
  const hostRowsByGroup = (group: string) =>
    HOST_SETTINGS_PAGE_SPECS.filter((spec) => spec.group === group).map((spec) => ({
      id: `codexhost-${spec.pageId}`,
      order: spec.order,
      label: codexhostZh[spec.label as keyof typeof codexhostZh] ?? spec.label,
      group: spec.group,
      icon: spec.icon,
      keywords: spec.keywords,
    }));

  return [
    {
      key: "preferences",
      label: settingsZh["group.preferences"],
      rows: [
        {
          id: "appearance",
          order: 0,
          label: settingsZh["appearance.nav"],
          group: "preferences",
          icon: "appearance",
          keywords: [...APPEARANCE_SECTION_KEYWORDS, settingsZh["appearance.description"]],
        },
        {
          id: "general",
          order: 1,
          label: settingsZh["general.nav"],
          group: "preferences",
          icon: "settings",
          keywords: [...GENERAL_SECTION_KEYWORDS, settingsZh["general.description"]],
        },
      ],
    },
    {
      key: "agents",
      label: settingsZh["group.agents"],
      rows: hostRowsByGroup("agents"),
    },
    {
      key: "connectivity",
      label: settingsZh["group.connectivity"],
      rows: [
        {
          id: "codexhost-connect-devices",
          order: 20,
          label: codexhostZh.remoteAccess,
          group: "connectivity",
          icon: "remote",
          keywords: CONNECT_DEVICES_SECTION_KEYWORDS,
        },
        {
          id: "codexhost-account-sync",
          order: 21,
          label: codexhostZh["settings.accountSync"],
          group: "connectivity",
          icon: "accounts",
          keywords: ACCOUNT_SYNC_SECTION_KEYWORDS,
        },
      ],
    },
    {
      key: "system",
      label: settingsZh["group.system"],
      rows: hostRowsByGroup("system"),
    },
    {
      key: "extensions",
      label: settingsZh["group.extensions"],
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
  const groups = buildBuiltInGroups();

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
    ["赞助", "codexhost-sponsor"],
  ])("matches Chinese keyword %s to section %s", (query, expectedId) => {
    expect(matchedRowIds(groups, query)).toContain(expectedId);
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
  ])("matches English keyword %s to section %s", (query, expectedId) => {
    expect(matchedRowIds(groups, query)).toContain(expectedId);
  });

  it("supports multi-word whitespace-tokenized queries and group labels", () => {
    expect(matchedRowIds(groups, "dark theme")).toEqual(["appearance"]);
    expect(matchedRowIds(groups, "偏好 主题")).toEqual(["appearance"]);
    expect(matchedRowIds(groups, "偏好")).toEqual(["appearance", "general"]);
    expect(matchedRowIds(groups, "   ")).toEqual(
      groups.flatMap((group) => group.rows.map((row) => row.id)),
    );
  });

  it("returns empty results for unrelated queries", () => {
    expect(filterSettingsGroups(groups, "完全不存在的设置项")).toEqual([]);
    expect(filterSettingsGroups(groups, "zzzzzz-no-match")).toEqual([]);
    expect(filterSettingsGroups(groups, "theme zzzzzz")).toEqual([]);
  });

  it("remains backward compatible for extension sections without keywords", () => {
    expect(matchedRowIds(groups, "Demo Plugin")).toEqual(["cx-ext-settings:demo:panel"]);
    expect(matchedRowIds(groups, "cx-ext-settings:demo")).toEqual(["cx-ext-settings:demo:panel"]);
    expect(matchedRowIds(groups, "扩展设置")).toEqual(["cx-ext-settings:demo:panel"]);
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
    let currentLang: "en" | "zh" = "zh";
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
        keywords: () => (currentLang === "zh" ? ["主题"] : ["theme"]),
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
    expect(resolveSlotKeywords(entries[1]?.options.keywords)).toEqual(["主题"]);
    expect(resolveSlotKeywords(entries[2]?.options.keywords)).toBeUndefined();

    currentLang = "en";
    expect(resolveSlotKeywords(entries[1]?.options.keywords)).toEqual(["theme"]);
  });
});

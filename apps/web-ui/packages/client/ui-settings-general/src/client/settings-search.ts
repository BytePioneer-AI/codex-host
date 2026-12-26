import type { SettingsSectionRow } from "./shell-contract.ts";

export interface SettingsNavGroupBucket {
  readonly key: string;
  readonly label: string | undefined;
  readonly rows: readonly SettingsSectionRow[];
}

/** Bilingual search keywords for the built-in Appearance settings section. */
export const APPEARANCE_SECTION_KEYWORDS: readonly string[] = [
  "appearance",
  "theme",
  "dark",
  "light",
  "color",
  "accent",
  "language",
  "locale",
  "i18n",
  "wallpaper",
  "background",
  "font",
  "font size",
  "typography",
  "zoom",
  "scale",
  "sidebar",
  "layout",
  "display",
  "session list",
  "thread tree",
  "navigation",
  "group chat",
  "外观",
  "显示",
  "主题",
  "深色",
  "暗色",
  "浅色",
  "配色",
  "强调色",
  "语言",
  "中文",
  "英文",
  "壁纸",
  "背景",
  "背景图片",
  "字号",
  "字体",
  "排版",
  "缩放",
  "侧栏",
  "侧边栏",
  "布局",
  "会话列表",
  "导航",
];

/** Bilingual search keywords for the built-in General settings section. */
export const GENERAL_SECTION_KEYWORDS: readonly string[] = [
  "general",
  "notification",
  "notifications",
  "push",
  "alert",
  "sound",
  "pwa",
  "install",
  "menu bar",
  "tray",
  "codex desktop",
  "shortcut",
  "shortcuts",
  "hotkey",
  "keybinding",
  "keyboard",
  "developer",
  "coding view",
  "diff",
  "transcript",
  "link",
  "browser",
  "search engine",
  "enter",
  "send",
  "markdown",
  "paste",
  "suggestion",
  "voice",
  "speech",
  "microphone",
  "workspace",
  "directory",
  "folder",
  "advanced",
  "interaction",
  "通用",
  "通知",
  "推送",
  "提醒",
  "提示音",
  "菜单栏",
  "托盘",
  "快捷键",
  "热键",
  "键盘",
  "开发者",
  "代码视图",
  "链接",
  "浏览器",
  "搜索引擎",
  "回车",
  "发送",
  "粘贴",
  "建议",
  "语音",
  "麦克风",
  "工作区",
  "默认目录",
  "高级",
];

/** Split a raw settings search query into lowercase non-empty tokens. */
export function tokenizeSettingsQuery(query: string): readonly string[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed === "") return [];
  return trimmed.split(/\s+/u).filter((token) => token.length > 0);
}

/**
 * Return whether a settings section row (together with its optional group label)
 * matches every token of the query (case-insensitive substring match).
 */
export function matchesSettingsSection(
  row: SettingsSectionRow,
  tokens: readonly string[],
  groupLabel?: string,
): boolean {
  if (tokens.length === 0) return true;
  const fields: string[] = [];
  if (groupLabel) fields.push(groupLabel.toLowerCase());
  fields.push(row.label.toLowerCase(), row.id.toLowerCase());
  if (row.keywords) {
    for (const keyword of row.keywords) {
      if (keyword) fields.push(keyword.toLowerCase());
    }
  }
  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

/** Filter grouped settings navigation buckets by search query. */
export function filterSettingsGroups(
  groups: readonly SettingsNavGroupBucket[],
  query: string,
): readonly SettingsNavGroupBucket[] {
  const tokens = tokenizeSettingsQuery(query);
  if (tokens.length === 0) return groups;
  return groups
    .map((group) => ({
      ...group,
      rows: group.rows.filter((row) => matchesSettingsSection(row, tokens, group.label)),
    }))
    .filter((group) => group.rows.length > 0);
}

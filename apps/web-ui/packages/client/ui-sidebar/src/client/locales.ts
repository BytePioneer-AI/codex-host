/** `sidebar` namespace dictionaries for shell controls and global panels. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  "session.new": "新会话",
  "session.new.label": "新建会话",
  "toggle.open": "打开侧边栏",
  "toggle.collapse": "收起侧边栏",
  "panels.label": "全局面板",
  "panels.customize": "自定义侧边栏",
  "panels.customizeHeading": "在侧边栏显示",
} satisfies Record<string, string>;

/** The sidebar namespace key union. */
export type SidebarKey = keyof typeof zh;

/** English dictionary, checked complete against the zh key set. */
export const en = {
  "session.new": "New Session",
  "session.new.label": "New session",
  "toggle.open": "Open sidebar",
  "toggle.collapse": "Collapse sidebar",
  "panels.label": "Global panels",
  "panels.customize": "Customize sidebar",
  "panels.customizeHeading": "Show in sidebar",
} satisfies Record<SidebarKey, string>;

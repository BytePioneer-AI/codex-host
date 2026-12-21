/** `sidebar` namespace dictionaries for shell controls and global panels. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  "session.new": "新会话",
  "session.new.label": "新建会话",
  "toggle.open": "打开侧边栏",
  "toggle.collapse": "收起侧边栏",
  "history.back": "后退",
  "history.forward": "前进",
  "panels.label": "全局面板",
  "panels.customizeHeading": "在侧边栏显示",
  "panels.settings.title": "侧边栏导航入口",
  "panels.settings.description": "选择在侧边栏展示的全局入口，可随时在此或右键侧边栏顶部恢复。",
  "panels.settings.reset": "重置默认",
} satisfies Record<string, string>;

/** The sidebar namespace key union. */
export type SidebarKey = keyof typeof zh;

/** English dictionary, checked complete against the zh key set. */
export const en = {
  "session.new": "New Session",
  "session.new.label": "New session",
  "toggle.open": "Open sidebar",
  "toggle.collapse": "Collapse sidebar",
  "history.back": "Back",
  "history.forward": "Forward",
  "panels.label": "Global panels",
  "panels.customizeHeading": "Show in sidebar",
  "panels.settings.title": "Sidebar navigation entries",
  "panels.settings.description":
    "Choose which global entries stay visible in the sidebar. Restore hidden entries here or by right-clicking the top sidebar navigation area.",
  "panels.settings.reset": "Reset defaults",
} satisfies Record<SidebarKey, string>;

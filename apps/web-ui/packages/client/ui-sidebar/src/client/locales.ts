/** `sidebar` namespace dictionaries for shell controls and global panels. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  "session.new": "新会话",
  "session.new.label": "新建会话",
  "toggle.open": "打开侧边栏",
  "toggle.collapse": "收起侧边栏",
  "panels.label": "全局面板",
  "panels.customizeHeading": "在侧边栏显示",
  "panels.settings.title": "侧边栏导航入口",
  "panels.settings.description":
    "选择「新会话」下方显示的全局入口；隐藏后仍可从设置或插件中心进入。桌面端也可右键点击侧边栏顶部导航区快速切换。",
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
  "panels.customizeHeading": "Show in sidebar",
  "panels.settings.title": "Sidebar navigation entries",
  "panels.settings.description":
    "Choose which global entries stay visible below New Session. Hidden entries remain reachable from Settings or Plugins; on desktop you can also right-click the top sidebar navigation area.",
} satisfies Record<SidebarKey, string>;

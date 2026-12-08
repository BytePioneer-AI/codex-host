/** `settings.theme` namespace dictionaries (the Appearance and font-size rows' copy). */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  "appearance.title": "外观",
  "appearance.light": "浅色",
  "appearance.dark": "深色",
  "appearance.system": "跟随系统",
  "fontSize.title": "字号大小",
  "fontSize.description": "仅影响会话内容的字号",
  "fontSize.unit": "px",
  "fontSize.increase": "增大字号",
  "fontSize.decrease": "减小字号",
  "uiFont.title": "界面字体",
  "uiFont.description": "单个本机字体名，留空恢复默认",
  "codeFont.title": "代码字体",
  "codeFont.description": "用于行内代码和代码块，不影响终端；留空恢复默认",
  "font.placeholder": "默认字体",
  "font.clear": "恢复默认字体",
  "font.invalid": "请输入单个有效的本机字体名称",
} satisfies Record<string, string>;

/** The settings.theme namespace key union. */
export type ThemeKey = keyof typeof zh;

/** English dictionary, checked complete against the zh key set. */
export const en = {
  "appearance.title": "Appearance",
  "appearance.light": "Light",
  "appearance.dark": "Dark",
  "appearance.system": "System",
  "fontSize.title": "Font size",
  "fontSize.description": "Only affects conversation content",
  "fontSize.unit": "px",
  "fontSize.increase": "Increase font size",
  "fontSize.decrease": "Decrease font size",
  "uiFont.title": "Interface font",
  "uiFont.description": "Single local font name; leave blank for default",
  "codeFont.title": "Code font",
  "codeFont.description": "Inline code and code blocks (not terminal); leave blank for default",
  "font.placeholder": "Default",
  "font.clear": "Restore default font",
  "font.invalid": "Enter a single valid local font name",
} satisfies Record<ThemeKey, string>;

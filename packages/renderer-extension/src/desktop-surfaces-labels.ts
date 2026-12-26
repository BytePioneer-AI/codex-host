import type { RendererSettingsLocale } from "./settings/localization.js";

/** Labels of the native-matched Roles entry and the Return-to-Group banner. */
export function desktopLabels(locale: RendererSettingsLocale): {
  readonly roles: string;
  readonly returnToGroup: (title: string) => string;
  readonly dismiss: string;
} {
  if (locale === "es")
    return {
      roles: "Roles",
      returnToGroup: (title) => `← Volver al grupo «${title}»`,
      dismiss: "Cerrar barra de navegación",
    };
  if (locale === "zh-CN") {
    return {
      roles: "角色",
      returnToGroup: (title) => `← 返回群聊「${title}」`,
      dismiss: "关闭返回条",
    };
  }
  return {
    roles: "Roles",
    returnToGroup: (title) => `← Back to “${title}”`,
    dismiss: "Dismiss return banner",
  };
}

/** Locale-owned HTML implementation name and iframe status text. */
export const zh = {
  title: "HTML",
  frame: "HTML 文档预览",
  loading: "文档渲染中...",
  failed: "无法预览这份 HTML 文档",
  visualization: "视觉稿",
  unavailable: "无法读取视觉稿。请检查文件是否存在及当前会话的读取权限。",
  tooLarge: "视觉稿超过 1 MB，请打开源文件查看。",
  changed: "文件已更改，请重新加载视觉稿。",
  reload: "重新加载",
  expand: "放大",
  restore: "还原",
  collapse: "收起",
  show: "展开",
  source: "打开源文件",
} satisfies Record<string, string>;

/** HTML renderer dictionary keys. */
export type HtmlPreviewKey = keyof typeof zh;

/** English dictionary with the same keys as the Chinese dictionary. */
export const en = {
  title: "HTML",
  frame: "HTML document preview",
  loading: "Rendering document...",
  failed: "This HTML document could not be previewed.",
  visualization: "Visualization",
  unavailable: "Cannot read this visualization. Check the file and the session's access.",
  tooLarge: "Visualization exceeds 1 MB. Open the source file to view it.",
  changed: "The file changed. Reload the visualization.",
  reload: "Reload",
  expand: "Enlarge",
  restore: "Restore",
  collapse: "Collapse",
  show: "Expand",
  source: "Open source file",
} satisfies Record<HtmlPreviewKey, string>;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** HTML preview selection and status text. */
    documentHtml: HtmlPreviewKey;
  }
}

/** Office preview copy and Host render configuration guidance. */
export const zh = {
  title: "Office (PDF)",
  printView: "当前为打印预览。查看公式或隐藏的工作表请下载原件。",
  loading: "文档渲染中...",
  downloading: "正在下载 Office 预览组件，完成后将自动显示预览。",
  retry: "重试",
  viewMissingFonts: "缺失 {count} 种字体，点击查看",
  missingFontsTitle: "缺失的字体",
  missingFontsDescription: "本次预览无法使用以下字体，预览中的文字和排版可能与原文档不同。",
  missingFontsCount: "{count} 种字体",
  closeDetails: "关闭字体详情",
  unavailable: "Office 预览组件不可用或下载失败，请检查运行 Web 的电脑的网络后重试。",
  invalid: "无法预览此 Office 文件。文件可能已损坏、受密码保护，或与扩展名不符。",
  tooLarge: "Office 文件或转换后的 PDF 超过预览大小上限，请缩小文件或调整预览配置。",
  failed: "Office 转换失败，未生成可用的 PDF。请检查该文件后重试。",
  timeout: "Office 转换超时，请重试。",
  busy: "Office 预览任务较多，请稍后重试。",
  changed: "文件在读取时已更改，请重新打开预览。",
} satisfies Record<string, string>;

/** Office preview locale keys. */
export type OfficePreviewKey = keyof typeof zh;

/** English translations checked against the Chinese key set. */
export const en = {
  title: "Office (PDF)",
  printView: "Print preview. Download the original to inspect formulas and hidden sheets.",
  loading: "Rendering document...",
  downloading: "Downloading the Office preview component. The preview will appear automatically.",
  retry: "Retry",
  viewMissingFonts: "Missing fonts: {count}. Click to view.",
  missingFontsTitle: "Missing fonts",
  missingFontsDescription:
    "These fonts are unavailable for this preview. Text and layout may differ from the original document.",
  missingFontsCount: "Fonts: {count}",
  closeDetails: "Close font details",
  unavailable:
    "The Office preview component is unavailable or failed to download. Check the network on the computer running Web and try again.",
  invalid:
    "This Office file cannot be previewed. It may be damaged, password protected, or have the wrong extension.",
  tooLarge:
    "The Office file or converted PDF exceeds the preview size limit. Reduce the file size or adjust the preview configuration.",
  failed: "Office conversion did not produce a usable PDF. Check the file and try again.",
  timeout: "Office conversion timed out. Try again.",
  busy: "Office preview is busy. Try again shortly.",
  changed: "The file changed while being read. Reopen the preview.",
} satisfies Record<OfficePreviewKey, string>;

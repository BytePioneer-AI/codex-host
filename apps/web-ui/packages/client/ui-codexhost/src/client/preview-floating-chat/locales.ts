import type { MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";

export const PREVIEW_FLOATING_CHAT_LOCALE_NS = "codexhost.previewFloatingChat" as const;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    [PREVIEW_FLOATING_CHAT_LOCALE_NS]: PreviewFloatingChatLocaleKey;
  }
}

export const en = {
  "region.label": "Floating conversation",
  "capsule.expand": "Expand conversation",
  "capsule.collapse": "Collapse conversation",
  "capsule.hide": "Hide capsule",
  "capsule.restore": "Show floating chat",
  "capsule.defaultTitle": "Current session",
  "capsule.runningFallback": "Working…",
  "capsule.toolActivity": "Running {tool}",
  "status.running": "Running",
  "status.idle": "Idle",
  "status.error": "Error",
  "status.unread": "New reply",
  "drawer.empty": "Send a message to continue this session.",
  "drawer.role.user": "You",
  "drawer.role.assistant": "Assistant",
  "drawer.role.error": "Error",
  "drawer.pending": "Sending…",
  "drawer.streaming": "Responding…",
  "quote.fallback": "Quoted snippet",
  "quote.remove": "Remove quote {label}",
  "composer.placeholder": "Ask about this preview…",
  "composer.inputLabel": "Message",
  "composer.send": "Send",
  "composer.stop": "Stop",
  "composer.sendError": "Could not send message.",
  "composer.stopError": "Could not stop run.",
  "composer.hint": "Enter to send · Shift+Enter for newline",
  "markdown.copy": "Copy",
  "markdown.copied": "Copied",
  "markdown.code": "Code",
  "markdown.wrap": "Wrap lines",
  "markdown.unwrap": "No wrap",
  "markdown.footnotes": "Footnotes",
  "markdown.mermaid.expand": "Expand diagram",
  "markdown.mermaid.close": "Close",
  "markdown.mermaid.zoomIn": "Zoom in",
  "markdown.mermaid.zoomOut": "Zoom out",
  "markdown.mermaid.fit": "Fit",
  "markdown.mermaid.download": "Download",
  "markdown.mermaid.downloading": "Downloading…",
  "markdown.mermaid.downloadFailed": "Download failed",
  "markdown.mermaid.diagram": "Diagram",
  "markdown.mermaid.source": "Source",
  "markdown.mermaid.failed": "Diagram render failed",
} as const;

export type PreviewFloatingChatLocaleKey = keyof typeof en;

export const zh: Record<PreviewFloatingChatLocaleKey, string> = {
  "region.label": "悬浮对话",
  "capsule.expand": "展开对话",
  "capsule.collapse": "收起对话",
  "capsule.hide": "隐藏胶囊",
  "capsule.restore": "恢复悬浮对话",
  "capsule.defaultTitle": "当前会话",
  "capsule.runningFallback": "正在处理…",
  "capsule.toolActivity": "正在运行 {tool}",
  "status.running": "运行中",
  "status.idle": "空闲",
  "status.error": "异常",
  "status.unread": "有新回复",
  "drawer.empty": "发送消息以继续当前会话。",
  "drawer.role.user": "你",
  "drawer.role.assistant": "助手",
  "drawer.role.error": "错误",
  "drawer.pending": "发送中…",
  "drawer.streaming": "回复中…",
  "quote.fallback": "引用片段",
  "quote.remove": "移除引用 {label}",
  "composer.placeholder": "围绕当前预览继续提问…",
  "composer.inputLabel": "消息输入",
  "composer.send": "发送",
  "composer.stop": "停止",
  "composer.sendError": "消息发送失败。",
  "composer.stopError": "停止运行失败。",
  "composer.hint": "Enter 发送 · Shift+Enter 换行",
  "markdown.copy": "复制",
  "markdown.copied": "已复制",
  "markdown.code": "代码",
  "markdown.wrap": "自动换行",
  "markdown.unwrap": "取消换行",
  "markdown.footnotes": "脚注",
  "markdown.mermaid.expand": "放大图表",
  "markdown.mermaid.close": "关闭",
  "markdown.mermaid.zoomIn": "放大",
  "markdown.mermaid.zoomOut": "缩小",
  "markdown.mermaid.fit": "适应窗口",
  "markdown.mermaid.download": "下载",
  "markdown.mermaid.downloading": "下载中…",
  "markdown.mermaid.downloadFailed": "下载失败",
  "markdown.mermaid.diagram": "图表",
  "markdown.mermaid.source": "源码",
  "markdown.mermaid.failed": "图表渲染失败",
};

export function previewFloatingChatMarkdownLabels(
  t: TranslateNS<typeof PREVIEW_FLOATING_CHAT_LOCALE_NS>,
): MarkdownLabels {
  return {
    code: {
      copyLabel: t("markdown.copy"),
      copiedLabel: t("markdown.copied"),
      toolbarLabels: {
        codeLabel: t("markdown.code"),
        wrapLabel: t("markdown.wrap"),
        unwrapLabel: t("markdown.unwrap"),
      },
    },
    footnotes: t("markdown.footnotes"),
    mermaid: {
      expand: t("markdown.mermaid.expand"),
      close: t("markdown.mermaid.close"),
      zoomIn: t("markdown.mermaid.zoomIn"),
      zoomOut: t("markdown.mermaid.zoomOut"),
      fit: t("markdown.mermaid.fit"),
      download: t("markdown.mermaid.download"),
      downloading: t("markdown.mermaid.downloading"),
      downloadFailed: t("markdown.mermaid.downloadFailed"),
      diagram: t("markdown.mermaid.diagram"),
      source: t("markdown.mermaid.source"),
      failed: t("markdown.mermaid.failed"),
    },
  };
}

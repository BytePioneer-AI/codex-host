import type { MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";

export const RELATED_THREADS_LOCALE_NS = "codexhost.relatedThreads" as const;

export const en = {
  "header.button.label": "Related",
  "header.button.title": "View subagents and persistent side chats in the right sidebar",
  "header.section.subagents": "Subagents",
  "header.section.sidechats": "Side chats",
  "header.empty.subagents": "No direct subagents for this conversation.",
  "header.empty.sidechats": "No persistent side chats attached to this conversation.",
  "header.loadMore": "Load more",
  "header.loading": "Loading…",
  "header.refresh": "Refresh",
  "header.error": "Could not load related conversations.",
  "kind.subagent": "Subagent",
  "kind.sidechat": "Side chat",
  "status.running": "Running",
  "status.inProgress": "In progress",
  "status.pendingInit": "Waiting to initialize",
  "status.completed": "Completed",
  "status.failed": "Failed",
  "status.interrupted": "Interrupted",
  "status.idle": "Idle",
  "status.notLoaded": "Saved",
  "status.unknown": "Unknown",
  "status.reconnecting": "Reconnecting…",
  "viewer.readonlyNote": "Read-only view · Closing this tab will not stop running tasks",
  "viewer.loadOlder": "Load older turns",
  "viewer.olderError": "Could not load older turns. Try loading them again.",
  "viewer.loading": "Loading history…",
  "viewer.empty": "No turns recorded yet.",
  "viewer.unavailable": "This related conversation is currently unavailable.",
  "viewer.coldReadUnavailable":
    "Body is unavailable in read-only mode because this cold Harness session requires resuming to load history.",
  "viewer.unknownBoundaryUnavailable":
    "Body is hidden in read-only mode because this Side Chat's inherited turn boundary could not be verified.",
  "viewer.snapshotOnly": "Snapshot mode · click refresh to check for new updates",
  "viewer.refresh": "Refresh",
  "viewer.refreshFailed": "Could not refresh. Still showing the last verified snapshot.",
  "viewer.reasoning": "Reasoning",
  "viewer.command": "Command",
  "viewer.fileChanges": "File changes",
  "viewer.compaction": "Context compacted",
  "viewer.nestedCollab": "Subagent activity",
  "viewer.imageUnavailable": "Image unavailable",
  "viewer.imageLookOlder": "Look on the next older page",
  "viewer.quotedExcerpt": "Quoted",
  "viewer.annotationNote": "Note",
  "viewer.annotationCopy": "Copy quote",
  "collab.tool.spawnAgent": "Spawned subagent",
  "collab.tool.sendInput": "Sent input to subagent",
  "collab.tool.wait": "Waited for subagent",
  "collab.tool.closeAgent": "Closed subagent",
  "collab.tool.resumeAgent": "Resumed subagent",
  "collab.tool.default": "Subagent collaboration",
  "collab.viewAside": "View in right sidebar",
  "collab.verifying": "Checking…",
  "collab.pendingId": "Waiting for subagent session ID",
  "collab.notViewable": "Call recorded (not a direct child of this conversation)",
  "deeplink.unavailable": "Unable to open the linked subagent or side chat.",
  "deeplink.offline": "Cannot verify this linked conversation while the local Host is offline.",
  "notice.dismiss": "Dismiss",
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

export type RelatedThreadsLocaleKey = keyof typeof en;

export const zh: Record<RelatedThreadsLocaleKey, string> = {
  "header.button.label": "关联对话",
  "header.button.title": "在右栏只读查看子代理与持久侧边聊天",
  "header.section.subagents": "子代理",
  "header.section.sidechats": "侧边聊天",
  "header.empty.subagents": "当前会话暂无直接子代理。",
  "header.empty.sidechats": "当前会话暂无挂靠的持久侧边聊天。",
  "header.loadMore": "加载更多",
  "header.loading": "加载中…",
  "header.refresh": "刷新",
  "header.error": "无法加载关联对话。",
  "kind.subagent": "子代理",
  "kind.sidechat": "侧边聊天",
  "status.running": "运行中",
  "status.inProgress": "进行中",
  "status.pendingInit": "等待初始化",
  "status.completed": "已完成",
  "status.failed": "失败",
  "status.interrupted": "已中断",
  "status.idle": "空闲",
  "status.notLoaded": "已保存",
  "status.unknown": "未知",
  "status.reconnecting": "重连中…",
  "viewer.readonlyNote": "只读查看 · 关闭此标签不会停止后台运行",
  "viewer.loadOlder": "加载更早的回合",
  "viewer.olderError": "无法加载更早的回合，请重试。",
  "viewer.loading": "正在加载历史…",
  "viewer.empty": "暂无对话回合。",
  "viewer.unavailable": "该关联对话当前不可查看。",
  "viewer.coldReadUnavailable":
    "该冷会话对应的 Harness 需要恢复会话才能加载正文；为避免只读查看触发恢复，当前仅展示摘要。",
  "viewer.unknownBoundaryUnavailable":
    "该侧边聊天的继承回合边界缺失或不可靠，为防止展示父会话正文，当前仅展示摘要。",
  "viewer.snapshotOnly": "快照模式 · 可点击右上角刷新获取最新内容",
  "viewer.refresh": "刷新",
  "viewer.refreshFailed": "刷新失败，仍显示上次已确认的快照。",
  "viewer.reasoning": "思考过程",
  "viewer.command": "命令执行",
  "viewer.fileChanges": "文件变更",
  "viewer.compaction": "上下文已压缩",
  "viewer.nestedCollab": "子代理协作",
  "viewer.imageUnavailable": "图片不可用",
  "viewer.imageLookOlder": "在更早一页查找",
  "viewer.quotedExcerpt": "引用内容",
  "viewer.annotationNote": "批注",
  "viewer.annotationCopy": "复制引用",
  "collab.tool.spawnAgent": "委派子代理",
  "collab.tool.sendInput": "向子代理发送指令",
  "collab.tool.wait": "等待子代理",
  "collab.tool.closeAgent": "关闭子代理",
  "collab.tool.resumeAgent": "恢复子代理",
  "collab.tool.default": "子代理协作",
  "collab.viewAside": "在右栏查看",
  "collab.verifying": "核验中…",
  "collab.pendingId": "等待分配子代理会话 ID",
  "collab.notViewable": "已记录调用（非当前会话的直接子代理）",
  "deeplink.unavailable": "无法打开该关联子代理或侧边聊天。",
  "deeplink.offline": "当前本机 Host 离线，无法核验并打开该关联对话链接。",
  "notice.dismiss": "关闭",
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

/** Known collaboration statuses use this locale; preserve adapter-specific labels verbatim. */
export function relatedStatusLabel(
  status: string,
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
): string {
  switch (status) {
    case "running":
    case "inProgress":
    case "pendingInit":
    case "completed":
    case "failed":
    case "interrupted":
    case "idle":
    case "notLoaded":
    case "unknown":
    case "reconnecting":
      return t(`status.${status}`);
    default:
      return status;
  }
}

export function relatedMarkdownLabels(
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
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

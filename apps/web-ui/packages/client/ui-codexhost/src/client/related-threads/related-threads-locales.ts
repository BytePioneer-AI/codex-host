import type { MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";

export const RELATED_THREADS_LOCALE_NS = "codexhost.relatedThreads" as const;

export const en = {
  "panel.tab.title": "Subagents",
  "panel.guide.description": "Inspect subagents and side chats for this conversation",
  "header.button.label": "Subagents",
  "header.button.title": "Open Subagents panel",
  "list.section.active": "Active · {count}",
  "list.section.done": "Done · {count}",
  "list.section.sidechats": "Side chats · {count}",
  "list.empty.sidechats": "No side chats yet",
  "list.newSideChat": "New side chat",
  "list.newEphemeralSideChat": "New temporary side chat",
  "list.sidechatCreateError": "Could not create a side chat.",
  "list.empty.active": "No active subagents",
  "list.empty.done": "No finished subagents yet",
  "list.loadMore": "Load more",
  "list.loading": "Loading…",
  "list.error": "Could not load subagents.",
  "list.sidechatError": "Could not load Side Chats.",
  "list.unsupported": "Related threads are available for local sessions only.",
  "list.retry": "Retry",
  "list.status.working": "Working",
  "list.status.failed": "Failed",
  "kind.subagent": "Subagent",
  "kind.sidechat": "Side chat",
  "effort.low": "Low",
  "effort.medium": "Medium",
  "effort.high": "High",
  "effort.xhigh": "Max",
  "status.running": "Working",
  "status.inProgress": "Working",
  "status.pendingInit": "Starting",
  "status.completed": "Finished",
  "status.failed": "Failed",
  "status.interrupted": "Interrupted",
  "status.idle": "Idle",
  "status.notLoaded": "Saved",
  "status.unknown": "Unknown",
  "status.reconnecting": "Reconnecting…",
  "group.summary.named.active": "{names} working",
  "group.summary.named.completed": "{names} finished",
  "group.summary.named.failed": "{names} failed",
  "group.summary.named.interrupted": "{names} interrupted",
  "group.summary.named.stopped": "{names} stopped",
  "group.summary.named.unavailable": "{names} unavailable",
  "group.summary.one.active": "1 agent working",
  "group.summary.one.completed": "1 agent finished",
  "group.summary.one.failed": "1 agent failed",
  "group.summary.one.interrupted": "1 agent interrupted",
  "group.summary.one.stopped": "1 agent stopped",
  "group.summary.one.unavailable": "1 agent unavailable",
  "group.summary.many.active": "{count} agents working",
  "group.summary.many.completed": "{count} agents finished",
  "group.summary.many.failed": "{count} agents failed",
  "group.summary.many.interrupted": "{count} agents interrupted",
  "group.summary.many.stopped": "{count} agents stopped",
  "group.summary.many.unavailable": "{count} agents unavailable",
  "group.summary.pendingActive": "Starting an agent",
  "group.summary.pendingFallback": "Subagent activity",
  "group.row.messagedPrefix": "Messaged",
  "group.row.messagedSuffix": "",
  "group.row.closed": "stopped",
  "group.row.resumed": "resumed",
  "group.row.status.active": "working",
  "group.row.status.completed": "finished",
  "group.row.status.failed": "failed",
  "group.row.status.interrupted": "interrupted",
  "group.row.status.stopped": "stopped",
  "group.row.status.unavailable": "unavailable",
  "group.row.usesModel": "Uses {model}",
  "viewer.back": "Back to subagents",
  "viewer.sidechatTemporary": "Temporary",
  "viewer.sidechatComposer.placeholder": "Message this side chat…",
  "viewer.sidechatComposer.send": "Send",
  "viewer.sidechatComposer.sending": "Sending…",
  "viewer.sidechatComposer.error": "Message could not be sent.",
  "viewer.loadOlder": "Load older turns",
  "viewer.olderError": "Could not load older turns.",
  "viewer.loading": "Loading…",
  "viewer.empty": "No turns recorded yet.",
  "viewer.unavailable": "This conversation is currently unavailable.",
  "viewer.coldReadUnavailable":
    "History is currently unavailable in read-only mode. Retrying does not resume the session.",
  "viewer.unknownBoundaryUnavailable":
    "Transcript is hidden because this side chat's inherited turn boundary could not be verified.",
  "viewer.snapshotOnly": "Showing snapshot",
  "viewer.refresh": "Refresh",
  "viewer.refreshFailed": "Could not refresh. Showing the last verified snapshot.",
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
  "panel.tab.title": "子智能体",
  "panel.guide.description": "查看当前会话的子智能体与分支对话",
  "header.button.label": "子智能体",
  "header.button.title": "打开子智能体面板",
  "list.section.active": "活跃 · {count}",
  "list.section.done": "已结束 · {count}",
  "list.section.sidechats": "分支对话 · {count}",
  "list.empty.sidechats": "暂无分支对话",
  "list.newSideChat": "新建分支对话",
  "list.newEphemeralSideChat": "新建临时分支对话",
  "list.sidechatCreateError": "无法新建分支对话。",
  "list.empty.active": "没有已开启的子代理",
  "list.empty.done": "暂无已结束的子代理",
  "list.loadMore": "加载更多",
  "list.loading": "加载中…",
  "list.error": "无法加载子智能体。",
  "list.sidechatError": "无法加载分支对话。",
  "list.unsupported": "只有本机会话支持查看关联会话。",
  "list.retry": "重试",
  "list.status.working": "进行中",
  "list.status.failed": "失败",
  "kind.subagent": "子智能体",
  "kind.sidechat": "分支对话",
  "effort.low": "轻度",
  "effort.medium": "中等",
  "effort.high": "深度",
  "effort.xhigh": "极致",
  "status.running": "进行中",
  "status.inProgress": "进行中",
  "status.pendingInit": "正在启动",
  "status.completed": "已完成",
  "status.failed": "失败",
  "status.interrupted": "已中断",
  "status.idle": "空闲",
  "status.notLoaded": "已保存",
  "status.unknown": "未知",
  "status.reconnecting": "正在重连…",
  "group.summary.named.active": "{names} 正在工作",
  "group.summary.named.completed": "{names} 已完成",
  "group.summary.named.failed": "{names} 失败",
  "group.summary.named.interrupted": "{names} 已中断",
  "group.summary.named.stopped": "{names} 已停止",
  "group.summary.named.unavailable": "{names} 不可用",
  "group.summary.one.active": "1 个子智能体正在工作",
  "group.summary.one.completed": "1 个子智能体已完成",
  "group.summary.one.failed": "1 个子智能体失败",
  "group.summary.one.interrupted": "1 个子智能体已中断",
  "group.summary.one.stopped": "1 个子智能体已停止",
  "group.summary.one.unavailable": "1 个子智能体不可用",
  "group.summary.many.active": "{count} 个子智能体正在工作",
  "group.summary.many.completed": "{count} 个子智能体已完成",
  "group.summary.many.failed": "{count} 个子智能体失败",
  "group.summary.many.interrupted": "{count} 个子智能体已中断",
  "group.summary.many.stopped": "{count} 个子智能体已停止",
  "group.summary.many.unavailable": "{count} 个子智能体不可用",
  "group.summary.pendingActive": "正在启动子智能体",
  "group.summary.pendingFallback": "子智能体活动",
  "group.row.messagedPrefix": "已向",
  "group.row.messagedSuffix": "发送消息",
  "group.row.closed": "已停止",
  "group.row.resumed": "已恢复",
  "group.row.status.active": "正在工作",
  "group.row.status.completed": "已完成",
  "group.row.status.failed": "失败",
  "group.row.status.interrupted": "已中断",
  "group.row.status.stopped": "已停止",
  "group.row.status.unavailable": "不可用",
  "group.row.usesModel": "使用 {model}",
  "viewer.back": "返回子智能体列表",
  "viewer.sidechatTemporary": "临时",
  "viewer.sidechatComposer.placeholder": "给分支对话发消息…",
  "viewer.sidechatComposer.send": "发送",
  "viewer.sidechatComposer.sending": "发送中…",
  "viewer.sidechatComposer.error": "消息发送失败。",
  "viewer.loadOlder": "加载更早的回合",
  "viewer.olderError": "无法加载更早的回合。",
  "viewer.loading": "加载中…",
  "viewer.empty": "暂无对话记录。",
  "viewer.unavailable": "该对话当前不可查看。",
  "viewer.coldReadUnavailable": "暂时无法以只读方式显示历史。重试不会恢复会话。",
  "viewer.unknownBoundaryUnavailable": "该分支对话的继承边界暂未确认，当前仅展示摘要。",
  "viewer.snapshotOnly": "当前为快照模式",
  "viewer.refresh": "刷新",
  "viewer.refreshFailed": "刷新失败，仍显示上次已确认的快照。",
  "deeplink.unavailable": "无法打开该子智能体或分支对话。",
  "deeplink.offline": "本机服务离线，无法核验该链接。",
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

export function relatedEffortLabel(
  effort: string | null | undefined,
  t: TranslateNS<typeof RELATED_THREADS_LOCALE_NS>,
): string | null {
  const normalized = effort?.trim().toLowerCase();
  if (!normalized) return null;
  switch (normalized) {
    case "low":
      return t("effort.low");
    case "medium":
      return t("effort.medium");
    case "high":
      return t("effort.high");
    case "xhigh":
    case "max":
      return t("effort.xhigh");
    default:
      return effort!.trim();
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

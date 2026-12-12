/**
 * `sidebarDocumentPreview` namespace dictionaries.
 *
 * The failure lines are the point of this file: a preview that cannot show a
 * page has to say which of several different things went wrong, and each one
 * suggests a different next step for the reader.
 */

/** Simplified Chinese dictionary and key-set source of truth. */
export const zh = {
  loading: "文档渲染中...",
  loadMore: "加载更多",
  changed: "文件已更新，当前显示为旧内容",
  reloadNow: "重新载入",
  reload: "重新读取文件",
  autoRefresh: "自动刷新",
  "autoRefresh.enable": "开启自动刷新",
  "autoRefresh.disable": "关闭自动刷新",
  "wrap.enable": "自动换行",
  "wrap.disable": "取消换行",
  "wrap.aria": "自动换行",
  "view.label": "查看文件或变更",
  "view.file": "文件",
  "view.changes": "变更",
  "diff.code": "代码",
  "diff.wrap": "自动换行",
  "diff.unwrap": "取消换行",
  "diff.copy": "复制",
  "diff.copied": "已复制",
  "diff.collapseAria": "折叠差异",
  "diff.expandAria": "展开 {count} 行隐藏内容",
  "diff.collapse": "折叠",
  "diff.expand": "展开 {count} 行",
  openWith: "打开方式",
  "originalFile.open": "在主机默认应用中打开",
  "originalFile.opening": "正在打开原文件…",
  "originalFile.openFailed": "打开失败，点击重试",
  "viewer.text": "纯文本",
  resourceUnavailable: "文件资源服务不可用",
  rendererUnavailable: "预览器 {name} 不可用",
  unsupportedFile: "该格式文件暂时无法预览",
  "error.notFound": "文件不存在，可能已被移动或删除",
  "error.tooLarge": "单页内容超过 {limit} 上限，无法读取",
  "error.notText": "该格式文件暂时无法预览",
  "error.notRegularFile": "该路径不是普通文件，没有可显示的内容",
  "error.outsideWorkspace": "该文件位于工作区之外，无法读取",
  "error.remoteUpgradeRequired": "远程主机版本过旧，不支持工作区文件预览，请升级对端 codexhost",
  "error.remoteOfficeUnsupported": "远程主机版本过旧或未启用 Office 预览，请升级对端 codexhost",
  "error.remoteDraftUnsubmitted": "请先发送第一条消息创建远程会话后再预览工作区文件",
  "error.remoteUnsupported": "当前远程主机暂不支持工作区文件预览",
  "error.remoteOffline": "远程主机当前离线或已禁用，请重新连接后重试",
  "error.remoteTimeout": "远程主机读取超时，请重试",
  "error.unavailable": "读取失败：{message}",
  retry: "重试",
} satisfies Record<string, string>;

/** Text-preview dictionary key union. */
export type SidebarDocumentPreviewKey = keyof typeof zh;

/** English dictionary, checked against the Chinese key set. */
export const en = {
  loading: "Rendering document...",
  loadMore: "Load more",
  changed: "The file has changed, showing the previous content.",
  reloadNow: "Reload",
  reload: "Read the file again",
  autoRefresh: "Auto refresh",
  "autoRefresh.enable": "Enable auto refresh",
  "autoRefresh.disable": "Disable auto refresh",
  "wrap.enable": "Turn on line wrap",
  "wrap.disable": "Turn off line wrap",
  "wrap.aria": "Line wrap",
  "view.label": "View file or changes",
  "view.file": "File",
  "view.changes": "Changes",
  "diff.code": "Code",
  "diff.wrap": "Wrap lines",
  "diff.unwrap": "Unwrap lines",
  "diff.copy": "Copy",
  "diff.copied": "Copied",
  "diff.collapseAria": "Collapse diff",
  "diff.expandAria": "Expand {count} hidden lines",
  "diff.collapse": "Collapse",
  "diff.expand": "Expand {count} lines",
  openWith: "Open with",
  "originalFile.open": "Open in default app on Host",
  "originalFile.opening": "Opening original file…",
  "originalFile.openFailed": "Could not open; click to retry",
  "viewer.text": "Plain text",
  resourceUnavailable: "The file resource service is unavailable.",
  rendererUnavailable: "The {name} preview is unavailable.",
  unsupportedFile: "Preview is not available for this file type yet.",
  "error.notFound": "File not found. It may have been moved or deleted.",
  "error.tooLarge": "This page exceeds the {limit} limit and cannot be read.",
  "error.notText": "Preview is not available for this file type yet.",
  "error.notRegularFile": "Not a regular file, nothing to display.",
  "error.outsideWorkspace": "This file is outside the workspace and cannot be read.",
  "error.remoteUpgradeRequired":
    "The remote host is running an older version that does not support workspace file preview. Upgrade codexhost on the remote host.",
  "error.remoteOfficeUnsupported":
    "The remote host does not support Office document preview. Upgrade codexhost on the remote host.",
  "error.remoteDraftUnsubmitted":
    "Send the first message to create the remote thread before previewing workspace files.",
  "error.remoteUnsupported": "Workspace file preview is not supported for this remote host.",
  "error.remoteOffline": "The remote host is offline or disabled. Reconnect and try again.",
  "error.remoteTimeout": "The remote host timed out while reading this file. Try again.",
  "error.unavailable": "Read failed: {message}",
  retry: "Retry",
} satisfies Record<SidebarDocumentPreviewKey, string>;

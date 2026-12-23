/**
 * `sidebarFiles` namespace dictionaries, and the namespace's declaration.
 *
 * The failure lines name what the tree could not list, one code each, because a
 * directory that is gone, one outside the workspace, and a path that is not a
 * directory each suggest a different next step.
 *
 * The namespace merge lives with its key set so that any module naming
 * `TranslateNS<'sidebarFiles'>` or `PropsLocale<'sidebarFiles'>` needs only this
 * file, whichever entry a program loads first.
 */
import type {} from "@deepseek-ai/dsh-client-ui-slots";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** File-tree type name, guide entry, row states, and failure lines. */
    sidebarFiles: SidebarFilesKey;
  }
}

/** Simplified Chinese dictionary and key-set source of truth. */
export const zh = {
  "shortcut.noSession": "请先选择会话",
  "type.label": "文件",
  "guide.title": "工作区文件",
  "guide.description": "浏览会话工作区的文件",
  loading: "正在读取…",
  empty: "空目录",
  truncated: "条目太多，只显示了一部分。",
  noWorkspace: "这个会话没有工作区目录。",
  "mention.noMatches": "没有匹配的文件或目录。",
  reload: "重新读取",
  autoRefresh: "自动刷新",
  "autoRefresh.enable": "开启自动刷新",
  "autoRefresh.disable": "关闭自动刷新",
  "entry.other": "这不是文件或目录，没法打开。",
  "error.notFound": "这个目录不在了。可能已被移动或删除。",
  "error.outsideWorkspace": "这个目录在工作区之外，侧栏不会读取它。",
  "error.notDirectory": "这不是一个目录。",
  "error.remoteUpgradeRequired": "远程主机版本过旧，不支持工作区文件浏览，请升级对端 codexhost。",
  "error.remoteUnsupported": "当前远程主机暂不支持工作区文件浏览。",
  "error.remoteOffline": "远程主机当前离线或已禁用，请重新连接后重试。",
  "error.unavailable": "读取失败：{message}",
  "filter.label": "文件范围筛选",
  "filter.all": "全部",
  "filter.changed": "已改动",
  "filter.turn": "本轮",
  "search.placeholder": "筛选文件，? 开头搜内容",
  "search.aria": "搜索工作区文件或内容",
  "search.clear": "清除搜索",
  "search.contentBadge": "全文",
  "search.contentHint": "在 ? 后输入关键词搜索文件内容",
  "search.searching": "正在搜索…",
  "search.noResults": "没有匹配结果",
  "search.truncated": "结果已达上限，请缩小关键词范围",
  "search.timedOut": "搜索超时，仅显示部分匹配结果",
  "search.contentUnsupported": "当前远程工作区暂不支持全文内容搜索",
  "search.failed": "搜索失败：{message}",
  "changed.loading": "正在检查 Git 改动…",
  "changed.empty": "当前工作区没有未提交改动",
  "changed.notRepo": "当前目录不是 Git 仓库",
  "changed.remoteUnsupported": "远程主机暂不支持查看 Git 改动列表",
  "changed.failed": "无法读取 Git 状态：{message}",
  "turn.empty": "本轮对话暂无 Agent 文件改动",
  "drag.hint": "拖拽到输入框引用",
  "multiRoot.primary": "主目录",
  "multiRoot.folderCount": "{n} 目录",
} satisfies Record<string, string>;

/** Files dictionary key union. */
export type SidebarFilesKey = keyof typeof zh;

/** English dictionary, checked against the Chinese key set. */
export const en = {
  "shortcut.noSession": "Select a session first",
  "type.label": "Files",
  "guide.title": "Workspace files",
  "guide.description": "Browse files in this session's workspace",
  loading: "Reading…",
  empty: "Empty directory",
  truncated: "Too many entries, showing only some of them.",
  noWorkspace: "This session has no workspace directory.",
  "mention.noMatches": "No matching files or directories.",
  reload: "Reload",
  autoRefresh: "Auto refresh",
  "autoRefresh.enable": "Enable auto refresh",
  "autoRefresh.disable": "Disable auto refresh",
  "entry.other": "Not a file or a directory, so it cannot be opened.",
  "error.notFound": "That directory is gone. It may have been moved or deleted.",
  "error.outsideWorkspace":
    "That directory is outside the workspace, so the sidebar will not read it.",
  "error.notDirectory": "That is not a directory.",
  "error.remoteUpgradeRequired":
    "The remote host is running an older version that does not support workspace file browsing. Upgrade codexhost on the remote host.",
  "error.remoteUnsupported": "Workspace file browsing is not supported for this remote host.",
  "error.remoteOffline": "The remote host is offline or disabled. Reconnect and try again.",
  "error.unavailable": "Read failed: {message}",
  "filter.label": "Filter files",
  "filter.all": "All",
  "filter.changed": "Changed",
  "filter.turn": "This Turn",
  "search.placeholder": "Filter files, ? to search content",
  "search.aria": "Search workspace files or content",
  "search.clear": "Clear search",
  "search.contentBadge": "Text",
  "search.contentHint": "Type keywords after ? to search file contents",
  "search.searching": "Searching…",
  "search.noResults": "No matching results",
  "search.truncated": "Result limit reached; narrow your query",
  "search.timedOut": "Search timed out; showing partial matches",
  "search.contentUnsupported": "Full-text search is unavailable for this remote workspace",
  "search.failed": "Search failed: {message}",
  "changed.loading": "Checking Git changes…",
  "changed.empty": "No uncommitted changes in this workspace",
  "changed.notRepo": "This directory is not a Git repository",
  "changed.remoteUnsupported": "Git changed files are unavailable for remote hosts",
  "changed.failed": "Could not read Git status: {message}",
  "turn.empty": "No Agent file changes in this turn",
  "drag.hint": "Drag into composer to reference",
  "multiRoot.primary": "Primary",
  "multiRoot.folderCount": "{n} folders",
} satisfies Record<SidebarFilesKey, string>;

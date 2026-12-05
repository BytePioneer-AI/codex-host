/** Localized Chinese and English copy for the Git workbench (`codexhostGit`). */
import type {} from "@deepseek-ai/dsh-client-ui-slots";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import type { GitCommitGraphLabels, GitDiffViewLabels } from "./git-workbench-types.ts";

export const GIT_LOCALE_NS = "codexhostGit";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** Git workbench right-sidebar tab copy. */
    codexhostGit: GitLocaleKey;
  }
}

export const zh = {
  "type.label": "Git",
  "guide.title": "Git 变更",
  "guide.description": "查看更改、暂存提交与提交线",
  "shortcut.noSession": "请先选择会话",

  "tabs.changes": "更改",
  "tabs.commits": "提交线",

  "branch.detached": "游离 HEAD（{sha}）",
  "branch.unknown": "分支",
  "branch.switchTitle": "切换或新建分支",
  "branch.searchPlaceholder": "搜索分支…",
  "branch.local": "本地分支",
  "branch.remote": "远程分支",
  "branch.empty": "没有匹配的分支",
  "branch.loading": "正在读取分支…",
  "branch.createLabel": "基于当前新建分支",
  "branch.createPlaceholder": "输入新分支名，例如 feat/fix-login",
  "branch.createAction": "创建",
  "branch.pull": "拉取",
  "branch.push": "推送",
  "branch.refresh": "刷新",

  "commit.placeholder": "输入提交说明（{shortcut} 提交）",
  "commit.button": "提交",
  "commit.more": "更多提交方式",
  "commit.commitAndPush": "提交并推送",
  "commit.amend": "修补上次提交（Amend）",
  "commit.amendHint": "将暂存改动并入最近一次提交",
  "commit.draftWithAi": "让 AI 起草说明",
  "commit.draftPrompt":
    "请查看当前工作区的 git 改动（优先看已暂存内容，如未暂存则看未暂存改动），帮我起草一条简明规范的 commit message。",
  "commit.emptyMessage": "请先填写提交说明",
  "commit.nothingStaged": "没有已暂存的更改可提交",

  "filter.placeholder": "按文件名过滤…",
  "filter.clear": "清除过滤",
  "view.tree": "切换为目录树视图",
  "view.flat": "切换为平铺视图",

  "group.conflicts": "存在冲突",
  "group.conflictsHint": "有 {count} 个文件存在合并冲突，请先在编辑器或终端解决。",
  "group.staged": "暂存的更改",
  "group.changes": "更改",
  "group.unstageAll": "全部取消暂存",
  "group.stageAll": "全部暂存",
  "group.discardAll": "全部丢弃",
  "group.discardAllConfirm": "确认丢弃全部 {count} 个未暂存更改？此操作不可撤销。",
  "group.confirm": "确认丢弃",
  "group.cancel": "取消",

  "file.stage": "暂存更改",
  "file.unstage": "取消暂存",
  "file.discard": "丢弃更改",
  "file.discardConfirm": "确认丢弃「{path}」的更改？",
  "file.noMatches": "没有匹配的文件",

  "state.loading": "正在读取 Git 状态…",
  "state.notRepoTitle": "当前目录不是 Git 仓库",
  "state.notRepoDescription": "初始化 Git 仓库或切换到包含 Git 的项目目录后即可在此查看变更。",
  "state.remoteUnsupportedTitle": "暂不支持远程会话的 Git 工作台",
  "state.remoteUnsupportedDescription": "当前仅支持本地工作区的 Git 查看与操作。",
  "state.readOnlyBanner": "当前工作区为只读模式，仅可查看变更与提交记录。",
  "state.cleanTitle": "工作区干净",
  "state.cleanDescription": "没有未提交更改，可切换「提交线」查看历史提交。",
  "state.retry": "重试",

  "diff.back": "返回列表",
  "diff.unified": "单栏",
  "diff.split": "双栏",
  "diff.loading": "正在加载差异…",
  "diff.empty": "点击左侧文件查看差异",
  "diff.binaryFile": "二进制文件，无法直接预览文本差异。",
  "diff.tooLargeTitle": "文件差异较大（共 {lines} 行）",
  "diff.tooLargeDescription": "为避免页面卡顿已默认跳过渲染，可手动加载查看。",
  "diff.forceLoad": "仍然加载",
  "diff.expandContext": "展开上下文",
  "diff.addComment": "把意见发回对话",
  "diff.commentPlaceholder": "写下你希望 AI 修改的地方…",
  "diff.sendToChat": "添加到输入框",
  "diff.cancel": "取消",
  "diff.stagedBadge": "已暂存",
  "diff.unstagedBadge": "工作区",
  "diff.commitBadge": "提交",

  "commits.loading": "正在加载提交记录…",
  "commits.empty": "暂无提交记录",
  "commits.loadMore": "加载更多提交",
  "commits.loadingMore": "正在加载更多…",
  "commits.loadingFiles": "正在加载变更文件…",
  "commits.noFiles": "此提交没有文件变更",

  "notice.committed": "已提交 {sha}",
  "notice.committedAndPushed": "已提交 {sha} 并推送",
  "notice.pushed": "推送完成",
  "notice.pulled": "拉取完成",
  "notice.checkedOut": "已切换到分支 {branch}",
  "notice.createdBranch": "已创建并切换到分支 {branch}",
  "notice.discarded": "已丢弃更改",
  "notice.addedToChat": "已添加到当前会话输入框",
  "notice.chatUnavailable": "当前会话输入框暂时不可用，请先切回可编辑状态",
  "notice.dismiss": "关闭提示",

  "status.modified": "已修改",
  "status.added": "新增",
  "status.deleted": "已删除",
  "status.renamed": "重命名",
  "status.copied": "已复制",
  "status.untracked": "未跟踪",
  "status.conflicted": "冲突",
} satisfies Record<string, string>;

export type GitLocaleKey = keyof typeof zh;

export const en = {
  "type.label": "Git",
  "guide.title": "Git changes",
  "guide.description": "Review diffs, stage commits, and inspect history",
  "shortcut.noSession": "Select a session first",

  "tabs.changes": "Changes",
  "tabs.commits": "Commits",

  "branch.detached": "Detached HEAD ({sha})",
  "branch.unknown": "Branch",
  "branch.switchTitle": "Switch or create branch",
  "branch.searchPlaceholder": "Filter branches…",
  "branch.local": "Local branches",
  "branch.remote": "Remote branches",
  "branch.empty": "No matching branches",
  "branch.loading": "Loading branches…",
  "branch.createLabel": "Create branch from current HEAD",
  "branch.createPlaceholder": "New branch name, e.g. feat/fix-login",
  "branch.createAction": "Create",
  "branch.pull": "Pull",
  "branch.push": "Push",
  "branch.refresh": "Refresh",

  "commit.placeholder": "Commit message ({shortcut} to commit)",
  "commit.button": "Commit",
  "commit.more": "More commit actions",
  "commit.commitAndPush": "Commit & Push",
  "commit.amend": "Amend last commit",
  "commit.amendHint": "Fold staged changes into the latest commit",
  "commit.draftWithAi": "Draft with AI",
  "commit.draftPrompt":
    "Please inspect the current git changes in this workspace (preferring staged changes, or unstaged changes if nothing is staged) and draft a concise, clear commit message.",
  "commit.emptyMessage": "Enter a commit message first",
  "commit.nothingStaged": "No staged changes to commit",

  "filter.placeholder": "Filter by file name…",
  "filter.clear": "Clear filter",
  "view.tree": "Switch to tree view",
  "view.flat": "Switch to flat list",

  "group.conflicts": "Merge conflicts",
  "group.conflictsHint":
    "{count} file(s) have conflicts. Resolve them in your editor or terminal first.",
  "group.staged": "Staged Changes",
  "group.changes": "Changes",
  "group.unstageAll": "Unstage all",
  "group.stageAll": "Stage all",
  "group.discardAll": "Discard all",
  "group.discardAllConfirm": "Discard all {count} unstaged change(s)? This cannot be undone.",
  "group.confirm": "Discard",
  "group.cancel": "Cancel",

  "file.stage": "Stage changes",
  "file.unstage": "Unstage changes",
  "file.discard": "Discard changes",
  "file.discardConfirm": 'Discard changes in "{path}"?',
  "file.noMatches": "No matching files",

  "state.loading": "Reading Git status…",
  "state.notRepoTitle": "Not a Git repository",
  "state.notRepoDescription":
    "Initialize a Git repository or open a session in a Git project to view changes here.",
  "state.remoteUnsupportedTitle": "Git workbench is unavailable for this remote session",
  "state.remoteUnsupportedDescription":
    "Git inspection and actions are currently available for local workspaces.",
  "state.readOnlyBanner": "This repository is read-only. You can inspect changes and history.",
  "state.cleanTitle": "Working tree clean",
  "state.cleanDescription": "No uncommitted changes. Open Commits to inspect recent history.",
  "state.retry": "Retry",

  "diff.back": "Back to list",
  "diff.unified": "Unified",
  "diff.split": "Split",
  "diff.loading": "Loading diff…",
  "diff.empty": "Select a file to inspect its diff",
  "diff.binaryFile": "Binary file cannot be previewed as a text diff.",
  "diff.tooLargeTitle": "Large diff ({lines} lines)",
  "diff.tooLargeDescription":
    "Skipped automatically to keep the view responsive. Load it manually if needed.",
  "diff.forceLoad": "Load anyway",
  "diff.expandContext": "Expand context",
  "diff.addComment": "Send feedback to chat",
  "diff.commentPlaceholder": "Describe what the agent should fix…",
  "diff.sendToChat": "Add to chat input",
  "diff.cancel": "Cancel",
  "diff.stagedBadge": "Staged",
  "diff.unstagedBadge": "Working tree",
  "diff.commitBadge": "Commit",

  "commits.loading": "Loading commits…",
  "commits.empty": "No commits yet",
  "commits.loadMore": "Load more commits",
  "commits.loadingMore": "Loading more…",
  "commits.loadingFiles": "Loading changed files…",
  "commits.noFiles": "No changed files in this commit",

  "notice.committed": "Committed {sha}",
  "notice.committedAndPushed": "Committed {sha} and pushed",
  "notice.pushed": "Push completed",
  "notice.pulled": "Pull completed",
  "notice.checkedOut": "Switched to branch {branch}",
  "notice.createdBranch": "Created and switched to {branch}",
  "notice.discarded": "Discarded changes",
  "notice.addedToChat": "Added to chat input",
  "notice.chatUnavailable": "Chat input is currently unavailable",
  "notice.dismiss": "Dismiss",

  "status.modified": "Modified",
  "status.added": "Added",
  "status.deleted": "Deleted",
  "status.renamed": "Renamed",
  "status.copied": "Copied",
  "status.untracked": "Untracked",
  "status.conflicted": "Conflicted",
} satisfies Record<GitLocaleKey, string>;

export function buildGitDiffViewLabels(t: TranslateNS<"codexhostGit">): GitDiffViewLabels {
  return {
    back: t("diff.back"),
    unified: t("diff.unified"),
    split: t("diff.split"),
    loading: t("diff.loading"),
    empty: t("diff.empty"),
    binaryFile: t("diff.binaryFile"),
    tooLargeTitle: t("diff.tooLargeTitle", { lines: "{lines}" }),
    tooLargeDescription: t("diff.tooLargeDescription"),
    forceLoad: t("diff.forceLoad"),
    expandContext: t("diff.expandContext"),
    addComment: t("diff.addComment"),
    commentPlaceholder: t("diff.commentPlaceholder"),
    sendToChat: t("diff.sendToChat"),
    cancel: t("diff.cancel"),
    stagedBadge: t("diff.stagedBadge"),
    unstagedBadge: t("diff.unstagedBadge"),
    commitBadge: t("diff.commitBadge"),
  };
}

export function buildGitCommitGraphLabels(t: TranslateNS<"codexhostGit">): GitCommitGraphLabels {
  return {
    loading: t("commits.loading"),
    empty: t("commits.empty"),
    loadMore: t("commits.loadMore"),
    loadingMore: t("commits.loadingMore"),
    loadingFiles: t("commits.loadingFiles"),
    noFiles: t("commits.noFiles"),
  };
}

export interface CodexIsolationMessages {
  readonly sectionTitle: string;
  readonly toggleTitle: string;
  readonly toggleDescription: string;
  readonly helpLabel: string;
  readonly helpLines: readonly string[];
  readonly statusLoading: string;
  readonly statusSaving: string;
  readonly statusShared: string;
  readonly statusIsolated: string;
  readonly statusPendingRestart: string;
  readonly statusOverriddenEnv: string;
  readonly statusOverriddenCli: string;
  readonly statusUnavailable: string;
  readonly statusError: string;
  readonly activeDirectoryLabel: string;
  readonly targetDirectoryLabel: string;
  readonly copyPath: string;
  readonly copiedPath: string;
  readonly copyFailed: string;
  readonly openFolder: string;
  readonly openFolderMissing: string;
  readonly openFolderFailed: string;
  readonly pendingRestartTitle: string;
  readonly pendingRestartEnableDescription: string;
  readonly pendingRestartDisableDescription: string;
  readonly overriddenEnvTitle: string;
  readonly overriddenEnvDescription: string;
  readonly overriddenCliTitle: string;
  readonly overriddenCliDescription: string;
  readonly boundaryNote: string;
  readonly unavailableNote: string;
  readonly loadErrorFallback: string;
  readonly saveErrorFallback: string;
  readonly invalidConfig: string;
  readonly invalidDirectory: string;
  readonly retry: string;
}

export const codexIsolationEnglish: CodexIsolationMessages = Object.freeze({
  sectionTitle: "Codex Data Isolation",
  toggleTitle: "Isolate data from official Codex App",
  toggleDescription:
    "Store CodexHost conversations, workspaces, sign-in state, and config in a dedicated directory instead of ~/.codex. Switching never deletes existing data.",
  helpLabel: "About Codex data isolation",
  helpLines: Object.freeze([
    "Off by default: CodexHost shares ~/.codex with the official Codex App.",
    "When enabled, CodexHost uses an isolated directory for official Codex conversations and workspaces without reading ~/.codex/.codex-global-state.sqlite.",
    "Official Codex sign-in state, account slots, user config.toml, MCP, Skills, and usage statistics follow the active directory. You may need to sign in again and reconfigure official Codex Desktop UI preferences on first use.",
    "Project-level config, cross-tool shared Skills, and other Harnesses' conversations and accounts remain shared. Switching never deletes data on either side and restores losslessly after restarting local Host and CodexHost services.",
  ]),
  statusLoading: "Loading…",
  statusSaving: "Saving…",
  statusShared: "Shared (~/.codex)",
  statusIsolated: "Isolated",
  statusPendingRestart: "Restart required",
  statusOverriddenEnv: "Overridden by CODEX_HOME",
  statusOverriddenCli: "Overridden by --codex-home",
  statusUnavailable: "Local Host only",
  statusError: "Settings error",
  activeDirectoryLabel: "Active Codex directory",
  targetDirectoryLabel: "Next directory after restart",
  copyPath: "Copy path",
  copiedPath: "Copied",
  copyFailed: "Could not copy path.",
  openFolder: "Open folder",
  openFolderMissing: "This directory does not exist yet and will be created on first launch.",
  openFolderFailed: "Could not open folder.",
  pendingRestartTitle: "Restart local Host & CodexHost services to apply",
  pendingRestartEnableDescription:
    "Your preference is saved. After restarting, CodexHost will switch to the isolated directory below without deleting or modifying ~/.codex.",
  pendingRestartDisableDescription:
    "Your preference is saved. After restarting, CodexHost will restore ~/.codex without deleting or modifying the isolated directory.",
  overriddenEnvTitle: "Controlled by CODEX_HOME environment variable",
  overriddenEnvDescription:
    "CODEX_HOME has higher precedence than this switch. Remove CODEX_HOME and restart CodexHost services to manage isolation here.",
  overriddenCliTitle: "Controlled by --codex-home startup argument",
  overriddenCliDescription:
    "The --codex-home launch argument has higher precedence than this switch. Remove it and restart CodexHost services to manage isolation here.",
  boundaryNote:
    "Isolated mode uses separate official Codex conversations, workspaces, account slots, user config, and usage statistics (counted only for the active directory). You may need to sign in again on first use; project-level config, cross-tool shared Skills, and other Harnesses' conversations and accounts remain shared.",
  unavailableNote:
    "Codex data isolation settings are only available when connected to an updated local Host.",
  loadErrorFallback: "Could not load Codex data isolation settings.",
  saveErrorFallback: "Could not save Codex data isolation settings.",
  invalidConfig: "The isolation settings file is invalid. Check the file before retrying.",
  invalidDirectory: "The isolated directory must be separate from the shared Codex directory.",
  retry: "Retry",
});

export const codexIsolationChinese: CodexIsolationMessages = Object.freeze({
  sectionTitle: "Codex 数据隔离",
  toggleTitle: "与官方 Codex App 隔离数据",
  toggleDescription:
    "开启后使用 CodexHost 独立目录保存对话记录、工作区、登录态与配置，不读写 ~/.codex。切换不会删除现有数据。",
  helpLabel: "关于 Codex 数据隔离",
  helpLines: Object.freeze([
    "默认关闭：保持与官方 Codex App 共享 ~/.codex 目录。",
    "开启后，CodexHost 使用独立数据目录管理官方 Codex 会话与工作区，不从 ~/.codex/.codex-global-state.sqlite 同步官方项目。",
    "官方 Codex 登录态、账号槽位、用户级 config.toml、MCP、Skills 与用量统计均按当前生效目录独立隔离；首次使用可能需要重新登录，并重新调整官方 Codex Desktop 的 Electron 界面偏好。",
    "项目级配置和跨工具共享的 Skills 仍可使用，其他 Harness 的会话和账号继续共享。切换仅改变重启本地 Host 及 CodexHost 服务后生效的目录，不删除或覆盖两侧数据，关闭后可无损恢复。",
  ]),
  statusLoading: "读取中…",
  statusSaving: "保存中…",
  statusShared: "共享默认目录",
  statusIsolated: "已隔离",
  statusPendingRestart: "重启后生效",
  statusOverriddenEnv: "环境变量覆盖",
  statusOverriddenCli: "启动参数覆盖",
  statusUnavailable: "仅支持本地 Host",
  statusError: "配置异常",
  activeDirectoryLabel: "当前生效目录",
  targetDirectoryLabel: "重启后将切换至",
  copyPath: "复制路径",
  copiedPath: "已复制",
  copyFailed: "无法复制路径。",
  openFolder: "打开目录",
  openFolderMissing: "该目录尚未创建，首次进入对应模式时会自动生成。",
  openFolderFailed: "无法打开目录。",
  pendingRestartTitle: "请重启本地 Host 及 CodexHost 服务以生效",
  pendingRestartEnableDescription:
    "更改已保存。重启后将切换至下方独立目录，不会删除或修改原有 ~/.codex 中的任何数据。",
  pendingRestartDisableDescription:
    "更改已保存。重启后将恢复使用 ~/.codex，不会删除或修改独立隔离目录中的任何数据。",
  overriddenEnvTitle: "当前由 CODEX_HOME 环境变量接管",
  overriddenEnvDescription:
    "CODEX_HOME 环境变量优先级高于此开关。如需通过此处切换隔离模式，请先移除 CODEX_HOME 并重启 CodexHost 服务。",
  overriddenCliTitle: "当前由 --codex-home 启动参数接管",
  overriddenCliDescription:
    "--codex-home 启动参数优先级高于此开关。如需通过此处切换隔离模式，请先移除该参数并重启 CodexHost 服务。",
  boundaryNote:
    "隔离模式使用独立的 Codex 会话、工作区、账号槽位、用户配置和用量记录（仅统计当前生效目录，不跨目录混算）。首次使用可能需要重新登录；项目级配置和跨工具共享的 Skills 仍可使用，其他 Harness 的会话和账号继续共享。",
  unavailableNote: "此设置仅在连接至最新版本的本地 Host 时可用。",
  loadErrorFallback: "无法读取 Codex 数据隔离配置。",
  saveErrorFallback: "无法保存 Codex 数据隔离配置。",
  invalidConfig: "隔离配置文件格式有误，请检查文件后重试。",
  invalidDirectory: "隔离目录不能与共享的 Codex 目录相同。",
  retry: "重试",
});

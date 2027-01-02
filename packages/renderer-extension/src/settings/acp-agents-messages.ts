import type { AcpRegistryBlockedReasonCode } from "@codexhost/shared-contracts";
import type { RendererSettingsLocale } from "./localization.js";

export interface AcpAgentsMessages {
  readonly addAcpButton: string;
  readonly summaryTitle: string;
  readonly summaryDescription: string;
  readonly summaryLoading: string;
  readonly summaryCounts: string;
  readonly summaryEmpty: string;
  readonly summaryLoadError: string;
  readonly manageAcpButton: string;
  readonly customAcpButton: string;
  readonly featuredTitle: string;
  readonly featuredCount: string;
  readonly featuredBadge: string;
  readonly featuredInstallAria: string;
  readonly browseRegistryButton: string;
  readonly browseRegistryCountButton: string;
  readonly builtInAvailableBadge: string;
  readonly preparingInstall: string;
  readonly targetAgentNotFound: string;
  readonly targetAgentAlreadyInstalled: string;
  readonly dialogTitle: string;
  readonly closeDialog: string;
  readonly tabRegistry: string;
  readonly tabCustom: string;
  readonly refresh: string;
  readonly refreshing: string;
  readonly searchPlaceholder: string;
  readonly searchLabel: string;
  readonly clearSearch: string;
  readonly filterAll: string;
  readonly filterInstalled: string;
  readonly filterAutoInstall: string;
  readonly readOnlyNotice: string;
  readonly loadingRegistry: string;
  readonly loadRegistryFailed: string;
  readonly retry: string;
  readonly emptyRegistry: string;
  readonly emptySearch: string;
  readonly installedBadge: string;
  readonly versionLabel: string;
  readonly distBinary: string;
  readonly distNpx: string;
  readonly distUvx: string;
  readonly websiteLink: string;
  readonly repositoryLink: string;
  readonly installButton: string;
  readonly updateButton: string;
  readonly uninstallButton: string;
  readonly confirmUninstallButton: string;
  readonly uninstallingButton: string;
  readonly cancel: string;
  readonly backToList: string;
  readonly switchToCustomButton: string;
  readonly blockedReasons: Readonly<Record<AcpRegistryBlockedReasonCode, string>>;
  readonly blockedFallback: string;
  readonly blockedGuideHint: string;
  readonly confirmInstallTitle: string;
  readonly confirmUpdateTitle: string;
  readonly confirmSubtitle: string;
  readonly fieldAgentId: string;
  readonly fieldVersion: string;
  readonly fieldPlatform: string;
  readonly fieldDistribution: string;
  readonly fieldTargetSpec: string;
  readonly fieldCommand: string;
  readonly fieldArgs: string;
  readonly fieldEnv: string;
  readonly fieldSha256: string;
  readonly fieldSourceUrl: string;
  readonly sha256NotApplicable: string;
  readonly confirmInstallAction: string;
  readonly confirmUpdateAction: string;
  readonly installingStatus: string;
  readonly installSucceeded: string;
  readonly installSucceededRestart: string;
  readonly installFailedFallback: string;
  readonly uninstallSucceeded: string;
  readonly uninstallSucceededRestart: string;
  readonly uninstallFailedFallback: string;
  readonly customHeaderDescription: string;
  readonly customCountBadge: string;
  readonly addCustomButton: string;
  readonly loadingCustom: string;
  readonly loadCustomFailed: string;
  readonly emptyCustomTitle: string;
  readonly emptyCustomDescription: string;
  readonly editButton: string;
  readonly deleteButton: string;
  readonly confirmDeleteButton: string;
  readonly deletingButton: string;
  readonly toggleAgentLabel: string;
  readonly enabledBadge: string;
  readonly disabledBadge: string;
  readonly formAddTitle: string;
  readonly formEditTitle: string;
  readonly formNameLabel: string;
  readonly formNamePlaceholder: string;
  readonly formIdLabel: string;
  readonly formIdPlaceholder: string;
  readonly formIdHint: string;
  readonly formIdReadOnlyHint: string;
  readonly formCommandLabel: string;
  readonly formCommandPlaceholder: string;
  readonly formArgsLabel: string;
  readonly formArgsPlaceholder: string;
  readonly formArgsHint: string;
  readonly formEnvLabel: string;
  readonly formEnvPlaceholder: string;
  readonly formEnvHint: string;
  readonly formEnabledLabel: string;
  readonly formEnabledDescription: string;
  readonly saveButton: string;
  readonly savingButton: string;
  readonly saveSucceeded: string;
  readonly saveSucceededRestart: string;
  readonly saveFailedFallback: string;
  readonly deleteSucceeded: string;
  readonly deleteSucceededRestart: string;
  readonly deleteFailedFallback: string;
  readonly toggleFailedFallback: string;
  readonly validationFixErrors: string;
  readonly validationNameRequired: string;
  readonly validationIdPrefix: string;
  readonly validationIdFormat: string;
  readonly validationIdDuplicate: string;
  readonly validationCommandRequired: string;
  readonly validationArgsJsonInvalid: string;
  readonly validationEnvJsonInvalid: string;
  readonly validationEnvLineFormat: string;
  readonly validationEnvKeyFormat: string;
  readonly validationEnvKeyForbidden: string;
  readonly validationEnvDuplicateKey: string;
  readonly validationGenericInvalid: string;
  readonly restartRequiredNotice: string;
}

export const acpAgentsEnglish: AcpAgentsMessages = Object.freeze({
  addAcpButton: "Add ACP",
  summaryTitle: "ACP Agents",
  summaryDescription: "Install agents from the official ACP Registry or register local ACP CLIs.",
  summaryLoading: "Checking ACP agents…",
  summaryCounts: "{configured} configured · {installed} installed from registry",
  summaryEmpty: "No ACP agents configured yet",
  summaryLoadError: "Could not read ACP agent summary",
  manageAcpButton: "ACP Registry",
  customAcpButton: "Custom ACP",
  featuredTitle: "Featured ACP Agents",
  featuredCount: "{count} available",
  featuredBadge: "ACP",
  featuredInstallAria: "Install {name}",
  browseRegistryButton: "Browse official ACP Registry",
  browseRegistryCountButton: "Browse official ACP Registry ({count})",
  builtInAvailableBadge: "Built-in available",
  preparingInstall: "Preparing installation for {name}…",
  targetAgentNotFound: 'Agent "{id}" was not found in the official ACP Registry.',
  targetAgentAlreadyInstalled: "{name} (v{version}) is already installed.",
  dialogTitle: "ACP Agents",
  closeDialog: "Close dialog",
  tabRegistry: "ACP Registry",
  tabCustom: "Custom ACP",
  refresh: "Refresh",
  refreshing: "Refreshing…",
  searchPlaceholder: "Search agents by name, ID, or description…",
  searchLabel: "Search ACP Registry",
  clearSearch: "Clear search",
  filterAll: "All",
  filterInstalled: "Installed",
  filterAutoInstall: "One-click install",
  readOnlyNotice:
    "This Host is read-only. Installing, updating, or editing ACP agents is disabled.",
  loadingRegistry: "Loading official ACP Registry…",
  loadRegistryFailed: "Could not load the ACP Registry.",
  retry: "Retry",
  emptyRegistry: "No agents available in the registry.",
  emptySearch: "No matching agents found.",
  installedBadge: "Installed v{version}",
  versionLabel: "v{version}",
  distBinary: "binary",
  distNpx: "npx",
  distUvx: "uvx",
  websiteLink: "Website",
  repositoryLink: "Repository",
  installButton: "Install",
  updateButton: "Update",
  uninstallButton: "Uninstall",
  confirmUninstallButton: "Confirm uninstall",
  uninstallingButton: "Uninstalling…",
  cancel: "Cancel",
  backToList: "Back to list",
  switchToCustomButton: "Add as Custom ACP",
  blockedReasons: Object.freeze({
    missingSha256: "Missing SHA-256 digest; one-click install blocked",
    unsupportedPlatform: "Not supported on this platform",
    unsupportedArchive: "Archive format is not supported for automatic installation",
    forbiddenEnv: "Blocked by environment variable policy",
  }),
  blockedFallback: "Automatic install unavailable",
  blockedGuideHint: "Install manually from the official site or configure under Custom ACP.",
  confirmInstallTitle: "Install {name}",
  confirmUpdateTitle: "Update {name}",
  confirmSubtitle: "Verify the package and command details provided by the Host before continuing.",
  fieldAgentId: "Agent ID",
  fieldVersion: "Version",
  fieldPlatform: "Platform",
  fieldDistribution: "Distribution",
  fieldTargetSpec: "Target package / archive",
  fieldCommand: "Command",
  fieldArgs: "Arguments",
  fieldEnv: "Environment",
  fieldSha256: "SHA-256",
  fieldSourceUrl: "Registry source",
  sha256NotApplicable: "Not applicable (package runner)",
  confirmInstallAction: "Confirm install",
  confirmUpdateAction: "Confirm update",
  installingStatus: "Installing {name}…",
  installSucceeded: "Installed {name}.",
  installSucceededRestart: "Installed {name}. Restart the Host to load the updated agent.",
  installFailedFallback: "Installation failed.",
  uninstallSucceeded: "Uninstalled {name}.",
  uninstallSucceededRestart: "Uninstalled {name}. Restart the Host to release the agent.",
  uninstallFailedFallback: "Uninstall failed.",
  customHeaderDescription: "Register local ACP-compatible executables using acp.<id> identifiers.",
  customCountBadge: "{count} configured",
  addCustomButton: "Add custom ACP",
  loadingCustom: "Loading custom ACP agents…",
  loadCustomFailed: "Could not load custom ACP agents.",
  emptyCustomTitle: "No custom ACP agents",
  emptyCustomDescription: "Add a local ACP binary or wrapper script to use it as a Thread.",
  editButton: "Edit",
  deleteButton: "Delete",
  confirmDeleteButton: "Confirm delete",
  deletingButton: "Deleting…",
  toggleAgentLabel: "Enable {name}",
  enabledBadge: "Enabled",
  disabledBadge: "Disabled",
  formAddTitle: "Add custom ACP agent",
  formEditTitle: "Edit {name}",
  formNameLabel: "Display name",
  formNamePlaceholder: "My ACP Agent",
  formIdLabel: "Agent ID",
  formIdPlaceholder: "acp.my-agent",
  formIdHint: "Must start with acp. and use lowercase letters, digits, dots, or hyphens.",
  formIdReadOnlyHint: "ID cannot be changed after creation.",
  formCommandLabel: "Executable command",
  formCommandPlaceholder: "/usr/local/bin/my-acp-agent",
  formArgsLabel: "Arguments (optional)",
  formArgsPlaceholder: "--stdio\n--model=default",
  formArgsHint: "One argument per line.",
  formEnvLabel: "Environment variables (optional)",
  formEnvPlaceholder: "API_BASE_URL=https://example.com",
  formEnvHint: "One KEY=VALUE entry per line.",
  formEnabledLabel: "Enable agent",
  formEnabledDescription: "Expose this agent in the Thread picker.",
  saveButton: "Save changes",
  savingButton: "Saving…",
  saveSucceeded: "Saved {name}.",
  saveSucceededRestart: "Saved {name}. Restart the Host to apply changes.",
  saveFailedFallback: "Could not save custom ACP agent.",
  deleteSucceeded: "Removed {name}.",
  deleteSucceededRestart: "Removed {name}. Restart the Host to apply changes.",
  deleteFailedFallback: "Could not remove custom ACP agent.",
  toggleFailedFallback: "Could not update agent state.",
  validationFixErrors: "Fix the highlighted fields before saving.",
  validationNameRequired: "Enter a display name.",
  validationIdPrefix: 'ID must start with "acp.".',
  validationIdFormat:
    "ID must match acp.<slug> using letters, digits, dots, underscores, or hyphens.",
  validationIdDuplicate: "An ACP agent with this ID already exists. Choose a different ID.",
  validationCommandRequired: "Enter an executable command.",
  validationArgsJsonInvalid: "Arguments JSON must be an array of strings.",
  validationEnvJsonInvalid: "Environment JSON must be an object mapping variable names to strings.",
  validationEnvLineFormat: "Line {line}: expected KEY=VALUE.",
  validationEnvKeyFormat: 'Line {line}: "{key}" is not a valid environment variable name.',
  validationEnvKeyForbidden: 'Line {line}: "{key}" is restricted for security reasons.',
  validationEnvDuplicateKey: 'Line {line}: duplicate environment variable "{key}".',
  validationGenericInvalid: "Invalid configuration.",
  restartRequiredNotice: "Host restart required for changes to take effect.",
});

export const acpAgentsChinese: AcpAgentsMessages = Object.freeze({
  addAcpButton: "添加 ACP",
  summaryTitle: "ACP 扩展代理",
  summaryDescription: "从官方 ACP 市场一键安装，或接入本地自定义 ACP 命令行工具。",
  summaryLoading: "正在读取 ACP 代理状态…",
  summaryCounts: "已配置 {configured} 个 · 官方市场已安装 {installed} 个",
  summaryEmpty: "暂未配置 ACP 代理",
  summaryLoadError: "无法读取 ACP 代理摘要",
  manageAcpButton: "官方市场",
  customAcpButton: "自定义 ACP",
  featuredTitle: "精选 ACP 代理",
  featuredCount: "{count} 个可一键安装",
  featuredBadge: "ACP",
  featuredInstallAria: "安装 {name}",
  browseRegistryButton: "浏览全部官方 ACP 市场",
  browseRegistryCountButton: "浏览全部官方 ACP 市场 ({count})",
  builtInAvailableBadge: "已有内置版",
  preparingInstall: "正在准备安装 {name}…",
  targetAgentNotFound: "官方 ACP 市场中未找到代理“{id}”。",
  targetAgentAlreadyInstalled: "{name}（v{version}）已安装。",
  dialogTitle: "ACP 代理管理",
  closeDialog: "关闭弹窗",
  tabRegistry: "官方市场",
  tabCustom: "自定义 ACP",
  refresh: "刷新",
  refreshing: "刷新中…",
  searchPlaceholder: "按名称、ID 或简介搜索…",
  searchLabel: "搜索官方 ACP 市场",
  clearSearch: "清空搜索",
  filterAll: "全部",
  filterInstalled: "已安装",
  filterAutoInstall: "可一键安装",
  readOnlyNotice: "当前 Host 为只读模式，暂不支持安装、更新或修改 ACP 代理。",
  loadingRegistry: "正在加载官方 ACP 市场…",
  loadRegistryFailed: "无法加载官方 ACP 市场。",
  retry: "重试",
  emptyRegistry: "市场列表为空。",
  emptySearch: "未找到匹配的代理。",
  installedBadge: "已安装 v{version}",
  versionLabel: "v{version}",
  distBinary: "binary",
  distNpx: "npx",
  distUvx: "uvx",
  websiteLink: "官网",
  repositoryLink: "仓库",
  installButton: "安装",
  updateButton: "更新",
  uninstallButton: "卸载",
  confirmUninstallButton: "确认卸载",
  uninstallingButton: "卸载中…",
  cancel: "取消",
  backToList: "返回列表",
  switchToCustomButton: "转到自定义 ACP",
  blockedReasons: Object.freeze({
    missingSha256: "缺少 SHA-256 摘要，已阻止一键安装",
    unsupportedPlatform: "暂不支持当前平台",
    unsupportedArchive: "当前归档格式暂不支持一键自动解压安装",
    forbiddenEnv: "环境变量策略受限，无法自动安装",
  }),
  blockedFallback: "暂不支持一键安装",
  blockedGuideHint: "可前往官网手动安装，或切至「自定义 ACP」直接配置本地命令。",
  confirmInstallTitle: "确认安装 {name}",
  confirmUpdateTitle: "确认更新 {name}",
  confirmSubtitle: "请核对以下由 Host 下发的安装快照信息，确认无误后再继续。",
  fieldAgentId: "Agent ID",
  fieldVersion: "版本",
  fieldPlatform: "目标平台",
  fieldDistribution: "分发方式",
  fieldTargetSpec: "目标包 / 归档",
  fieldCommand: "启动命令",
  fieldArgs: "启动参数",
  fieldEnv: "环境变量",
  fieldSha256: "SHA-256 摘要",
  fieldSourceUrl: "市场来源",
  sha256NotApplicable: "无（包管理器分发）",
  confirmInstallAction: "确认安装",
  confirmUpdateAction: "确认更新",
  installingStatus: "正在安装 {name}…",
  installSucceeded: "已安装 {name}。",
  installSucceededRestart: "已安装 {name}，请重启 Host 使新代理生效。",
  installFailedFallback: "安装失败，请重试。",
  uninstallSucceeded: "已卸载 {name}。",
  uninstallSucceededRestart: "已卸载 {name}，请重启 Host 以释放旧代理。",
  uninstallFailedFallback: "卸载失败，请重试。",
  customHeaderDescription: "使用 acp.<id> 标识注册本地任意兼容 ACP 协议的可执行命令。",
  customCountBadge: "已配置 {count} 个",
  addCustomButton: "添加自定义 ACP",
  loadingCustom: "正在加载自定义 ACP 列表…",
  loadCustomFailed: "无法加载自定义 ACP 列表。",
  emptyCustomTitle: "暂无自定义 ACP 代理",
  emptyCustomDescription: "添加本地 ACP 可执行程序或封装脚本后，即可在会话中作为独立 Agent 使用。",
  editButton: "编辑",
  deleteButton: "删除",
  confirmDeleteButton: "确认删除",
  deletingButton: "删除中…",
  toggleAgentLabel: "启用 {name}",
  enabledBadge: "已启用",
  disabledBadge: "已停用",
  formAddTitle: "添加自定义 ACP",
  formEditTitle: "编辑 {name}",
  formNameLabel: "显示名称",
  formNamePlaceholder: "我的 ACP 代理",
  formIdLabel: "代理 ID",
  formIdPlaceholder: "acp.my-agent",
  formIdHint: "需以 acp. 开头，仅包含字母、数字、点、下划线或短横线。",
  formIdReadOnlyHint: "创建后不可修改 ID。",
  formCommandLabel: "可执行命令",
  formCommandPlaceholder: "/usr/local/bin/my-acp-agent",
  formArgsLabel: "启动参数（可选）",
  formArgsPlaceholder: "--stdio\n--model=default",
  formArgsHint: "每行填写一个参数。",
  formEnvLabel: "环境变量（可选）",
  formEnvPlaceholder: "API_BASE_URL=https://example.com",
  formEnvHint: "每行填写一条 KEY=VALUE。",
  formEnabledLabel: "启用此代理",
  formEnabledDescription: "启用后将在新建会话的 Agent 列表中显示。",
  saveButton: "保存更改",
  savingButton: "保存中…",
  saveSucceeded: "已保存 {name}。",
  saveSucceededRestart: "已保存 {name}，请重启 Host 使配置生效。",
  saveFailedFallback: "保存自定义 ACP 失败，请重试。",
  deleteSucceeded: "已删除 {name}。",
  deleteSucceededRestart: "已删除 {name}，请重启 Host 使变更生效。",
  deleteFailedFallback: "删除自定义 ACP 失败，请重试。",
  toggleFailedFallback: "切换启用状态失败，请重试。",
  validationFixErrors: "请先修正标红的表单项。",
  validationNameRequired: "请输入显示名称。",
  validationIdPrefix: 'ID 必须以 "acp." 开头。',
  validationIdFormat: "ID 格式应为 acp.<slug>，仅允许字母、数字、点、下划线或短横线。",
  validationIdDuplicate: "该代理 ID 已存在，请更换名称或 ID。",
  validationCommandRequired: "请输入可执行命令。",
  validationArgsJsonInvalid: "启动参数 JSON 必须是字符串数组。",
  validationEnvJsonInvalid: "环境变量 JSON 必须是键值均为字符串的对象。",
  validationEnvLineFormat: "第 {line} 行格式错误：应为 KEY=VALUE。",
  validationEnvKeyFormat: "第 {line} 行：环境变量名“{key}”不合法。",
  validationEnvKeyForbidden: "第 {line} 行：环境变量“{key}”受安全策略限制，禁止设置。",
  validationEnvDuplicateKey: "第 {line} 行：环境变量“{key}”重复定义。",
  validationGenericInvalid: "配置校验未通过，请检查输入。",
  restartRequiredNotice: "部分变更需重启 Host 后生效。",
});

export function acpAgentsMessagesFor(locale: RendererSettingsLocale): AcpAgentsMessages {
  return locale === "zh-CN" ? acpAgentsChinese : acpAgentsEnglish;
}

export function formatAcpMessage(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

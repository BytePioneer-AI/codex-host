import {
  credentialImportEnglish,
  credentialImportChinese,
  type CredentialImportMessages,
} from "./credential-import-messages.js";
import {
  delegationEnglish,
  delegationChinese,
  type DelegationMessages,
} from "./delegation-messages.js";
import type { DefaultRendererSettingsPageId } from "./pages.js";
import {
  harnessVersionEnglish,
  harnessVersionChinese,
  type HarnessVersionMessages,
} from "./harness-version-messages.js";

export interface DesktopExtensionsMessages {
  readonly copyDirectoryPath: string;
  readonly copiedDirectoryPath: string;
  readonly copyPathFailed: string;
  readonly retry: string;
  readonly pageBack: string;
  readonly pageReload: string;
  readonly pageLoading: string;
  readonly pageLoadFailedTitle: string;
  readonly pageLoadFailed: string;
  readonly pageNoBackend: string;
}

const desktopExtensionsEnglish: DesktopExtensionsMessages = Object.freeze({
  copyDirectoryPath: "Copy plugins folder path",
  copiedDirectoryPath: "Copied plugins folder path ($CODEXHOST_DATA_DIR/host-extensions/).",
  copyPathFailed: "Could not copy plugins folder path.",
  retry: "Retry",
  pageBack: "Back to Plugins",
  pageReload: "Reload page",
  pageLoading: "Loading plugin page…",
  pageLoadFailedTitle: "Could not load plugin page",
  pageLoadFailed: "Failed to load plugin page: {message}",
  pageNoBackend: "Plugin “{id}” does not declare a backend.",
});

const desktopExtensionsChinese: DesktopExtensionsMessages = Object.freeze({
  copyDirectoryPath: "复制扩展目录路径",
  copiedDirectoryPath: "已复制扩展目录路径（$CODEXHOST_DATA_DIR/host-extensions/）。",
  copyPathFailed: "无法复制扩展目录路径。",
  retry: "重试",
  pageBack: "返回插件列表",
  pageReload: "重新加载页面",
  pageLoading: "正在加载插件页面…",
  pageLoadFailedTitle: "无法加载插件页面",
  pageLoadFailed: "加载插件页面失败：{message}",
  pageNoBackend: "插件“{id}”未声明 Node.js 后台。",
});

export const RENDERER_SETTINGS_LOCALES = ["en", "zh-CN"] as const;
export type RendererSettingsLocale = (typeof RENDERER_SETTINGS_LOCALES)[number];

export const RENDERER_SETTINGS_LANGUAGE_SELECTIONS = ["automatic", "en", "zh-CN", "other"] as const;
export type RendererSettingsLanguageSelection =
  (typeof RENDERER_SETTINGS_LANGUAGE_SELECTIONS)[number];
export type RendererSettingsWritableLanguageSelection = Exclude<
  RendererSettingsLanguageSelection,
  "other"
>;

export interface RendererSettingsLanguageControl {
  readonly available: boolean;
  readonly selection: RendererSettingsLanguageSelection;
  setSelection(selection: RendererSettingsWritableLanguageSelection): Promise<void>;
}

export interface CodexEngineMessages {
  readonly statusReady: string;
  readonly statusNotInstalled: string;
  readonly statusOutdated: string;
  readonly statusOutdatedShort: string;
  readonly statusAuthRequired: string;
  readonly statusError: string;
  readonly sourceLabel: string;
  readonly executableLabel: string;
  readonly currentVersionLabel: string;
  readonly latestVersionLabel: string;
  readonly minimumVersionLabel: string;
  readonly sourceDesktop: string;
  readonly sourceCliNpm: string;
  readonly sourceCliHomebrew: string;
  readonly sourceCliOther: string;
  readonly sourceNone: string;
  readonly recheck: string;
  readonly rechecking: string;
  readonly installAction: string;
  readonly installing: string;
  readonly updateAction: string;
  readonly updating: string;
  readonly upToDate: string;
  readonly updated: string;
  readonly desktopManagedNote: string;
  readonly homebrewManualNote: string;
  readonly otherManualNote: string;
  readonly outdatedTitle: string;
  readonly outdatedDescription: string;
  readonly authRequiredTitle: string;
  readonly authRequiredDescription: string;
  readonly activeWorkBlocked: string;
  readonly npmUnavailable: string;
  readonly legacyReadOnlyNote: string;
  readonly manualCommandsTitle: string;
  readonly copyCommand: string;
  readonly npmInstallTerminal: string;
  readonly homebrewInstallTerminal: string;
  readonly npmUpdateTerminal: string;
  readonly homebrewUpdateTerminal: string;
  readonly loginTerminal: string;
  readonly versionCardTitle: string;
  readonly desktopVersionCardTitle: string;
  readonly versionNote: string;
  readonly notInstalledDescription: string;
}

const codexEngineEnglish: CodexEngineMessages = Object.freeze({
  statusReady: "Ready",
  statusNotInstalled: "Not installed",
  statusOutdated: "Outdated (< {minimum})",
  statusOutdatedShort: "Outdated",
  statusAuthRequired: "Login required",
  statusError: "Error",
  sourceLabel: "Source",
  executableLabel: "Executable",
  currentVersionLabel: "Current version",
  latestVersionLabel: "Latest version",
  minimumVersionLabel: "Minimum required",
  sourceDesktop: "Codex Desktop bundled",
  sourceCliNpm: "Codex CLI (npm)",
  sourceCliHomebrew: "Codex CLI (Homebrew)",
  sourceCliOther: "Codex CLI",
  sourceNone: "Not detected",
  recheck: "Check again",
  rechecking: "Checking…",
  installAction: "Install via npm",
  installing: "Installing…",
  updateAction: "Update",
  updating: "Updating…",
  upToDate: "Up to date",
  updated: "Codex CLI updated and reloaded.",
  desktopManagedNote: "Updated with Codex Desktop. Automatic npm updates are disabled.",
  homebrewManualNote:
    "Installed via Homebrew. Upgrade manually with Homebrew instead of overwriting with npm.",
  otherManualNote:
    "Automatic npm update is unavailable for this installation. Upgrade manually using its original installer.",
  outdatedTitle: "Codex CLI version is too old",
  outdatedDescription: "Detected {version}, but CodexHost requires Codex CLI {minimum} or newer.",
  authRequiredTitle: "Codex login required",
  authRequiredDescription:
    "Run codex login in a terminal or sign in via Codex Desktop, then click Check again.",
  activeWorkBlocked:
    "An official Codex task is currently running. Wait for it to finish before installing or updating.",
  npmUnavailable:
    "npm was not detected on this Host. Install Node.js/npm first or use a manual command below.",
  legacyReadOnlyNote:
    "This remote Host uses an older protocol version and only supports read-only Codex status inspection.",
  manualCommandsTitle: "Manual commands",
  copyCommand: "Copy command",
  npmInstallTerminal: "npm (recommended)",
  homebrewInstallTerminal: "Homebrew (macOS)",
  npmUpdateTerminal: "npm upgrade",
  homebrewUpdateTerminal: "Homebrew upgrade",
  loginTerminal: "Terminal login",
  versionCardTitle: "Codex CLI version",
  desktopVersionCardTitle: "Codex version",
  versionNote:
    "Checks the latest @openai/codex release on npm. Updates reload an idle official backend without restarting CodexHost.",
  notInstalledDescription:
    "Codex was not detected on this Host. Install @openai/codex CLI to use Codex without Codex Desktop.",
});

const codexEngineChinese: CodexEngineMessages = Object.freeze({
  statusReady: "正常",
  statusNotInstalled: "未安装",
  statusOutdated: "版本过低 (< {minimum})",
  statusOutdatedShort: "版本过低",
  statusAuthRequired: "需要登录",
  statusError: "异常",
  sourceLabel: "来源",
  executableLabel: "可执行文件",
  currentVersionLabel: "当前版本",
  latestVersionLabel: "最新版本",
  minimumVersionLabel: "最低支持版本",
  sourceDesktop: "Codex Desktop 内置",
  sourceCliNpm: "Codex CLI (npm)",
  sourceCliHomebrew: "Codex CLI (Homebrew)",
  sourceCliOther: "Codex CLI",
  sourceNone: "未检测到",
  recheck: "重新检测",
  rechecking: "正在检测…",
  installAction: "一键安装",
  installing: "正在安装…",
  updateAction: "更新",
  updating: "正在更新…",
  upToDate: "已是最新",
  updated: "Codex CLI 已更新并生效。",
  desktopManagedNote: "随 Codex Desktop 更新，已禁用 npm 自动更新。",
  homebrewManualNote: "当前通过 Homebrew 安装，请使用 Homebrew 手动升级，避免被 npm 覆盖。",
  otherManualNote: "当前安装渠道不支持自动 npm 更新，请使用原安装方式手动升级。",
  outdatedTitle: "Codex CLI 版本过低",
  outdatedDescription: "检测到版本 {version}，CodexHost 需要 {minimum} 或更高版本。",
  authRequiredTitle: "需要登录 Codex",
  authRequiredDescription:
    "请在终端运行 codex login 或通过 Codex Desktop 登录，然后点击「重新检测」。",
  activeWorkBlocked:
    "当前有官方 Codex 任务正在运行，为避免中断任务已拒绝更新，请等待任务完成后重试。",
  npmUnavailable: "当前 Host 未检测到 npm，请先安装 Node.js/npm 或使用下方手动命令安装。",
  legacyReadOnlyNote: "当前远程 Host 协议版本较旧，仅支持只读查看 Codex 状态。",
  manualCommandsTitle: "手动命令",
  copyCommand: "复制命令",
  npmInstallTerminal: "npm（推荐）",
  homebrewInstallTerminal: "Homebrew（macOS）",
  npmUpdateTerminal: "npm 升级",
  homebrewUpdateTerminal: "Homebrew 升级",
  loginTerminal: "终端登录",
  versionCardTitle: "Codex CLI 版本",
  desktopVersionCardTitle: "Codex 版本",
  versionNote:
    "检查 npm 上的最新 @openai/codex 版本。更新完成后会在空闲时安全重载官方引擎，无需重启 CodexHost。",
  notInstalledDescription:
    "当前 Host 未检测到 Codex。无需安装 Codex Desktop，通过 npm 安装 @openai/codex CLI 即可使用。",
});

export interface RendererSettingsMessages {
  readonly codexEngine: CodexEngineMessages;
  readonly credentialImports: CredentialImportMessages;
  readonly delegation: DelegationMessages;
  readonly desktopExtensions: DesktopExtensionsMessages;
  readonly locale: RendererSettingsLocale;
  readonly title: string;
  readonly close: string;
  readonly starOnGitHub: string;
  readonly sectionsLabel: string;
  readonly generalSection: string;
  readonly pluginsSection: string;
  readonly otherSection: string;
  readonly appearanceDescription: string;
  readonly appearanceGroup: string;
  readonly desktopShellGroup: string;
  readonly desktopShellTitle: string;
  readonly desktopShellDescription: string;
  readonly desktopShellOpen: string;
  readonly desktopShellOpening: string;
  readonly desktopShellFailed: string;
  readonly loadedSessions: {
    title: string;
    columns: readonly string[];
    empty: string;
    failed: string;
    unavailable: string;
    loading: string;
    minutes: string;
    states: Record<"idle" | "running" | "busy" | "closing" | "failed" | "blocked", string>;
    reasons: Record<
      | "none"
      | "disabled"
      | "timeout"
      | "operation"
      | "background"
      | "identity"
      | "persistence"
      | "closeFailed",
      string
    >;
  };
  readonly idleReleaseSection: string;
  readonly resourcesTitle: string;
  readonly resourcesDescription: string;
  readonly idleReleaseTitle: string;
  readonly idleReleaseDescription: string;
  readonly idleReleaseHelpLabel: string;
  readonly idleReleaseHelp: readonly string[];
  readonly idleReleaseTimeout: string;
  readonly idleReleaseTimeoutDescription: string;
  readonly idleReleaseMinutes: string;
  readonly idleReleaseInvalid: string;
  readonly idleReleasePending: string;
  readonly idleReleaseUnavailable: string;
  readonly idleReleaseFailed: string;
  readonly reasoningSoftWrapTitle: string;
  readonly reasoningSoftWrapDescription: string;
  readonly showGroupChatsInSidebarTitle: string;
  readonly showGroupChatsInSidebarDescription: string;
  readonly pageUnavailable: string;
  readonly inDevelopment: string;
  readonly notAvailable: string;
  readonly runtimeCapabilityNotInstalled: string;
  readonly sessionImportHarness: string;
  readonly sessionImportSelectHost: string;
  readonly sessionImportDescription: string;
  readonly sessionImportAvailabilityNote: string;
  readonly sessionImportRefresh: string;
  readonly sessionImportRefreshing: string;
  readonly sessionImportUnavailable: string;
  readonly sessionImportEmpty: string;
  readonly sessionImportSearch: string;
  readonly sessionImportSearchPlaceholder: string;
  readonly sessionImportNoMatches: string;
  readonly sessionImportPageSize: string;
  readonly sessionImportPrevious: string;
  readonly sessionImportNext: string;
  readonly sessionImportPageSummary: string;
  readonly sessionImportLoadFailed: string;
  readonly sessionImportFailed: string;
  readonly sessionImportUntitled: string;
  readonly sessionImportUpdatedAt: string;
  readonly sessionImportSessionId: string;
  readonly sessionImportRunning: string;
  readonly sessionImportRunningHint: string;
  readonly sessionImportAction: string;
  readonly sessionImportImporting: string;
  readonly sessionImportImported: string;
  readonly sessionImportImportedInCodex: string;
  readonly sessionImportOpenFailed: string;
  readonly sessionImportCopyProjectPath: string;
  readonly sessionImportPathCopied: string;
  readonly sessionImportPathCopyFailed: string;
  readonly sessionImportRetryOpen: string;
  readonly sessionImportRetrying: string;
  readonly connectionsDescription: string;
  readonly accountsDescription: string;
  readonly accountColumnAccount: string;
  readonly accountConnected: string;
  readonly accountDefaultBadge: string;
  readonly accountSearch: string;
  readonly accountEmpty: string;
  readonly accountNoMatches: string;
  readonly accountNativeManagementHint: string;
  readonly accountDefaultHint: string;
  readonly accountCreditsRemaining: string;
  readonly accountCreditsRemainingQuota: string;
  readonly accountCreditsUsedQuota: string;
  readonly accountBalanceRemaining: string;
  readonly accountCreditsLoading: string;
  readonly accountCreditsEmpty: string;
  readonly accountCreditsFailed: string;
  readonly accountCreditsRetry: string;
  readonly accountCreditsRefresh: string;
  readonly accountEmailsHide: string;
  readonly accountEmailsShow: string;
  readonly accountLoadFailed: string;
  readonly accountCreditsUsed: string;
  readonly accountCreditsResetAt: string;
  readonly accountCreditsResetIn: string;
  readonly accountCreditsResetPending: string;
  readonly accountCreditsResetPendingHint: string;
  readonly accountCreditsPeriodWeekly: string;
  readonly accountCreditsPeriodMonthly: string;
  readonly accountCreditsPeriodFiveHour: string;
  readonly accountCreditsPeriodSevenDay: string;
  readonly accountCreditsPeriodUnknown: string;
  readonly accountCreditsBuild: string;
  readonly accountResetCredits: string;
  readonly accountResetCreditsDetails: string;
  readonly accountResetCreditsCardExpiry: string;
  readonly connectionAdapter: string;
  readonly connectionHosts: string;
  readonly connectionLocalHost: string;
  readonly connectionRemoteHost: string;
  readonly connectionActiveHost: string;
  readonly connectionReason: string;
  readonly connectionRefresh: string;
  readonly connectionRefreshing: string;
  readonly connectionViewError: string;
  readonly connectionCopyDetails: string;
  readonly connectionCopied: string;
  readonly connectionCopyFailed: string;
  readonly connectionErrorMessage: string;
  readonly connectionNoRuntime: string;
  readonly connectionStatusReady: string;
  readonly connectionStatusConnected: string;
  readonly connectionLoginRequired: string;
  readonly connectionConfigurationRequired: string;
  readonly connectionConfigurationDescription: string;
  readonly connectionLoginDescription: string;
  readonly connectionStatusChecking: string;
  readonly connectionStatusNotInstalled: string;
  readonly connectionStatusUnavailable: string;
  readonly connectionStatusError: string;
  readonly connectionStatusInstalling: string;
  readonly connectionStatusUpdating: string;
  readonly connectionStatusUnsupported: string;
  readonly connectionComponent: string;
  readonly connectionStatus: string;
  readonly connectionHostsScrollLeft: string;
  readonly connectionHostsScrollRight: string;
  readonly launchPathLabel: string;
  readonly launchPathPlaceholder: string;
  readonly launchPathWorkbuddyHelp: string;
  readonly launchPathZcodePlaceholder: string;
  readonly launchPathZcodeHelp: string;
  readonly launchPathSave: string;
  readonly launchPathReset: string;
  readonly launchPathRestart: string;
  readonly launchPathSaved: string;
  readonly launchPathAutomatic: string;
  readonly launchPathSaving: string;
  readonly launchPathLoading: string;
  readonly launchPathLoadError: string;
  readonly launchPathSaveError: string;
  readonly connectionOfficialWebsite: string;
  readonly connectionOpenHarnessWeb: string;
  readonly connectionDeepSeekTestedVersions: string;
  readonly connectionInstall: string;
  readonly connectionInstallDescription: string;
  readonly connectionInstallRunning: string;
  readonly harnessVersion: HarnessVersionMessages;
  readonly harnessVersionTitle: string;
  readonly harnessVersionApplicationTitle: string;
  readonly harnessVersionCurrent: string;
  readonly harnessVersionLatest: string;
  readonly harnessVersionChecking: string;
  readonly harnessVersionAvailable: string;
  readonly harnessVersionUpdate: string;
  readonly harnessVersionDownloadUpdate: string;
  readonly harnessUpdateAll: string;
  readonly harnessUpdateAllProgress: string;
  readonly harnessUpdateAllDescription: string;
  readonly harnessUpdateAllResult: string;
  readonly harnessUpdateAllSkipped: string;
  readonly harnessUpdateUnverifiedTitle: string;
  readonly harnessUpdateUnverifiedDetail: string;
  readonly harnessUpdateTargetChangedTitle: string;
  readonly harnessUpdateTargetChangedDetail: string;
  readonly harnessUpdateSkip: string;
  readonly harnessUpdateAnyway: string;
  readonly harnessVersionUpdating: string;
  readonly harnessVersionUpToDate: string;
  readonly harnessVersionUpdated: string;
  readonly harnessVersionFailed: string;
  readonly harnessVersionUnsupported: string;
  readonly harnessVersionManual: string;
  readonly harnessVersionNote: string;
  readonly connectionErrorTitle: string;
  readonly connectionErrorLog: string;
  readonly connectionOpenIssue: string;
  readonly connectionIssueDescription: string;
  readonly connectionReadyDescription: string;
  readonly connectionUnavailableDescription: string;
  readonly connectionGroupMoreLabel: string;
  readonly connectionGroupMoreHintTitle: string;
  readonly connectionGroupMoreHintBody: string;
  readonly connectionGroupMoveToMore: string;
  readonly connectionGroupMoveToMain: string;
  readonly connectionGroupDragHandle: string;
  readonly connectionGroupReset: string;
  readonly connectionGroupLoading: string;
  readonly connectionGroupSaving: string;
  readonly connectionGroupSyncFailed: string;
  readonly connectionGroupUnavailable: string;
  readonly connectionLocalHarnessUnsupported: string;
  readonly pickerMoreAgentsLabel: string;
  readonly pickerManageLink: string;
  readonly pickerHideUnusedAgentsCta: string;
  readonly enabled: string;
  readonly disabled: string;
  readonly openSettings: string;
  readonly settingsButtonTitle: string;
  readonly settingsUnavailableTitle: string;
  readonly updateCurrentVersion: string;
  readonly updateInstallation: string;
  readonly updateInstallationNpm: string;
  readonly updateInstallationWindowsInstaller: string;
  readonly updateInstallationMacOsDmg: string;
  readonly updateInstallationLinuxArchive: string;
  readonly updateInstallationUnknown: string;
  readonly updateLatestVersion: string;
  readonly updateUpToDate: string;
  readonly updateAvailable: string;
  readonly updateReadyTooltip: string;
  readonly updateReadyDetail: string;
  readonly updateBackgroundDownloading: string;
  readonly updateBackgroundFailedTitle: string;
  readonly updateBackgroundFailedHint: string;
  readonly updateNpmDownloadProgress: string;
  readonly updateAndRestart: string;
  readonly updateRestartToUpdate: string;
  readonly updateConfirmRunningTitle: string;
  readonly updateConfirmRunningDetail: string;
  readonly updateConfirmCancel: string;
  readonly updateConfirmProceed: string;
  readonly updateChecking: string;
  readonly updatesDescription: string;
  readonly updateCheckAction: string;
  readonly updateLatestBadge: string;
  readonly updateDownloading: string;
  readonly updatePreparing: string;
  readonly updateWaitingForExit: string;
  readonly updateInstalling: string;
  readonly updateInstallingNpm: string;
  readonly updateRequestTimeout: string;
  readonly updateServiceUnavailable: string;
  readonly updateReconnecting: string;
  readonly updateResultUnavailable: string;
  readonly updateRestarting: string;
  readonly updateSucceeded: string;
  readonly updateFailed: string;
  readonly updateRecoverySucceeded: string;
  readonly updateRecoveryFailed: string;
  readonly updateWaitingForRegistry: string;
  readonly updateRetry: string;
  readonly updateManualNpmDescription: string;
  readonly updateWindowsInstallerDescription: string;
  readonly updateManualTitle: string;
  readonly updateManualFallbackDescription: string;
  readonly updateCopyCommand: string;
  readonly updateCommandCopied: string;
  readonly updateCopyFailed: string;
  readonly updateDownloadFromReleases: string;
  readonly updateDownloadWindowsInstaller: string;
  readonly updateViewAnnouncement: string;
  readonly releaseAnnouncement: {
    readonly title: string;
    readonly acknowledge: string;
    readonly fullNotes: string;
  };
  readonly extensionAutoStar: {
    readonly group: string;
    readonly title: string;
    readonly description: string;
    readonly saveFailed: string;
    readonly promptTitle: string;
    readonly promptBody: string;
    readonly promptExisting: (count: number) => string;
    readonly promptHint: string;
    readonly decline: string;
    readonly accept: string;
  };
  readonly updateStarCallout: string;
  readonly githubStar: string;
  readonly githubStarred: string;
  readonly githubStarring: string;
  readonly macosSigningTitle: string;
  readonly macosSigningDescription: string;
  readonly macosSigningStatusEnabled: string;
  readonly macosSigningStatusNeedsResign: string;
  readonly macosSigningEnableButton: string;
  readonly macosSigningResignButton: string;
  readonly macosSigningSettingUp: string;
  readonly macosSigningRemoveButton: string;
  readonly macosSigningRemoving: string;
  readonly aboutDescription: string;
  readonly aboutTagline: string;
  readonly aboutParagraphs: readonly string[];
  readonly aboutOpenSource: string;
  readonly aboutStarCallout: string;
  readonly aboutLinksTitle: string;
  readonly aboutRepository: string;
  readonly aboutRepositoryDescription: string;
  readonly aboutReleases: string;
  readonly aboutReleasesDescription: string;
  readonly aboutIssues: string;
  readonly aboutIssuesDescription: string;
  readonly aboutConsoleTitle: string;
  readonly aboutConsole: string;
  readonly aboutConsoleOpen: string;
  readonly aboutConsoleOpening: string;
  readonly aboutConsoleFailed: string;
  readonly pageLabels: Readonly<Record<DefaultRendererSettingsPageId, string>>;
}

const ENGLISH_MESSAGES: RendererSettingsMessages = Object.freeze({
  codexEngine: codexEngineEnglish,
  credentialImports: credentialImportEnglish,
  delegation: delegationEnglish,
  desktopExtensions: desktopExtensionsEnglish,
  locale: "en",
  title: "Settings",
  close: "Close settings",
  starOnGitHub: "Star to support",
  sectionsLabel: "Settings sections",
  generalSection: "General",
  pluginsSection: "Plugin Pages",
  otherSection: "Other",
  appearanceDescription: "CodexHost window, conversation display, and local resource management.",
  appearanceGroup: "Appearance",
  desktopShellGroup: "CodexHost window",
  desktopShellTitle: "Open the CodexHost window",
  desktopShellDescription:
    "Use CodexHost in its own window with this computer's background services. If it is already open, it comes forward with its page intact.",
  desktopShellOpen: "Open",
  desktopShellOpening: "Opening…",
  desktopShellFailed: "The CodexHost window could not be opened",
  loadedSessions: {
    title: "Loaded sessions",
    columns: ["Session", "Harness", "State", "Since last activity", "Release constraint"],
    empty: "No loaded sessions.",
    failed: "Could not load session status.",
    unavailable: "Local Host does not support session status or is unavailable.",
    loading: "Loading session status…",
    minutes: "{minutes} min",
    states: {
      idle: "Idle",
      running: "Running",
      busy: "Busy",
      closing: "Releasing",
      failed: "Release failed",
      blocked: "Blocked",
    },
    reasons: {
      none: "—",
      disabled: "Automatic release is off",
      timeout: "Timeout not reached",
      operation: "Turn or Host operation in progress",
      background: "Subagent, steering, command or interaction pending",
      identity: "Session identity unavailable or snapshot-only session",
      persistence: "Persistence or output error",
      closeFailed: "Restart Desktop before retrying",
    },
  },
  idleReleaseSection: "Resource management",
  resourcesTitle: "Resources",
  resourcesDescription:
    "Configure automatic release for idle background sessions and inspect currently loaded sessions.",
  idleReleaseTitle: "Release idle sessions",
  idleReleaseDescription:
    "Close background instances after the idle timeout; they resume on next use.",
  idleReleaseHelpLabel: "About releasing idle sessions",
  idleReleaseHelp: Object.freeze([
    "After an Agent finishes replying, its background process may continue running and using memory. Keeping more sessions open may increase resource usage.",
    "When enabled, codexhost periodically checks sessions and closes background instances once the idle timeout is reached and no tasks or interactions are pending, reducing resource usage. Chat history is not deleted. Opening the session again or sending a message restarts the process.",
  ]),
  idleReleaseTimeout: "Idle timeout",
  idleReleaseTimeoutDescription: "5–1440 minutes.",
  idleReleaseMinutes: "min",
  idleReleaseInvalid: "Enter a whole number from 5 to 1440.",
  idleReleasePending: "Syncing…",
  idleReleaseUnavailable: "Not supported by this Host",
  idleReleaseFailed: "Sync failed, try again",
  reasoningSoftWrapTitle: "Wrap thinking text",
  reasoningSoftWrapDescription: "Wrap long lines in thinking blocks. Shell output is unaffected.",
  showGroupChatsInSidebarTitle: "Show Group Chats in sidebar",
  showGroupChatsInSidebarDescription:
    "Display the Group Chats section in the left sidebar (synced with Web).",
  pageUnavailable: "Page unavailable",
  inDevelopment: "In development",
  notAvailable: "Not available",
  runtimeCapabilityNotInstalled: "This runtime capability is not installed yet.",
  sessionImportHarness: "Harness",
  sessionImportSelectHost: "Select the Host to import sessions from",
  sessionImportDescription:
    "Sessions keep their original project path. If a folder is not in the Codex sidebar, add it as a project first. Original history remains managed by the Harness.",
  sessionImportAvailabilityNote:
    "Available Harnesses come from the selected Host. If activity is unknown, close the session in its native client before importing to avoid concurrent writes.",
  sessionImportRefresh: "Refresh",
  sessionImportRefreshing: "Loading sessions from the selected Host...",
  sessionImportUnavailable:
    "Session import is unavailable for this Harness or the selected Host protocol. Update the Host/plugin or choose another Harness.",
  sessionImportEmpty: "No sessions are available to import on the selected Host.",
  sessionImportSearch: "Search",
  sessionImportSearchPlaceholder: "Search titles, session IDs or project paths",
  sessionImportNoMatches: "No sessions match your search.",
  sessionImportPageSize: "Per page",
  sessionImportPrevious: "Previous",
  sessionImportNext: "Next",
  sessionImportPageSummary: "Page {page} of {pages} · {total} sessions",
  sessionImportLoadFailed:
    "Sessions could not be loaded from the selected Host. Check directory access or duplicate session IDs, then retry.",
  sessionImportFailed: "The session could not be imported.",
  sessionImportUntitled: "Untitled session",
  sessionImportUpdatedAt: "Updated",
  sessionImportSessionId: "Session ID",
  sessionImportRunning: "Running",
  sessionImportRunningHint:
    "Close this session in its native client before importing, then refresh.",
  sessionImportAction: "Import and open",
  sessionImportImporting: "Importing...",
  sessionImportImported: "Session imported",
  sessionImportImportedInCodex: "Session imported. View it in Codex.",
  sessionImportOpenFailed:
    "The Codex sidebar has not shown it yet. Make sure the folder below is added as a project, then try opening it again.",
  sessionImportCopyProjectPath: "Copy project path",
  sessionImportPathCopied: "Copied",
  sessionImportPathCopyFailed: "Copy failed",
  sessionImportRetryOpen: "Try opening again",
  sessionImportRetrying: "Opening...",
  connectionsDescription:
    "View runtime status by Host. Select an item to inspect details or complete its setup.",
  accountsDescription:
    "Inspect signed-in Agent accounts, real-time quotas, and imported credentials.",
  accountConnected: "Accounts",
  accountDefaultBadge: "Current",
  accountColumnAccount: "Account",
  accountSearch: "Search accounts or Agents…",
  accountEmpty:
    "No current identities found. Sign in through Codex Desktop or your Harness's native client.",
  accountNoMatches: "No matching accounts.",
  accountNativeManagementHint:
    "This account comes from {harness}'s native authentication. This page only displays identity and limits; manage sign-in, sign-out and switching in the native client.",
  accountDefaultHint: "This is the current identity for all Codex Threads.",
  accountCreditsRemaining: "Remaining",
  accountCreditsRemainingQuota: "Remaining quota",
  accountCreditsUsedQuota: "Used quota",
  accountBalanceRemaining: "remaining balance",
  accountCreditsLoading: "Loading limits…",
  accountCreditsEmpty: "No limit data available",
  accountCreditsFailed: "Could not load limits",
  accountCreditsRetry: "Retry",
  accountCreditsRefresh: "Refresh limits",
  accountEmailsHide: "Hide emails",
  accountEmailsShow: "Show emails",
  accountLoadFailed: "Could not load Codex Accounts.",
  accountCreditsUsed: "Used",
  accountCreditsResetAt: "Quota resets: {time}",
  accountCreditsResetIn: "Quota resets in {time}",
  accountCreditsResetPending: "Awaiting refresh",
  accountCreditsResetPendingHint: "The reset time has passed; refresh to check the actual quota.",
  accountCreditsPeriodWeekly: "Weekly limit",
  accountCreditsPeriodMonthly: "Monthly limit",
  accountCreditsPeriodFiveHour: "5-hour",
  accountCreditsPeriodSevenDay: "7-day",
  accountCreditsPeriodUnknown: "Limit",
  accountCreditsBuild: "Build",
  accountResetCredits: "Reset cards",
  accountResetCreditsDetails: "Reset card details",
  accountResetCreditsCardExpiry: "Card {index} · expires {time}",
  connectionAdapter: "Renderer adapter",
  connectionHosts: "Hosts",
  connectionLocalHost: "Local",
  connectionRemoteHost: "Remote Host",
  connectionActiveHost: "Current",
  connectionReason: "Reason",
  connectionRefresh: "Run connection diagnostics",
  connectionRefreshing: "Running diagnostics...",
  connectionViewError: "View error",
  connectionCopyDetails: "Copy diagnostics",
  connectionCopied: "Copied",
  connectionCopyFailed: "Copy failed",
  connectionErrorMessage: "Error message",
  connectionNoRuntime: "The renderer request bridge is not available yet.",
  connectionStatusReady: "Ready",
  connectionStatusConnected: "Connected",
  connectionLoginRequired: "Login required",
  connectionConfigurationRequired: "Setup required",
  connectionConfigurationDescription:
    "Configure a Provider and its required credentials in this Harness on the selected Host, then check the connection again.",
  connectionLoginDescription:
    "Complete login or authentication setup in this Harness on the selected Host, then check the connection again.",
  connectionStatusChecking: "Checking",
  connectionStatusNotInstalled: "Not installed",
  connectionStatusUnavailable: "Unavailable",
  connectionStatusError: "Error",
  connectionStatusInstalling: "Installing",
  connectionStatusUpdating: "Updating",
  connectionStatusUnsupported: "Unsupported",
  connectionComponent: "Component",
  connectionStatus: "Status",
  connectionHostsScrollLeft: "Show previous Hosts",
  connectionHostsScrollRight: "Show more Hosts",
  launchPathLabel: "Installed application path",
  launchPathPlaceholder: "Installation folder, e.g. D:\\program\\WorkBuddy",
  launchPathWorkbuddyHelp:
    "This integration requires the WorkBuddy app. If it is not detected automatically, enter its installation folder. codexhost locates the required files inside it. Restart codexhost after saving to apply.",
  launchPathZcodePlaceholder:
    "Application path, e.g. /Applications/ZCode.app or D:\\program\\ZCode",
  launchPathZcodeHelp:
    "This integration requires the ZCode Desktop app. If it is not detected automatically, enter its application path (the .app bundle on macOS, the installation folder on Windows and Linux). codexhost locates the required files inside it. Restart codexhost after saving to apply.",
  launchPathSave: "Save path",
  launchPathReset: "Clear override",
  launchPathRestart: "Saved. Restart codexhost to apply; running sessions are unchanged.",
  launchPathSaved: "This Host is using the saved override. Availability is checked separately.",
  launchPathAutomatic:
    "No saved override. Uses environment configuration, then automatic discovery.",
  launchPathSaving: "Saving…",
  launchPathLoading: "Loading launch settings…",
  launchPathLoadError:
    "Could not load launch settings. Save an installation directory or reset to automatic discovery to replace them.",
  launchPathSaveError:
    "Could not save. Enter an existing absolute installation folder on this Host and check configuration permissions.",
  connectionOfficialWebsite: "Visit official website",
  connectionOpenHarnessWeb: "Open DeepSeek Harness Web",
  connectionDeepSeekTestedVersions:
    "Supported DSH versions: 0.1.7-rc.1, 0.1.7-rc.2, 0.2.0-rc.1, 0.2.0-rc.2, 0.2.1-rc.1, 0.2.1-rc.2, 0.2.1-rc.3, 0.2.1-rc.4, 0.2.1-rc.5, 0.2.2-rc.1 and 0.2.2-rc.2. Versions newer than 0.2.2-rc.2 can be tried, but compatibility may be limited; versions older than 0.1.7-rc.1 must be upgraded first.",
  connectionInstall: "Install",
  connectionInstallDescription: "This Harness was not detected.",
  connectionInstallRunning:
    "Installing on the selected Host. You can leave this page; login or setup may still be required afterward.",
  harnessVersion: harnessVersionEnglish,
  harnessVersionTitle: "Harness CLI version",
  harnessVersionApplicationTitle: "Application version",
  harnessVersionCurrent: "Current version",
  harnessVersionLatest: "Latest version",
  harnessVersionChecking: "Checking versions…",
  harnessVersionAvailable: "Update available",
  harnessVersionUpdate: "Update",
  harnessVersionDownloadUpdate: "Download update",
  harnessUpdateAll: "Update all",
  harnessUpdateAllProgress: "Updating",
  harnessUpdateAllDescription: "Update all eligible Harnesses on the selected Host.",
  harnessUpdateAllResult: "Updated {succeeded}; failed {failed}.",
  harnessUpdateAllSkipped: "Skipped {skipped}.",
  harnessUpdateUnverifiedTitle: "Update to an unverified version?",
  harnessUpdateUnverifiedDetail:
    "{name} {target} has not been verified with this adapter. The latest verified version is {verified}.",
  harnessUpdateTargetChangedTitle: "Confirm the new update target",
  harnessUpdateTargetChangedDetail: "The update target changed to {name} {target}.",
  harnessUpdateSkip: "Skip this update",
  harnessUpdateAnyway: "Update anyway",
  harnessVersionUpdating: "Updating…",
  harnessVersionUpToDate: "Up to date",
  harnessVersionUpdated:
    "Update verified. New sessions that reuse a running Harness process may still use the old version until that process restarts.",
  harnessVersionFailed:
    "Could not complete the operation. Check the network connection or native installation.",
  harnessVersionUnsupported: "This Host or plugin does not support CLI version management.",
  harnessVersionManual: "Use the original installer to update this installation.",
  harnessVersionNote:
    "Updates the Harness CLI on the selected Host, not the codexhost plugin. Existing sessions are not restarted; an update already started continues if you leave this page.",
  connectionErrorTitle: "Connection check failed",
  connectionErrorLog: "Error log",
  connectionOpenIssue: "Open GitHub Issue",
  connectionIssueDescription:
    "Copy the error log and include the Host and reproduction steps when reporting the issue.",
  connectionReadyDescription: "This component is available on the selected Host.",
  connectionUnavailableDescription:
    "This component is not currently available on the selected Host.",
  connectionGroupMoreLabel: "More",
  connectionGroupMoreHintTitle: "Drag Agents here to collapse the ones you rarely use",
  connectionGroupMoreHintBody: "They fold into the picker's “More Agents” group",
  connectionGroupMoveToMore: "Move to More",
  connectionGroupMoveToMain: "Move back to Main",
  connectionGroupDragHandle: "Drag to reorder",
  connectionGroupReset: "Reset order",
  connectionGroupLoading: "Loading shared Harness order…",
  connectionGroupSaving: "Saving shared Harness order…",
  connectionGroupSyncFailed:
    "Could not sync Harness order. The last confirmed order is shown; check codexhost and retry your change.",
  connectionGroupUnavailable:
    "Harness order is read-only because the local connection does not support it. The last confirmed order is kept.",
  connectionLocalHarnessUnsupported:
    "This local connection does not support codexhost Harnesses. You can still use Codex. On Windows, if Agent environment is set to WSL, switch it to Windows in Codex Settings → General, then restart Desktop through codexhost. To use Harnesses installed in WSL, connect to WSL through Remote SSH instead.",
  pickerMoreAgentsLabel: "More agents",
  pickerManageLink: "Manage",
  pickerHideUnusedAgentsCta: "Hide unused agents",
  enabled: "Enabled",
  disabled: "Disabled",
  openSettings: "Open codexhost settings",
  settingsButtonTitle: "codexhost settings",
  settingsUnavailableTitle: "codexhost settings unavailable",
  updateCurrentVersion: "Current version",
  updateInstallation: "Installation method",
  updateInstallationNpm: "npm",
  updateInstallationWindowsInstaller: "Windows installer",
  updateInstallationMacOsDmg: "macOS DMG",
  updateInstallationLinuxArchive: "Linux archive (.tar.gz)",
  updateInstallationUnknown: "Unknown",
  updateLatestVersion: "Latest version",
  updateUpToDate: "You are up to date.",
  updateAvailable: "A new version is available.",
  updateReadyTooltip: "Restart to update to v{version}",
  updateReadyDetail: "v{version} is downloaded and verified. Restart to apply.",
  updateBackgroundDownloading: "Downloading v{version} in the background...",
  updateBackgroundFailedTitle: "New version v{version} found, but background download failed.",
  updateBackgroundFailedHint:
    "You can retry automatic update, or install manually using the command or GitHub Release link below.",
  updateNpmDownloadProgress: "Downloading npm packages ({completed}/{total} · {percent}%)",
  updateAndRestart: "Update",
  updateRestartToUpdate: "Restart to update",
  updateConfirmRunningTitle: "Restart with running sessions?",
  updateConfirmRunningDetail:
    "{count} session(s) are currently running. Restarting to update will interrupt them. Chat history is preserved, and interrupted tasks will not resume automatically.",
  updateConfirmCancel: "Cancel",
  updateConfirmProceed: "Restart and update",
  updateChecking: "Checking for updates...",
  updatesDescription: "Check for new releases, review changelogs, and manage installation.",
  updateCheckAction: "Check for updates",
  updateLatestBadge: "Latest v{version}",
  updateDownloading: "Downloading update...",
  updatePreparing: "Preparing update...",
  updateWaitingForExit: "Waiting for the application to close...",
  updateInstalling: "Installing update...",
  updateInstallingNpm: "Installing update through npm...",
  updateRequestTimeout:
    "The update service did not respond. Download the latest version from GitHub Releases below.",
  updateServiceUnavailable:
    "Automatic updates are unavailable right now. Download the latest version from GitHub Releases below.",
  updateReconnecting: "Waiting for the update service to reconnect...",
  updateResultUnavailable:
    "The update result could not be confirmed. Reopen Updates later to check its status.",
  updateRestarting: "Restarting to finish the update...",
  updateSucceeded: "Update installed successfully.",
  updateFailed: "Update failed.",
  updateRecoverySucceeded: "The previous version was restarted and is still available.",
  updateRecoveryFailed:
    "The previous version could not be restarted either; update manually as described below.",
  updateWaitingForRegistry:
    "This version is released, but your npm registry does not have it yet. Try again later.",
  updateRetry: "Retry",
  updateManualNpmDescription: "To update manually, quit codexhost and run this command:",
  updateWindowsInstallerDescription:
    "To update manually, download and run the installer for this system.",
  updateManualTitle: "Manual update",
  updateManualFallbackDescription:
    "The automatic update did not complete. Run this command in a terminal instead, then quit Codex and relaunch it with codexhost.",
  updateCopyCommand: "Copy",
  updateCommandCopied: "Copied",
  updateCopyFailed: "Copy failed",
  updateDownloadFromReleases: "Download from GitHub Releases",
  updateDownloadWindowsInstaller: "Download Windows installer",
  updateViewAnnouncement: "View release announcement",
  releaseAnnouncement: Object.freeze({
    title: "Release announcement",
    acknowledge: "Got it",
    fullNotes: "View full release notes",
  }),
  extensionAutoStar: Object.freeze({
    group: "Plugin stars",
    title: "Star plugins I install",
    description:
      "Stars a plugin's GitHub repository when you install it and removes that star when you uninstall it, using your local gh login.",
    saveFailed: "Couldn't save. Try again.",
    promptTitle: "Star the plugins you install?",
    promptBody:
      "When this is on, CodexHost uses your local gh login to star a plugin's GitHub repository when you install it from the plugin center or GitHub, and removes that star when you uninstall it. Stars you added yourself are never removed.",
    promptExisting: (count: number) =>
      `The ${count} ${count === 1 ? "repository" : "repositories"} of your installed plugins will be starred too.`,
    promptHint: "You can change this anytime in Settings → About.",
    decline: "Not now",
    accept: "Turn on",
  }),
  updateStarCallout: "If CodexHost has helped you, give it a star on GitHub.",
  githubStar: "Star",
  githubStarred: "Starred",
  githubStarring: "Starring…",
  macosSigningTitle: "Keep macOS permissions after updates",
  macosSigningDescription:
    "Avoid re-granting notification or microphone permissions on updates (verified once on this Mac).",
  macosSigningStatusEnabled: "On",
  macosSigningStatusNeedsResign: "Needs re-sign",
  macosSigningEnableButton: "Enable",
  macosSigningResignButton: "Re-sign",
  macosSigningSettingUp: "Verifying...",
  macosSigningRemoveButton: "Turn off",
  macosSigningRemoving: "Turning off...",
  aboutDescription: "Product overview, open-source links, and local support tools.",
  aboutTagline: "Run Pi and other Harnesses in Codex Desktop",
  aboutParagraphs: Object.freeze([
    "We believe Codex Desktop offers the best desktop development experience available today.",
    "But Codex is not the only excellent Agent Harness. Some developers prefer Claude Code or Pi Agent.",
    "codexhost lets you choose the Agent that actually executes tasks inside Codex Desktop, while preserving the native Codex experience and enabling them to collaborate.",
  ]),
  aboutOpenSource: "codexhost is an open-source project. The source code is available at:",
  aboutStarCallout: "⭐ If this project helps you, please give us a Star! ⭐",
  aboutLinksTitle: "Links & tools",
  aboutRepository: "GitHub repository",
  aboutRepositoryDescription: "Browse source code, documentation, and community discussions.",
  aboutReleases: "Release notes",
  aboutReleasesDescription: "Review version history and recent improvements.",
  aboutIssues: "Report an issue",
  aboutIssuesDescription: "Report bugs or suggest features on GitHub Issues.",
  aboutConsoleTitle: "Local console",
  aboutConsole:
    "Runs independently to show startup diagnostics and logs, and can update CodexHost even if the main app cannot start.",
  aboutConsoleOpen: "Open console",
  aboutConsoleOpening: "Opening…",
  aboutConsoleFailed: "The console could not be opened",
  pageLabels: Object.freeze({
    connections: "Agents",
    "mobile-web": "Phone & browser",
    "remote-connections": "Other computers (SSH)",
    appearance: "General",
    "desktop-extensions": "Plugins",
    accounts: "Accounts",
    delegation: "Multi-Agent",
    "session-import": "Session Import",
    "usage-statistics": "Usage statistics",
    updates: "Updates",
    about: "About",
  }),
});

const CHINESE_MESSAGES: RendererSettingsMessages = Object.freeze({
  codexEngine: codexEngineChinese,
  credentialImports: credentialImportChinese,
  delegation: delegationChinese,
  desktopExtensions: desktopExtensionsChinese,
  locale: "zh-CN",
  title: "设置",
  close: "关闭设置",
  starOnGitHub: "Star 支持",
  sectionsLabel: "设置分类",
  generalSection: "通用",
  pluginsSection: "插件页面",
  otherSection: "其他",
  appearanceDescription: "CodexHost 窗口、会话显示与本地资源管理。",
  appearanceGroup: "外观",
  desktopShellGroup: "CodexHost 窗口",
  desktopShellTitle: "打开 CodexHost 窗口",
  desktopShellDescription:
    "在独立窗口中使用 CodexHost，与这里共用本机后台；窗口已打开时直接切换过去，页面保持不变。",
  desktopShellOpen: "打开",
  desktopShellOpening: "正在打开…",
  desktopShellFailed: "CodexHost 窗口打开失败",
  loadedSessions: {
    title: "已加载会话",
    columns: ["会话", "Harness", "状态", "距最后活动", "暂不能释放的原因"],
    empty: "暂无已加载会话。",
    failed: "无法加载会话状态。",
    unavailable: "本地 Host 不支持会话状态查询或当前不可用。",
    loading: "正在加载会话状态…",
    minutes: "{minutes} 分钟",
    states: {
      idle: "空闲",
      running: "执行中",
      busy: "忙碌",
      closing: "释放中",
      failed: "释放失败",
      blocked: "不可释放",
    },
    reasons: {
      none: "—",
      disabled: "自动释放已关闭",
      timeout: "尚未达到超时",
      operation: "任务或 Host 操作尚未结束",
      background: "存在子任务、转向、命令或待处理交互",
      identity: "缺少可恢复身份或仅有快照",
      persistence: "持久化或输出异常",
      closeFailed: "需重启 Desktop 后重试",
    },
  },
  idleReleaseSection: "资源管理",
  resourcesTitle: "资源管理",
  resourcesDescription: "控制空闲后台会话的自动释放策略，并实时查看当前已加载的后台会话。",
  idleReleaseTitle: "自动释放空闲会话",
  idleReleaseDescription: "空闲超时后关闭后台实例，再次使用时自动恢复。",
  idleReleaseHelpLabel: "自动释放空闲会话说明",
  idleReleaseHelp: Object.freeze([
    "Agent 回复结束后，后台进程可能仍在运行并占用内存。打开的会话越多，资源占用可能越大。",
    "开启后，codexhost 会定期检查，在会话空闲达到设定时间、且没有任务或待处理交互时，自动关闭后台实例，减少资源占用。聊天记录不会删除，再次打开或发送消息时会重新启动该进程。",
  ]),
  idleReleaseTimeout: "空闲超时",
  idleReleaseTimeoutDescription: "5～1440 分钟。",
  idleReleaseMinutes: "分钟",
  idleReleaseInvalid: "请输入 5～1440 之间的整数。",
  idleReleasePending: "同步中…",
  idleReleaseUnavailable: "当前 Host 不支持",
  idleReleaseFailed: "同步失败，请重试",
  reasoningSoftWrapTitle: "换行显示思考文本",
  reasoningSoftWrapDescription: "思考块中的长行自动换行，不影响 Shell 输出。",
  showGroupChatsInSidebarTitle: "在侧边栏显示群聊",
  showGroupChatsInSidebarDescription: "在左侧会话列表中显示「群聊」分组（与 Web 端同步）。",
  pageUnavailable: "页面不可用",
  inDevelopment: "开发中",
  notAvailable: "暂不可用",
  runtimeCapabilityNotInstalled: "运行时尚未安装该项能力，因此暂不可用。",
  sessionImportHarness: "Harness",
  sessionImportSelectHost: "请选择要导入会话的 Host",
  sessionImportDescription:
    "会话将保留原始项目路径；若该文件夹尚未出现在 Codex 侧栏，请先将其添加为项目。原始历史仍由 Harness 管理。",
  sessionImportAvailabilityNote:
    "可选 Harness 来自当前 Host。运行状态未知时，请先在原生客户端关闭该会话再导入，避免同时写入。",
  sessionImportRefresh: "刷新",
  sessionImportRefreshing: "正在读取当前 Host 上的会话……",
  sessionImportUnavailable:
    "该 Harness 或当前 Host 协议暂不支持会话导入，请更新 Host/插件或选择其他 Harness。",
  sessionImportEmpty: "当前 Host 上没有可导入的会话。",
  sessionImportSearch: "搜索",
  sessionImportSearchPlaceholder: "搜索标题、会话 ID 或项目路径",
  sessionImportNoMatches: "没有匹配的会话。",
  sessionImportPageSize: "每页",
  sessionImportPrevious: "上一页",
  sessionImportNext: "下一页",
  sessionImportPageSummary: "第 {page} / {pages} 页 · 共 {total} 条",
  sessionImportLoadFailed: "无法读取当前 Host 上的会话，请检查目录访问权限或重复的会话 ID 后重试。",
  sessionImportFailed: "无法导入该会话。",
  sessionImportUntitled: "未命名会话",
  sessionImportUpdatedAt: "更新时间",
  sessionImportSessionId: "会话 ID",
  sessionImportRunning: "运行中",
  sessionImportRunningHint: "请先在原生客户端关闭该会话，再刷新并导入。",
  sessionImportAction: "导入并打开",
  sessionImportImporting: "正在导入……",
  sessionImportImported: "会话已导入",
  sessionImportImportedInCodex: "导入成功，请在 Codex 中查看。",
  sessionImportOpenFailed: "Codex 侧栏尚未显示该会话。请确认以下文件夹已添加为项目，然后重试打开。",
  sessionImportCopyProjectPath: "复制项目路径",
  sessionImportPathCopied: "已复制",
  sessionImportPathCopyFailed: "复制失败",
  sessionImportRetryOpen: "重试打开",
  sessionImportRetrying: "正在打开……",
  connectionsDescription: "按 Host 查看运行时状态。选择一项，在右侧检查详情或完成配置。",
  accountsDescription: "查看已登录的 Agent 账号、实时配额与凭据导入状态。",
  accountConnected: "账号",
  accountDefaultBadge: "当前",
  accountColumnAccount: "账号",
  accountSearch: "搜索账号或 Agent…",
  accountEmpty: "尚未识别到当前身份，请在 Codex Desktop 或对应 Harness 的原生客户端登录。",
  accountNoMatches: "没有匹配的账号。",
  accountNativeManagementHint:
    "此账号来自 {harness} 的原生登录。这里只读展示身份与额度；登录、退出和切换请在其原生客户端中完成。",
  accountDefaultHint: "所有 Codex 会话当前使用此身份。",
  accountCreditsRemaining: "剩余",
  accountCreditsRemainingQuota: "剩余额度",
  accountCreditsUsedQuota: "已用额度",
  accountBalanceRemaining: "剩余余额",
  accountCreditsLoading: "正在读取额度…",
  accountCreditsEmpty: "暂无额度数据",
  accountCreditsFailed: "额度读取失败",
  accountCreditsRetry: "重试",
  accountCreditsRefresh: "刷新额度",
  accountEmailsHide: "隐藏邮箱",
  accountEmailsShow: "显示邮箱",
  accountLoadFailed: "无法加载 Codex 账号。",
  accountCreditsUsed: "已用",
  accountCreditsResetAt: "额度重置时间：{time}",
  accountCreditsResetIn: "距重置还有 {time}",
  accountCreditsResetPending: "待刷新",
  accountCreditsResetPendingHint: "重置时间已到，请刷新以确认实际额度。",
  accountCreditsPeriodWeekly: "周额度",
  accountCreditsPeriodMonthly: "月额度",
  accountCreditsPeriodFiveHour: "5 小时",
  accountCreditsPeriodSevenDay: "7 天",
  accountCreditsPeriodUnknown: "额度",
  accountCreditsBuild: "Build",
  accountResetCredits: "重置卡",
  accountResetCreditsDetails: "重置卡详情",
  accountResetCreditsCardExpiry: "第 {index} 张 · {time}到期",
  connectionAdapter: "Renderer 适配器",
  connectionHosts: "Host 列表",
  connectionLocalHost: "本地",
  connectionRemoteHost: "远程 Host",
  connectionActiveHost: "当前",
  connectionReason: "原因",
  connectionRefresh: "重新诊断连接",
  connectionRefreshing: "正在诊断...",
  connectionViewError: "查看错误",
  connectionCopyDetails: "复制诊断信息",
  connectionCopied: "已复制",
  connectionCopyFailed: "复制失败",
  connectionErrorMessage: "错误信息",
  connectionNoRuntime: "Renderer 请求桥尚未可用。",
  connectionStatusReady: "正常",
  connectionStatusConnected: "已连接",
  connectionLoginRequired: "需要登录",
  connectionConfigurationRequired: "需要配置",
  connectionConfigurationDescription:
    "请在所选 Host 上配置该 Harness 的 Provider 及所需认证信息，然后重新检测连接。",
  connectionLoginDescription: "请在所选 Host 上完成该 Harness 的登录或认证配置，然后重新检测连接。",
  connectionStatusChecking: "检查中",
  connectionStatusNotInstalled: "未安装",
  connectionStatusUnavailable: "不可用",
  connectionStatusError: "错误",
  connectionStatusInstalling: "安装中",
  connectionStatusUpdating: "更新中",
  connectionStatusUnsupported: "不支持",
  connectionComponent: "组件",
  connectionStatus: "状态",
  connectionHostsScrollLeft: "查看前面的 Host",
  connectionHostsScrollRight: "查看更多 Host",
  launchPathLabel: "应用安装路径",
  launchPathPlaceholder: "填写安装目录，例如 D:\\program\\WorkBuddy",
  launchPathWorkbuddyHelp:
    "此接入依赖 WorkBuddy 应用。若未自动识别，请填写应用安装目录，codexhost 会自动定位所需文件。保存后重启 codexhost 生效。",
  launchPathZcodePlaceholder: "填写应用路径，例如 /Applications/ZCode.app 或 D:\\program\\ZCode",
  launchPathZcodeHelp:
    "此接入依赖 ZCode Desktop 应用。若未自动识别，请填写应用路径（macOS 为 .app，Windows 和 Linux 为安装目录），codexhost 会自动定位所需文件。保存后重启 codexhost 生效。",
  launchPathSave: "保存路径",
  launchPathReset: "清除自定义路径",
  launchPathRestart: "已保存，重启 codexhost 后生效；当前运行中的会话不受影响。",
  launchPathSaved: "此 Host 正在使用已保存的路径；是否可用仍以连接检测结果为准。",
  launchPathAutomatic: "未设置自定义路径，使用环境变量配置或自动发现。",
  launchPathSaving: "正在保存…",
  launchPathLoading: "正在读取启动设置…",
  launchPathLoadError: "无法读取启动设置。保存安装目录或恢复自动发现即可替换。",
  launchPathSaveError: "保存失败。请填写此 Host 上实际存在的安装目录绝对路径，并确认配置目录可写。",
  connectionOfficialWebsite: "访问官网",
  connectionOpenHarnessWeb: "打开 DeepSeek Harness Web",
  connectionDeepSeekTestedVersions:
    "支持 DSH 版本：0.1.7-rc.1、0.1.7-rc.2、0.2.0-rc.1、0.2.0-rc.2、0.2.1-rc.1、0.2.1-rc.2、0.2.1-rc.3、0.2.1-rc.4、0.2.1-rc.5、0.2.2-rc.1 和 0.2.2-rc.2。高于 0.2.2-rc.2 的版本可以尝试连接，但适配度可能有限；低于 0.1.7-rc.1 的版本需要先升级。",
  connectionInstall: "安装",
  connectionInstallDescription: "尚未检测到该 Harness。",
  connectionInstallRunning: "正在所选 Host 上安装，离开页面不会中断。安装后可能仍需登录或配置。",
  harnessVersion: harnessVersionChinese,
  harnessVersionTitle: "Harness CLI 版本",
  harnessVersionApplicationTitle: "应用版本",
  harnessVersionCurrent: "当前版本",
  harnessVersionLatest: "最新版本",
  harnessVersionChecking: "正在检查版本…",
  harnessVersionAvailable: "有更新",
  harnessVersionUpdate: "更新",
  harnessVersionDownloadUpdate: "下载更新",
  harnessUpdateAll: "全部更新",
  harnessUpdateAllProgress: "更新中",
  harnessUpdateAllDescription: "更新当前 Host 上支持自动更新且有新版本的 Harness。",
  harnessUpdateAllResult: "已更新 {succeeded} 项，{failed} 项失败。",
  harnessUpdateAllSkipped: "已跳过 {skipped} 项。",
  harnessUpdateUnverifiedTitle: "更新到未经验证的版本？",
  harnessUpdateUnverifiedDetail:
    "当前适配器尚未验证 {name} {target}，最新已验证版本为 {verified}。",
  harnessUpdateTargetChangedTitle: "确认新的更新目标",
  harnessUpdateTargetChangedDetail: "更新目标已变更为 {name} {target}。",
  harnessUpdateSkip: "跳过此项",
  harnessUpdateAnyway: "继续更新",
  harnessVersionUpdating: "正在更新…",
  harnessVersionUpToDate: "已是最新",
  harnessVersionUpdated:
    "已确认更新成功。若新会话复用运行中的 Harness 进程，可能要等该进程重启后才能使用新版本。",
  harnessVersionFailed: "操作未完成，请检查网络连接或原生安装。",
  harnessVersionUnsupported: "当前 Host 或插件不支持 CLI 版本管理。",
  harnessVersionManual: "请使用原安装方式更新此 Harness。",
  harnessVersionNote:
    "更新的是所选 Host 上的 Harness CLI，不是 codexhost 插件。已有会话不会重启；离开页面后已开始的更新仍会继续。",
  connectionErrorTitle: "连接检查失败",
  connectionErrorLog: "错误日志",
  connectionOpenIssue: "提交 GitHub Issue",
  connectionIssueDescription: "提交前请复制错误日志，并在 Issue 中说明当前 Host 与复现步骤。",
  connectionReadyDescription: "该组件在当前 Host 上可用。",
  connectionUnavailableDescription: "该组件当前无法在所选 Host 上使用。",
  connectionGroupMoreLabel: "更多",
  connectionGroupMoreHintTitle: "拖到这里可以收起不常用的 Agent",
  connectionGroupMoreHintBody: "它们会折叠进选择器的「更多」分组",
  connectionGroupMoveToMore: "移到更多",
  connectionGroupMoveToMain: "移回常用",
  connectionGroupDragHandle: "拖动排序",
  connectionGroupReset: "恢复默认排列",
  connectionGroupLoading: "正在读取共享 Harness 排序…",
  connectionGroupSaving: "正在保存共享 Harness 排序…",
  connectionGroupSyncFailed:
    "Harness 排序同步失败，当前显示上次确认的顺序。请确认 codexhost 正常运行后重试修改。",
  connectionGroupUnavailable: "本地连接不支持修改 Harness 排序，已保留上次确认的顺序。",
  connectionLocalHarnessUnsupported:
    "此本地连接不支持 codexhost Harness，仍可使用原生 Codex。在 Windows 上，如果 Agent environment 设为 WSL，请在 Codex「设置 → 常规」中切换到 Windows，再通过 codexhost 重启 Desktop。若要使用安装在 WSL 内的 Harness，请改用 Remote SSH 连接 WSL。",
  pickerMoreAgentsLabel: "更多 Agent",
  pickerManageLink: "管理",
  pickerHideUnusedAgentsCta: "收起不常用的 Agent",
  enabled: "已开启",
  disabled: "已关闭",
  openSettings: "打开 codexhost 设置",
  settingsButtonTitle: "codexhost 设置",
  settingsUnavailableTitle: "codexhost 设置不可用",
  updateCurrentVersion: "当前版本",
  updateInstallation: "安装方式",
  updateInstallationNpm: "npm",
  updateInstallationWindowsInstaller: "Windows 安装程序",
  updateInstallationMacOsDmg: "macOS DMG",
  updateInstallationLinuxArchive: "Linux 压缩包（.tar.gz）",
  updateInstallationUnknown: "未知",
  updateLatestVersion: "最新版本",
  updateUpToDate: "当前已是最新版本。",
  updateAvailable: "有新版本可用。",
  updateReadyTooltip: "重启以更新到 v{version}",
  updateReadyDetail: "v{version} 已在后台下载并校验完成，点击重启即可应用更新。",
  updateBackgroundDownloading: "正在后台下载 v{version}...",
  updateBackgroundFailedTitle: "已发现新版本 v{version}，后台自动下载失败",
  updateBackgroundFailedHint:
    "你可以点击重试，或直接使用下方的手动更新命令与 GitHub Release 下载链接安装。",
  updateNpmDownloadProgress: "正在下载 npm 安装包（{completed}/{total} · {percent}%）",
  updateAndRestart: "更新",
  updateRestartToUpdate: "重启以更新",
  updateConfirmRunningTitle: "确认中断运行中的会话并重启？",
  updateConfirmRunningDetail:
    "当前有 {count} 个会话正在运行。重启以应用更新将中断这些任务；聊天记录会保留，中断的任务不会自动续跑。",
  updateConfirmCancel: "取消",
  updateConfirmProceed: "确认重启并更新",
  updateChecking: "正在检查更新...",
  updatesDescription: "检查版本更新、查看更新日志并管理安装方式。",
  updateCheckAction: "检查更新",
  updateLatestBadge: "最新 v{version}",
  updateDownloading: "正在下载更新...",
  updatePreparing: "正在准备更新...",
  updateWaitingForExit: "正在等待应用退出...",
  updateInstalling: "正在安装更新...",
  updateInstallingNpm: "正在通过 npm 安装...",
  updateRequestTimeout: "更新服务未响应，请通过下方 GitHub Releases 手动下载最新版本。",
  updateServiceUnavailable: "暂时无法自动更新，请通过下方 GitHub Releases 手动下载最新版本。",
  updateReconnecting: "正在等待更新服务重新连接...",
  updateResultUnavailable: "暂时无法确认更新结果，请稍后重新打开更新页面查看。",
  updateRestarting: "正在重启以完成更新...",
  updateSucceeded: "更新安装成功。",
  updateFailed: "更新失败。",
  updateRecoverySucceeded: "已恢复为更新前的版本，可继续使用。",
  updateRecoveryFailed: "更新前的版本也未能重新启动，请按下方说明手动更新。",
  updateWaitingForRegistry: "新版本已发布，你使用的 npm 源还没有同步，同步后即可更新，请稍后再试。",
  updateRetry: "重试",
  updateManualNpmDescription:
    "如需手动更新，请在终端运行以下命令。更新完成后，请退出 Codex 并通过 codexhost 重新启动。",
  updateWindowsInstallerDescription: "如需手动更新，请下载并运行适用于当前系统的安装包。",
  updateManualTitle: "手动更新",
  updateManualFallbackDescription:
    "自动更新未能完成，请改用下列命令在终端手动更新。完成后请退出 Codex 并通过 codexhost 重新启动。",
  updateCopyCommand: "复制",
  updateCommandCopied: "已复制",
  updateCopyFailed: "复制失败",
  updateDownloadFromReleases: "前往 GitHub Releases 下载",
  updateDownloadWindowsInstaller: "下载 Windows 安装包",
  updateViewAnnouncement: "查看本版公告",
  releaseAnnouncement: Object.freeze({
    title: "更新公告",
    acknowledge: "我知道了",
    fullNotes: "查看完整更新说明",
  }),
  extensionAutoStar: Object.freeze({
    group: "插件 Star",
    title: "自动 Star 下载的插件",
    description: "安装插件时给它的 GitHub 仓库点 Star，卸载时取消。使用本机 gh 的登录。",
    saveFailed: "没有保存成功，请重试。",
    promptTitle: "给下载的插件点 Star？",
    promptBody:
      "开启后，从插件市场或 GitHub 安装插件时，CodexHost 会用本机 gh 的登录给插件仓库点 Star；卸载插件时取消这个 Star。你自己点过的 Star 不会被取消。",
    promptExisting: (count: number) => `已安装插件的 ${count} 个仓库也会一起点上。`,
    promptHint: "之后可以在「设置 → 关于」里随时更改。",
    decline: "暂不开启",
    accept: "开启",
  }),
  updateStarCallout: "如果 CodexHost 帮到了你，请在 GitHub 点个 Star。",
  githubStar: "Star",
  githubStarred: "已 Star",
  githubStarring: "正在 Star…",
  macosSigningTitle: "更新后保留系统权限",
  macosSigningDescription: "避免每次更新后重新授予通知、麦克风等权限（仅需本机验证一次）。",
  macosSigningStatusEnabled: "已开启",
  macosSigningStatusNeedsResign: "需重新验证",
  macosSigningEnableButton: "开启",
  macosSigningResignButton: "重新验证",
  macosSigningSettingUp: "验证中…",
  macosSigningRemoveButton: "关闭",
  macosSigningRemoving: "关闭中…",
  aboutDescription: "了解 CodexHost 的产品定位、开源仓库与本机工具入口。",
  aboutTagline: "在 Codex Desktop 中运行 Pi 和其他 Harness",
  aboutParagraphs: Object.freeze([
    "我们认为 Codex Desktop 提供了目前最好的桌面开发交互体验。",
    "但 Codex 并不是唯一优秀的 Agent Harness，也有人偏好 Claude Code 和 Pi Agent。",
    "codexhost 让你在 Codex Desktop 中选择真正执行任务的 Agent，同时保留 Codex 的原生体验，并让它们协作完成任务。",
  ]),
  aboutOpenSource: "codexhost 是一个开源项目，开源地址：",
  aboutStarCallout: "⭐ 如果这个项目对你有帮助，请给我们一个 Star！⭐",
  aboutLinksTitle: "开源与支持",
  aboutRepository: "GitHub 开源仓库",
  aboutRepositoryDescription: "查看源码、架构文档与开源社区动态。",
  aboutReleases: "发行说明",
  aboutReleasesDescription: "浏览历史版本变更与近期功能更新。",
  aboutIssues: "反馈问题",
  aboutIssuesDescription: "提交 Bug 反馈或功能建议。",
  aboutConsoleTitle: "本地控制台",
  aboutConsole: "独立运行的本机诊断与更新控制台，可查看启动日志并在主应用异常时完成更新。",
  aboutConsoleOpen: "打开控制台",
  aboutConsoleOpening: "正在打开…",
  aboutConsoleFailed: "控制台打开失败",
  pageLabels: Object.freeze({
    connections: "Agent 与引擎",
    "mobile-web": "手机与浏览器",
    "remote-connections": "其他电脑（SSH）",
    appearance: "通用",
    "desktop-extensions": "插件",
    accounts: "账号与额度",
    delegation: "多 Agent 协作",
    "session-import": "会话导入",
    "usage-statistics": "用量统计",
    updates: "更新",
    about: "关于",
  }),
});

export const DEFAULT_RENDERER_SETTINGS_MESSAGES = ENGLISH_MESSAGES;

function languageFromTag(tag: string): string | undefined {
  try {
    return new Intl.Locale(tag).language.toLowerCase();
  } catch {
    return undefined;
  }
}

export function resolveRendererSettingsLocale(
  languageTags: readonly string[],
): RendererSettingsLocale {
  for (const tag of languageTags) {
    const language = languageFromTag(tag);
    if (language === "zh") return "zh-CN";
    if (language === "en") return "en";
  }
  return "en";
}

export function rendererSettingsMessages(locale: RendererSettingsLocale): RendererSettingsMessages {
  return locale === "zh-CN" ? CHINESE_MESSAGES : ENGLISH_MESSAGES;
}

export function rendererSettingsLanguageSelection(
  localeOverride: string | null | undefined,
): RendererSettingsLanguageSelection {
  if (localeOverride == null) return "automatic";
  const language = languageFromTag(localeOverride);
  if (language === "zh") return "zh-CN";
  if (language === "en") return "en";
  return "other";
}

export function codexLocaleOverrideForSettingsSelection(
  selection: RendererSettingsWritableLanguageSelection,
): "en-US" | "zh-CN" | null {
  if (selection === "automatic") return null;
  return selection === "en" ? "en-US" : "zh-CN";
}

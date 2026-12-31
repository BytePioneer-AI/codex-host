import {
  IDLE_RELEASE_TIMEOUT_MINUTES_MAX,
  IDLE_RELEASE_TIMEOUT_MINUTES_MIN,
} from "@codexhost/shared-contracts";
import {
  credentialImportEnglish,
  credentialImportChinese,
  type CredentialImportMessages,
} from "./credential-import-messages.js";
import {
  harnessAuthEnglish,
  harnessAuthChinese,
  type HarnessAuthMessages,
} from "./harness-auth-messages.js";
import {
  delegationEnglish,
  delegationChinese,
  type DelegationMessages,
} from "./delegation-messages.js";
import {
  sponsorChinese,
  sponsorEnglish,
  type SponsorSettingsMessages,
} from "./sponsor-messages.js";
import type { ContributorsPoolCopy } from "./contributors-pool.js";
import type { DefaultRendererSettingsPageId } from "./pages.js";
import {
  harnessVersionEnglish,
  harnessVersionChinese,
  type HarnessVersionMessages,
} from "./harness-version-messages.js";
import {
  networkProxyChinese,
  networkProxyEnglish,
  type NetworkProxyMessages,
} from "./network-proxy-messages.js";
import {
  storageWorktreesEnglish,
  storageWorktreesChinese,
  type StorageWorktreesMessages,
} from "./storage-worktrees-messages.js";

export interface AboutContributorsMessages extends ContributorsPoolCopy {
  readonly rosterTitle: string;
  readonly rosterSummary: (
    contributors: number,
    prs: number,
    firstTag: string,
    latestTag: string,
  ) => string;
  readonly rosterExpand: (total: number) => string;
  readonly rosterCollapse: string;
}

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
  statusAuthRequired: "Not signed in",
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
  statusAuthRequired: "未登录",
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
  readonly harnessAuth: HarnessAuthMessages;
  readonly delegation: DelegationMessages;
  readonly desktopExtensions: DesktopExtensionsMessages;
  readonly sponsor: SponsorSettingsMessages;
  readonly locale: RendererSettingsLocale;
  readonly title: string;
  readonly close: string;
  readonly starOnGitHub: string;
  readonly sectionsLabel: string;
  readonly scrollSectionsLeft: string;
  readonly scrollSectionsRight: string;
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
  readonly storageWorktrees: StorageWorktreesMessages;
  readonly networkProxy: NetworkProxyMessages;
  readonly reasoningSoftWrapTitle: string;
  readonly reasoningSoftWrapDescription: string;
  readonly showGroupChatsInSidebarTitle: string;
  readonly showGroupChatsInSidebarDescription: string;
  readonly pageUnavailable: string;
  readonly inDevelopment: string;
  readonly notAvailable: string;
  readonly runtimeCapabilityNotInstalled: string;
  readonly connectionsDescription: string;
  readonly accountsDescription: string;
  readonly accountColumnAccount: string;
  readonly accountConnected: string;
  readonly accountDefaultBadge: string;
  readonly accountSearch: string;
  readonly accountLoading: string;
  readonly accountEmpty: string;
  readonly accountNoMatches: string;
  readonly accountNativeManagementHint: string;
  readonly accountDefaultHint: string;
  readonly accountCreditsRemaining: string;
  readonly accountCreditsRemainingQuota: string;
  readonly accountCreditsUsedQuota: string;
  readonly accountBalanceRemaining: string;
  readonly accountCreditBalance: string;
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
  readonly accountCreditsPeriodDaily: string;
  readonly accountCreditsPeriodWeekly: string;
  readonly accountCreditsPeriodMonthly: string;
  readonly accountCreditsPeriodFiveHour: string;
  readonly accountCreditsPeriodSevenDay: string;
  readonly accountCreditsPeriodUnknown: string;
  readonly accountCreditsBuild: string;
  readonly accountResetCredits: string;
  readonly accountResetCreditsDetails: string;
  readonly accountResetCreditsCardExpiry: string;
  readonly accountResetCreditsUse: string;
  readonly accountResetCreditsDialogTitle: string;
  readonly accountResetCreditsDialogWarning: string;
  readonly accountResetCreditsDialogAccount: string;
  readonly accountResetCreditsDialogAvailable: string;
  readonly accountResetCreditsDialogCancel: string;
  readonly accountResetCreditsDialogConfirm: string;
  readonly accountResetCreditsDialogSubmitting: string;
  readonly accountResetCreditsDialogClose: string;
  readonly accountResetCreditsOutcomeReset: string;
  readonly accountResetCreditsOutcomeNothingToReset: string;
  readonly accountResetCreditsOutcomeNoCredit: string;
  readonly accountResetCreditsOutcomeAlreadyRedeemed: string;
  readonly accountResetCreditsErrorAuthExpired: string;
  readonly accountResetCreditsErrorForbidden: string;
  readonly accountResetCreditsErrorRateLimited: string;
  readonly accountResetCreditsErrorTimeout: string;
  readonly accountResetCreditsErrorConcurrent: string;
  readonly accountResetCreditsErrorCredentialsUnavailable: string;
  readonly accountResetCreditsErrorAccountMismatch: string;
  readonly accountResetCreditsErrorUnsupported: string;
  readonly accountResetCreditsErrorFailed: string;
  readonly connectionAdapter: string;
  readonly connectionHosts: string;
  readonly connectionLocalHost: string;
  readonly connectionRemoteHost: string;
  readonly connectionActiveHost: string;
  readonly connectionReason: string;
  readonly connectionRefresh: string;
  readonly connectionRefreshing: string;
  readonly connectionViewError: string;
  readonly connectionViewDetails: string;
  readonly connectionGoSignIn: string;
  readonly connectionGoConfigure: string;
  readonly connectionGoAuthorize: string;
  readonly connectionRecheck: string;
  readonly connectionGuidanceDetailsToggle: string;
  readonly connectionCopyDetails: string;
  readonly connectionCopied: string;
  readonly connectionCopyFailed: string;
  readonly connectionErrorMessage: string;
  readonly connectionNoRuntime: string;
  readonly connectionStatusReady: string;
  readonly connectionStatusConnected: string;
  readonly connectionLoginRequired: string;
  readonly connectionLoginTitle: string;
  readonly connectionConfigurationRequired: string;
  readonly connectionConfigurationTitle: string;
  readonly connectionCredentialAccessRequired: string;
  readonly connectionCredentialAccessTitle: string;
  readonly connectionConfigurationDescription: string;
  readonly connectionLoginDescription: string;
  readonly connectionCredentialAccessDescription: string;
  readonly connectionStatusChecking: string;
  readonly connectionStatusNotInstalled: string;
  readonly connectionStatusUnavailable: string;
  readonly connectionStatusError: string;
  readonly connectionStatusInstalling: string;
  readonly connectionStatusUpdating: string;
  readonly connectionStatusUnsupported: string;
  readonly connectionStatusDisabled: string;
  readonly connectionEnablementLabel: string;
  readonly connectionEnablementRestart: string;
  readonly connectionEnablementError: string;
  readonly connectionEnablementReadOnly: string;
  readonly connectionComponent: string;
  readonly connectionStatus: string;
  readonly connectionHostsScrollLeft: string;
  readonly connectionHostsScrollRight: string;
  readonly dshLaunchPathLabel: string;
  readonly dshLaunchPathPlaceholder: string;
  readonly dshLaunchPathHelp: string;
  readonly dshLaunchPathReset: string;
  readonly dshAdvancedSettings: string;
  readonly dshCustomPath: string;
  readonly dshDefaultPath: string;
  readonly dshVerificationHistory: string;
  readonly dshWebProviderHint: string;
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
  readonly launchPathMismatch: string;
  readonly launchPathOpen: string;
  readonly launchPathDraft: string;
  readonly launchPathOccupied: string;
  readonly launchPathCheckFailed: string;
  readonly launchPathCleanup: string;
  readonly connectionOfficialWebsite: string;
  readonly connectionOpenHarnessWeb: string;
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
  readonly harnessVersionErrorTimeout: string;
  readonly harnessVersionErrorCommandFailed: string;
  readonly harnessVersionErrorNotInstalled: string;
  readonly harnessVersionErrorVersionUnconfirmed: string;
  readonly harnessVersionManualUpdateHint: string;
  readonly harnessVersionCopyCommand: string;
  readonly harnessVersionCommandCopied: string;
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
  readonly updateFallbackBannerLabel: string;
  readonly updateFallbackTitle: string;
  readonly updateFallbackVersionAvailable: string;
  readonly updateFallbackOpenUpdates: string;
  readonly updateFallbackDismiss: string;
  readonly updateBackgroundDownloading: string;
  readonly updateBackgroundFailedTitle: string;
  readonly updateBackgroundFailedHint: string;
  readonly updatePreferencesGroup: string;
  readonly updateBackgroundStagingTitle: string;
  readonly updateBackgroundStagingDescription: string;
  readonly updatePreferencesSaveFailed: string;
  readonly updateNpmDownloadProgress: string;
  readonly updateAndRestart: string;
  readonly updateRestartToUpdate: string;
  readonly updateConfirmRunningTitle: string;
  readonly updateConfirmRunningDetail: string;
  readonly updateConfirmAllFinishedTitle: string;
  readonly updateConfirmAllFinishedDetail: string;
  readonly updateConfirmUntitledSession: string;
  readonly updateConfirmSubagentBadge: string;
  readonly updateConfirmNotWaitableBadge: string;
  readonly updateConfirmFallbackCountRow: string;
  readonly updateConfirmBackgroundNote: string;
  readonly updateConfirmAutoResumeLabel: string;
  readonly updateConfirmAutoResumeHint: string;
  readonly updateConfirmCancel: string;
  readonly updateConfirmRestartWhenIdle: string;
  readonly updateConfirmRestartNow: string;
  readonly updateConfirmProceed: string;
  readonly updateWaitingForIdleTitle: string;
  readonly updateWaitingForIdleZeroTitle: string;
  readonly updateWaitingForIdleDetail: string;
  readonly updateWaitingForIdleDetailWithVersion: string;
  readonly updateWaitingCancel: string;
  readonly updateWaitingRestartNow: string;
  readonly updateWaitingAutoResumeOn: string;
  readonly updateRecoveryResumingTitle: string;
  readonly updateRecoveryResumedTitle: string;
  readonly updateRecoveryInterruptedTitle: string;
  readonly updateRecoveryShowDetails: string;
  readonly updateRecoveryHideDetails: string;
  readonly updateRecoveryDismiss: string;
  readonly updateRecoveryOpenSession: string;
  readonly updateRecoveryStatusPending: string;
  readonly updateRecoveryStatusResuming: string;
  readonly updateRecoveryStatusResumed: string;
  readonly updateRecoveryStatusFailed: string;
  readonly updateRecoveryStatusManual: string;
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
  readonly updateCheckTimeoutRetained: string;
  readonly updateServiceUnavailable: string;
  readonly updateReconnecting: string;
  readonly updateResultUnavailable: string;
  readonly updateRestarting: string;
  readonly updateSucceeded: string;
  readonly updateFailed: string;
  readonly updateCompletedWithWarning: string;
  readonly updateBackupCleanupDetail: string;
  readonly updateRollbackSucceeded: string;
  readonly updateRollbackFailed: string;
  readonly updateRollbackUsable: string;
  readonly updateRecoverySucceeded: string;
  readonly updateRecoveryFailed: string;
  readonly updateRestartRecovered: string;
  readonly updateWaitingForRegistry: string;
  readonly updateRetry: string;
  readonly updateRetryAutomatic: string;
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
  readonly updateResourcesGroup: string;
  readonly updateAnnouncementRowTitle: string;
  readonly updateAnnouncementRowDescription: string;
  readonly updateReleasesRowTitle: string;
  readonly updateNotesTitle: string;
  readonly updateCheckedJustNow: string;
  readonly updateCheckedMinutesAgo: string;
  readonly updateCheckedHoursAgo: string;
  readonly updateCheckedAtTime: string;
  readonly updateRefreshingBackground: string;
  readonly updateHistoryCount: string;
  readonly updateHistoryCountOne: string;
  readonly updateVersionCurrentTag: string;
  readonly updateVersionNewTag: string;
  readonly updateHistoryDegradedHint: string;
  readonly updateHistoryViewOnGitHub: string;
  readonly updateHistoryNoNotes: string;
  readonly updateHistoryLoading: string;
  readonly releaseAnnouncement: {
    readonly title: string;
    readonly acknowledge: string;
    readonly fullNotes: string;
  };
  readonly updateStarCallout: string;
  readonly githubStar: string;
  readonly githubStarred: string;
  readonly githubStarring: string;
  readonly githubStarWithGhTooltip: string;
  readonly githubStarInBrowserTooltip: string;
  readonly githubStarCardLabel: string;
  readonly githubStarCardBody: string;
  readonly githubStarCardThanks: string;
  readonly githubStarCardClose: string;
  readonly aboutDescription: string;
  readonly aboutTagline: string;
  readonly aboutParagraphs: readonly string[];
  readonly aboutOpenSource: string;
  readonly aboutSponsorButton: string;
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
  readonly aboutContributors: AboutContributorsMessages;
  readonly pageLabels: Readonly<Record<DefaultRendererSettingsPageId, string>>;
}

const ENGLISH_MESSAGES: RendererSettingsMessages = Object.freeze({
  codexEngine: codexEngineEnglish,
  credentialImports: credentialImportEnglish,
  harnessAuth: harnessAuthEnglish,
  delegation: delegationEnglish,
  desktopExtensions: desktopExtensionsEnglish,
  sponsor: sponsorEnglish,
  locale: "en",
  title: "Settings",
  close: "Close settings",
  starOnGitHub: "Star to support",
  sectionsLabel: "Settings sections",
  scrollSectionsLeft: "Show previous sections",
  scrollSectionsRight: "Show more sections",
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
    "Manage idle background sessions, worktree storage locations, local cache cleanup, and the network proxy.",
  storageWorktrees: storageWorktreesEnglish,
  networkProxy: networkProxyEnglish,
  idleReleaseTitle: "Release idle sessions",
  idleReleaseDescription:
    "Close background instances after the idle timeout; they resume on next use.",
  idleReleaseHelpLabel: "About releasing idle sessions",
  idleReleaseHelp: Object.freeze([
    "After an Agent finishes replying, its background process may continue running and using memory. Keeping more sessions open may increase resource usage.",
    "When enabled, CodexHost periodically checks sessions and closes background instances once the idle timeout is reached and no tasks or interactions are pending, reducing resource usage. Chat history is not deleted. Opening the session again or sending a message restarts the process.",
    "Even when automatic timeout release is turned off, CodexHost still enforces a per-Harness idle session limit, reclaims abandoned prewarm drafts, and retries failed releases to prevent excessive background memory growth.",
  ]),
  idleReleaseTimeout: "Idle timeout",
  idleReleaseTimeoutDescription: `${IDLE_RELEASE_TIMEOUT_MINUTES_MIN}–${IDLE_RELEASE_TIMEOUT_MINUTES_MAX} minutes.`,
  idleReleaseMinutes: "min",
  idleReleaseInvalid: `Enter a whole number from ${IDLE_RELEASE_TIMEOUT_MINUTES_MIN} to ${IDLE_RELEASE_TIMEOUT_MINUTES_MAX}.`,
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
  connectionsDescription:
    "View runtime status by Host. Select an item to inspect details or complete its setup.",
  accountsDescription: "Sign in, switch Agent accounts in place, and track real-time quotas.",
  accountConnected: "Accounts",
  accountDefaultBadge: "Current",
  accountColumnAccount: "Account",
  accountSearch: "Search accounts or Agents…",
  accountLoading: "Loading accounts…",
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
  accountCreditBalance: "Credit balance",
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
  accountCreditsPeriodDaily: "Daily limit",
  accountCreditsPeriodWeekly: "Weekly limit",
  accountCreditsPeriodMonthly: "Monthly limit",
  accountCreditsPeriodFiveHour: "5-hour",
  accountCreditsPeriodSevenDay: "7-day",
  accountCreditsPeriodUnknown: "Limit",
  accountCreditsBuild: "Build",
  accountResetCredits: "Reset cards",
  accountResetCreditsDetails: "Reset card details",
  accountResetCreditsCardExpiry: "Card {index} · expires {time}",
  accountResetCreditsUse: "Use reset card",
  accountResetCreditsDialogTitle: "Use reset card",
  accountResetCreditsDialogWarning:
    "Uses 1 reset card to reset your current Codex quota. This cannot be undone.",
  accountResetCreditsDialogAccount: "Account",
  accountResetCreditsDialogAvailable: "Available",
  accountResetCreditsDialogCancel: "Cancel",
  accountResetCreditsDialogConfirm: "Confirm use",
  accountResetCreditsDialogSubmitting: "Redeeming…",
  accountResetCreditsDialogClose: "Close",
  accountResetCreditsOutcomeReset: "Reset card used. Quota has been reset.",
  accountResetCreditsOutcomeNothingToReset: "Quota does not need a reset. No card was used.",
  accountResetCreditsOutcomeNoCredit: "No reset cards available.",
  accountResetCreditsOutcomeAlreadyRedeemed: "This reset was already redeemed.",
  accountResetCreditsErrorAuthExpired: "Codex sign-in expired. Sign in again and retry.",
  accountResetCreditsErrorForbidden: "This account is not permitted to use reset cards.",
  accountResetCreditsErrorRateLimited: "Too many requests. Try again shortly.",
  accountResetCreditsErrorTimeout: "Request timed out. Refresh quota before retrying.",
  accountResetCreditsErrorConcurrent: "A reset request is already in progress.",
  accountResetCreditsErrorCredentialsUnavailable:
    "Update Codex CLI or use ChatGPT file sign-in to redeem reset cards.",
  accountResetCreditsErrorAccountMismatch: "Codex account changed. Refresh and retry.",
  accountResetCreditsErrorUnsupported: "This Host version does not support redeeming reset cards.",
  accountResetCreditsErrorFailed: "Failed to use reset card. Try again later.",
  connectionAdapter: "Renderer adapter",
  connectionHosts: "Hosts",
  connectionLocalHost: "Local",
  connectionRemoteHost: "Remote Host",
  connectionActiveHost: "Current",
  connectionReason: "Reason",
  connectionRefresh: "Run connection diagnostics",
  connectionRefreshing: "Running diagnostics...",
  connectionViewError: "View error",
  connectionViewDetails: "View details",
  connectionGoSignIn: "Sign in",
  connectionGoConfigure: "Set up",
  connectionGoAuthorize: "Authorize",
  connectionRecheck: "Check again",
  connectionGuidanceDetailsToggle: "Diagnostic details",
  connectionCopyDetails: "Copy diagnostics",
  connectionCopied: "Copied",
  connectionCopyFailed: "Copy failed",
  connectionErrorMessage: "Error message",
  connectionNoRuntime: "The renderer request bridge is not available yet.",
  connectionStatusReady: "Ready",
  connectionStatusConnected: "Connected",
  connectionLoginRequired: "Not signed in",
  connectionLoginTitle: "Not signed in",
  connectionConfigurationRequired: "Setup required",
  connectionConfigurationTitle: "Setup required",
  connectionCredentialAccessRequired: "Access needed",
  connectionCredentialAccessTitle: "Credential access needed",
  connectionConfigurationDescription:
    "Configure a Provider and its required credentials in this Harness on the selected Host, then check the connection again.",
  connectionLoginDescription:
    "Complete login or authentication setup in this Harness on the selected Host, then check the connection again.",
  connectionCredentialAccessDescription:
    "Allow access to this Harness’s local credentials on the selected Host, then check the connection again.",
  connectionStatusChecking: "Checking",
  connectionStatusNotInstalled: "Not installed",
  connectionStatusUnavailable: "Unavailable",
  connectionStatusError: "Error",
  connectionStatusInstalling: "Installing",
  connectionStatusUpdating: "Updating",
  connectionStatusUnsupported: "Unsupported",
  connectionStatusDisabled: "Disabled",
  connectionEnablementLabel: "Enable {name}",
  connectionEnablementRestart: "Restart the Host to release the loaded Harness.",
  connectionEnablementError: "Could not save Harness enablement.",
  connectionEnablementReadOnly: "Harness enablement is read-only on this Host.",
  connectionComponent: "Component",
  connectionStatus: "Status",
  connectionHostsScrollLeft: "Show previous Hosts",
  connectionHostsScrollRight: "Show more Hosts",
  dshLaunchPathLabel: "DSH launch path",
  dshLaunchPathPlaceholder: "Desktop folder or dsh CLI",
  dshLaunchPathHelp:
    "Use an absolute path to fix detection or switch installations. Restart CodexHost to apply.",
  dshLaunchPathReset: "Reset path",
  dshAdvancedSettings: "Advanced settings",
  dshCustomPath: "Advanced settings · Custom path",
  dshDefaultPath: "Advanced settings · No override",
  dshVerificationHistory: "View verification history",
  dshWebProviderHint:
    "Desktop and Web use separate provider settings. If models are missing, configure them in Web.",
  launchPathLabel: "Installed application path",
  launchPathPlaceholder: "Installation folder, e.g. D:\\program\\WorkBuddy",
  launchPathWorkbuddyHelp:
    "This integration requires the WorkBuddy app. If it is not detected automatically, enter its installation folder. CodexHost locates the required files inside it. Restart CodexHost after saving to apply.",
  launchPathZcodePlaceholder:
    "Application path, e.g. /Applications/ZCode.app or D:\\program\\ZCode",
  launchPathZcodeHelp:
    "This integration requires the ZCode Desktop app. If it is not detected automatically, enter its application path (the .app bundle on macOS, the installation folder on Windows and Linux). CodexHost locates the required files inside it. Restart CodexHost after saving to apply.",
  launchPathSave: "Save path",
  launchPathReset: "Clear override",
  launchPathRestart: "Saved. Restart CodexHost to apply; running sessions are unchanged.",
  launchPathSaved: "This Host is using the saved override. Availability is checked separately.",
  launchPathAutomatic:
    "No saved override. Uses environment configuration, then automatic discovery.",
  launchPathSaving: "Saving…",
  launchPathLoading: "Loading launch settings…",
  launchPathLoadError:
    "Could not load launch settings. Save an installation directory or reset to automatic discovery to replace them.",
  launchPathSaveError:
    "Could not save. Enter an existing absolute installation folder on this Host and check configuration permissions.",
  launchPathMismatch:
    "This path belongs to {target}. Review it there before saving. The original path will stay here.",
  launchPathOpen: "Go to {target}",
  launchPathDraft: "Path from {source}. Review it before saving.",
  launchPathOccupied: "This engine already has a path. Its settings are unchanged.",
  launchPathCheckFailed:
    "Could not verify both paths. Nothing was saved. Reopen the engine to check again.",
  launchPathCleanup:
    "Saved. Restart CodexHost and verify the connection. Then clear the old path in {source} manually and restart again.",
  connectionOfficialWebsite: "Visit official website",
  connectionOpenHarnessWeb: "Open DeepSeek Harness Web",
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
  harnessVersionErrorTimeout: "An update command timed out.",
  harnessVersionErrorCommandFailed: "Update command failed.",
  harnessVersionErrorNotInstalled: "CLI not installed.",
  harnessVersionErrorVersionUnconfirmed: "New version could not be confirmed after update.",
  harnessVersionManualUpdateHint: "You can also update manually in your terminal:",
  harnessVersionCopyCommand: "Copy",
  harnessVersionCommandCopied: "Copied",
  harnessVersionUnsupported: "This Host or plugin does not support CLI version management.",
  harnessVersionManual: "Use the original installer to update this installation.",
  harnessVersionNote:
    "Updates the Harness CLI on the selected Host, not the CodexHost plugin. Existing sessions are not restarted; an update already started continues if you leave this page.",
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
    "Could not sync Harness order. The last confirmed order is shown; check CodexHost and retry your change.",
  connectionGroupUnavailable:
    "Harness order is read-only because this connection does not support it. The last confirmed order is kept.",
  connectionLocalHarnessUnsupported:
    "This local connection does not support CodexHost Harnesses. You can still use Codex. On Windows, if Agent environment is set to WSL, switch it to Windows in Codex Settings → General, then restart Desktop through CodexHost. To use Harnesses installed in WSL, connect to WSL through Remote SSH instead.",
  pickerMoreAgentsLabel: "More agents",
  pickerManageLink: "Manage",
  pickerHideUnusedAgentsCta: "Hide unused agents",
  enabled: "Enabled",
  disabled: "Disabled",
  openSettings: "Open CodexHost settings",
  settingsButtonTitle: "CodexHost settings",
  settingsUnavailableTitle: "CodexHost settings unavailable",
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
  updateFallbackBannerLabel: "CodexHost update available",
  updateFallbackTitle: "CodexHost update available",
  updateFallbackVersionAvailable: "CodexHost v{version} is available",
  updateFallbackOpenUpdates: "Update",
  updateFallbackDismiss: "Dismiss update notice",
  updateBackgroundDownloading: "Downloading v{version} in the background...",
  updateBackgroundFailedTitle: "New version v{version} found, but background download failed.",
  updateBackgroundFailedHint:
    "You can retry automatic update, or install manually using the command or GitHub Release link below.",
  updatePreferencesGroup: "Update preferences",
  updateBackgroundStagingTitle: "Download updates in the background",
  updateBackgroundStagingDescription:
    "When off, CodexHost still checks for updates and notifies you, but downloads the package only when you start an update.",
  updatePreferencesSaveFailed: "Could not save update preference. Please try again.",
  updateNpmDownloadProgress: "Downloading npm packages ({completed}/{total} · {percent}%)",
  updateAndRestart: "Update",
  updateRestartToUpdate: "Restart to update",
  updateConfirmRunningTitle: "Sessions are still running",
  updateConfirmRunningDetail:
    "{count} session(s) are currently running. Wait for them to finish or restart now.",
  updateConfirmAllFinishedTitle: "Ready to restart",
  updateConfirmAllFinishedDetail:
    "All running sessions have finished. You can restart to update now.",
  updateConfirmUntitledSession: "Untitled session",
  updateConfirmSubagentBadge: "Subagent",
  updateConfirmNotWaitableBadge: "Won’t wait",
  updateConfirmFallbackCountRow: "{count} active session(s) running",
  updateConfirmBackgroundNote:
    "Background terminals and long-running commands are not waited for and will stop on restart.",
  updateConfirmAutoResumeLabel:
    "Auto-resume these sessions and keep queued messages after immediate restart",
  updateConfirmAutoResumeHint: "If unchecked, queued follow-ups are kept and paused by default.",
  updateConfirmCancel: "Cancel",
  updateConfirmRestartWhenIdle: "Restart when done",
  updateConfirmRestartNow: "Restart now",
  updateConfirmProceed: "Restart now",
  updateWaitingForIdleTitle: "Waiting for {count} session(s) to finish before restarting…",
  updateWaitingForIdleZeroTitle: "All sessions finished, preparing to restart…",
  updateWaitingForIdleDetail:
    "CodexHost will install the update and restart automatically once active sessions finish.",
  updateWaitingForIdleDetailWithVersion:
    "Target v{version} · Will install and restart automatically once active sessions finish.",
  updateWaitingCancel: "Cancel waiting",
  updateWaitingRestartNow: "Restart now",
  updateWaitingAutoResumeOn: "Auto-resume enabled if restarted early",
  updateRecoveryResumingTitle: "Updated to v{version} · Auto-resuming {count} session(s)",
  updateRecoveryResumedTitle: "Updated to v{version} · Auto-resumed {count} session(s)",
  updateRecoveryInterruptedTitle:
    "Updated to v{version} · {count} session(s) interrupted on restart",
  updateRecoveryShowDetails: "Details",
  updateRecoveryHideDetails: "Hide",
  updateRecoveryDismiss: "Dismiss",
  updateRecoveryOpenSession: "Open",
  updateRecoveryStatusPending: "Queued",
  updateRecoveryStatusResuming: "Resuming",
  updateRecoveryStatusResumed: "Resumed",
  updateRecoveryStatusFailed: "Failed",
  updateRecoveryStatusManual: "Needs action",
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
  updateCheckTimeoutRetained: "Update check timed out. Showing the last known update status.",
  updateServiceUnavailable:
    "Automatic updates are unavailable right now. Download the latest version from GitHub Releases below.",
  updateReconnecting: "Waiting for the update service to reconnect...",
  updateResultUnavailable:
    "The update result could not be confirmed. Reopen Updates later to check its status.",
  updateRestarting: "Restarting to finish the update...",
  updateSucceeded: "Update installed successfully.",
  updateFailed: "Update failed.",
  updateCompletedWithWarning: "Updated to {version}, but a problem occurred during the update.",
  updateBackupCleanupDetail:
    "The previous version’s backup could not be removed and still uses disk space. You can delete the hidden .codexhost-backup-*.app folder next to codexhost.app.",
  updateRollbackSucceeded: "The previous version was restored.",
  updateRollbackFailed:
    "The previous version could not be restored. Reinstall using the instructions below.",
  updateRollbackUsable: "The previous version was restored and is available to use.",
  updateRecoverySucceeded: "Services are available again.",
  updateRecoveryFailed: "The updater could not restart services automatically.",
  updateRestartRecovered:
    "The first restart after the update did not succeed. Services were restored after an automatic retry and are available to use.",
  updateWaitingForRegistry:
    "This version is released, but your npm registry does not have it yet. Try again later.",
  updateRetry: "Retry",
  updateRetryAutomatic: "Retry automatic update",
  updateManualNpmDescription: "To update manually, quit CodexHost and run this command:",
  updateWindowsInstallerDescription:
    "To update manually, download and run the installer for this system.",
  updateManualTitle: "Manual update",
  updateManualFallbackDescription:
    "The automatic update did not complete. Run this command in a terminal instead, then quit Codex and relaunch it with CodexHost.",
  updateCopyCommand: "Copy",
  updateCommandCopied: "Copied",
  updateCopyFailed: "Copy failed",
  updateDownloadFromReleases: "Download from GitHub Releases",
  updateDownloadWindowsInstaller: "Download Windows installer",
  updateViewAnnouncement: "View release announcement",
  updateResourcesGroup: "Releases & manual install",
  updateAnnouncementRowTitle: "Release announcement",
  updateAnnouncementRowDescription: "Highlights and key changes in this release.",
  updateReleasesRowTitle: "GitHub Releases",
  updateNotesTitle: "Changelog",
  updateCheckedJustNow: "Checked just now",
  updateCheckedMinutesAgo: "Checked {minutes}m ago",
  updateCheckedHoursAgo: "Checked {hours}h ago",
  updateCheckedAtTime: "Checked {time}",
  updateRefreshingBackground: "Refreshing…",
  updateHistoryCount: "{count} releases",
  updateHistoryCountOne: "1 release",
  updateVersionCurrentTag: "Current",
  updateVersionNewTag: "New",
  updateHistoryDegradedHint: "Release history is currently unavailable; showing cached notes only.",
  updateHistoryViewOnGitHub: "View v{version} on GitHub",
  updateHistoryNoNotes: "No release notes provided for this version.",
  updateHistoryLoading: "Loading release history…",
  releaseAnnouncement: Object.freeze({
    title: "Release announcement",
    acknowledge: "Got it",
    fullNotes: "View full release notes",
  }),
  updateStarCallout: "If CodexHost has helped you, give it a star on GitHub.",
  githubStar: "Star",
  githubStarred: "Starred",
  githubStarring: "Starring…",
  githubStarWithGhTooltip:
    "Stars BytePioneer-AI/codex-host via your local GitHub CLI, without opening a browser",
  githubStarInBrowserTooltip: "Opens BytePioneer-AI/codex-host on GitHub in your browser",
  githubStarCardLabel: "Support CodexHost on GitHub",
  githubStarCardBody: "Enjoying CodexHost? A GitHub star helps more developers find it.",
  githubStarCardThanks: "Thanks for starring CodexHost!",
  githubStarCardClose: "Dismiss",
  aboutDescription: "Product overview, open-source links, and local support tools.",
  aboutTagline: "Multi-Agent workbench synced across desktop, web, and mobile",
  aboutParagraphs: Object.freeze([
    "CodexHost brings Codex, Claude Code, Antigravity, Grok, Pi, and other coding Agents together in one workspace with parallel delegation, group chats, and real-time multi-device sync.",
    "Use it out of the box as a lightweight standalone desktop, web, and mobile app, or run it alongside official Codex Desktop.",
  ]),
  aboutOpenSource: "CodexHost is an open-source project. The source code is available at:",
  aboutSponsorButton: "Sponsor",
  aboutStarCallout: "If CodexHost helps your workflow, a GitHub Star is always appreciated.",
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
  aboutContributors: Object.freeze({
    title: "Shaped by the community",
    contributorsUnit: "contributors",
    prsUnit: "PRs",
    commitsUnit: "commits",
    releasesUnit: "releases",
    searchPlaceholder: "Search @GitHub…",
    searchAriaLabel: "Search GitHub contributors",
    searchClearAriaLabel: "Clear search",
    zeroGLabel: "Zero-G",
    shakeLabel: "Shake",
    replayLabel: "Replay",
    playPauseAriaLabel: "Play or pause release timeline",
    timelineAriaLabel: "Release timeline",
    desktopHint: "Drag to fling · Hold blank space for vortex · Hover for peers",
    touchHint: "Tap badge for details · Drag badge to fling",
    mergedPrLabel: "merged PRs",
    commitsLabel: "commits",
    firstJoinedLabel: "First joined",
    cohortPeers: (count: number) => `${count} cohort peers`,
    cohortSolo: "Milestone contributor",
    desktopCardHint: "Click to open GitHub · Drag to fling",
    githubProfileButton: "GitHub profile",
    closeCardAriaLabel: "Close contributor card",
    watermarkSubtitle: (contributors: number, prs: number) =>
      `${contributors.toLocaleString()} CONTRIBUTORS · ${prs.toLocaleString()} MERGED PRS`,
    tierLabels: Object.freeze({
      core: "Core contributor",
      active: "Frequent contributor",
      regular: "Regular contributor",
      community: "Community contributor",
    }),
    legendShown: "Shown",
    legendUnshown: "Upcoming",
    legendReleaseNode: "Release",
    tooltipReleases: (count: number) => `${count} ${count === 1 ? "release" : "releases"}`,
    tooltipActivity: (count: number) => `+${count.toLocaleString()} activity`,
    tooltipNewContributors: (count: number) => `+${count} new`,
    tooltipInitPhase: "Early commits before v0.1.0",
    milestones: Object.freeze({
      init: { label: "Origin", summary: "First commit" },
      public: { label: "Public", summary: "Pi & Claude Code in Codex Desktop" },
      collab: { label: "Multi-Agent", summary: "SSH nodes & cross-Agent delegation" },
      crossPlatform: {
        label: "Cross-platform",
        summary: "Standalone Web, native desktop, Android & plugins",
      },
      groupChat: { label: "Agent Groups", summary: "Multi-Harness group chats & Roles" },
      now: { label: "Now", summary: "22+ Harnesses & full workbench" },
    }),
    rosterTitle: "Contributors roster",
    rosterSummary: (contributors: number, prs: number, firstTag: string, latestTag: string) =>
      `${contributors.toLocaleString()} contributors · ${prs.toLocaleString()} merged PRs · ${firstTag} — ${latestTag}`,
    rosterExpand: (total: number) => `Show all ${total.toLocaleString()} contributors`,
    rosterCollapse: "Show fewer",
  }),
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
  harnessAuth: harnessAuthChinese,
  delegation: delegationChinese,
  desktopExtensions: desktopExtensionsChinese,
  sponsor: sponsorChinese,
  locale: "zh-CN",
  title: "设置",
  close: "关闭设置",
  starOnGitHub: "Star 支持",
  sectionsLabel: "设置分类",
  scrollSectionsLeft: "查看前面的分类",
  scrollSectionsRight: "查看更多分类",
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
  resourcesDescription:
    "管理空闲后台会话释放策略、托管 Worktree 存储目录、本地安全缓存与网络代理。",
  storageWorktrees: storageWorktreesChinese,
  networkProxy: networkProxyChinese,
  idleReleaseTitle: "自动释放空闲会话",
  idleReleaseDescription: "空闲超时后关闭后台实例，再次使用时自动恢复。",
  idleReleaseHelpLabel: "自动释放空闲会话说明",
  idleReleaseHelp: Object.freeze([
    "Agent 回复结束后，后台进程可能仍在运行并占用内存。打开的会话越多，资源占用可能越大。",
    "开启后，CodexHost 会定期检查，在会话空闲达到设定时间、且没有任务或待处理交互时，自动关闭后台实例，减少资源占用。聊天记录不会删除，再次打开或发送消息时会重新启动该进程。",
    "关闭自动释放后，仍会保留单个 Harness 的空闲会话数量上限、废弃预热草稿回收以及关闭失败重试，避免后台进程过多占用内存。",
  ]),
  idleReleaseTimeout: "空闲超时",
  idleReleaseTimeoutDescription: `${IDLE_RELEASE_TIMEOUT_MINUTES_MIN}～${IDLE_RELEASE_TIMEOUT_MINUTES_MAX} 分钟。`,
  idleReleaseMinutes: "分钟",
  idleReleaseInvalid: `请输入 ${IDLE_RELEASE_TIMEOUT_MINUTES_MIN}～${IDLE_RELEASE_TIMEOUT_MINUTES_MAX} 之间的整数。`,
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
  connectionsDescription: "按 Host 查看运行时状态。选择一项，在右侧检查详情或完成配置。",
  accountsDescription: "管理已登录的 Agent 账号、查看实时额度并随时切换。",
  accountConnected: "账号",
  accountDefaultBadge: "当前",
  accountColumnAccount: "账号",
  accountSearch: "搜索账号或 Agent…",
  accountLoading: "正在加载账号信息…",
  accountEmpty: "尚未识别到当前身份，请在 Codex Desktop 或对应 Harness 的原生客户端登录。",
  accountNoMatches: "没有匹配的账号。",
  accountNativeManagementHint:
    "此账号来自 {harness} 的原生登录。这里只读展示身份与额度；登录、退出和切换请在其原生客户端中完成。",
  accountDefaultHint: "所有 Codex 会话当前使用此身份。",
  accountCreditsRemaining: "剩余",
  accountCreditsRemainingQuota: "剩余额度",
  accountCreditsUsedQuota: "已用额度",
  accountBalanceRemaining: "剩余余额",
  accountCreditBalance: "剩余额度",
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
  accountCreditsPeriodDaily: "日额度",
  accountCreditsPeriodWeekly: "周额度",
  accountCreditsPeriodMonthly: "月额度",
  accountCreditsPeriodFiveHour: "5 小时",
  accountCreditsPeriodSevenDay: "7 天",
  accountCreditsPeriodUnknown: "额度",
  accountCreditsBuild: "Build",
  accountResetCredits: "重置卡",
  accountResetCreditsDetails: "重置卡详情",
  accountResetCreditsCardExpiry: "第 {index} 张 · {time}到期",
  accountResetCreditsUse: "使用重置卡",
  accountResetCreditsDialogTitle: "使用重置卡",
  accountResetCreditsDialogWarning: "将消耗 1 张重置卡重置当前 Codex 额度，操作不可撤销。",
  accountResetCreditsDialogAccount: "账号",
  accountResetCreditsDialogAvailable: "可用张数",
  accountResetCreditsDialogCancel: "取消",
  accountResetCreditsDialogConfirm: "确认使用",
  accountResetCreditsDialogSubmitting: "使用中…",
  accountResetCreditsDialogClose: "关闭",
  accountResetCreditsOutcomeReset: "已使用 1 张重置卡，额度已重置。",
  accountResetCreditsOutcomeNothingToReset: "当前额度无需重置，未消耗重置卡。",
  accountResetCreditsOutcomeNoCredit: "当前没有可用的重置卡。",
  accountResetCreditsOutcomeAlreadyRedeemed: "该次重置已处理，未重复扣卡。",
  accountResetCreditsErrorAuthExpired: "Codex 登录已过期，请重新登录 Codex 后重试。",
  accountResetCreditsErrorForbidden: "当前账号无权限使用重置卡。",
  accountResetCreditsErrorRateLimited: "请求过于频繁，请稍后再试。",
  accountResetCreditsErrorTimeout: "请求超时，请刷新额度确认后再试。",
  accountResetCreditsErrorConcurrent: "重置操作正在处理中，请稍候。",
  accountResetCreditsErrorCredentialsUnavailable:
    "请升级 Codex CLI 或使用 ChatGPT 文件登录以支持使用重置卡。",
  accountResetCreditsErrorAccountMismatch: "当前 Codex 账号已变更，请刷新后重试。",
  accountResetCreditsErrorUnsupported: "当前 Host 版本不支持使用重置卡。",
  accountResetCreditsErrorFailed: "使用重置卡失败，请稍后重试。",
  connectionAdapter: "Renderer 适配器",
  connectionHosts: "Host 列表",
  connectionLocalHost: "本地",
  connectionRemoteHost: "远程 Host",
  connectionActiveHost: "当前",
  connectionReason: "原因",
  connectionRefresh: "重新诊断连接",
  connectionRefreshing: "正在诊断...",
  connectionViewError: "查看错误",
  connectionViewDetails: "查看详情",
  connectionGoSignIn: "去登录",
  connectionGoConfigure: "去配置",
  connectionGoAuthorize: "去授权",
  connectionRecheck: "重新检测",
  connectionGuidanceDetailsToggle: "诊断详情",
  connectionCopyDetails: "复制诊断信息",
  connectionCopied: "已复制",
  connectionCopyFailed: "复制失败",
  connectionErrorMessage: "错误信息",
  connectionNoRuntime: "Renderer 请求桥尚未可用。",
  connectionStatusReady: "正常",
  connectionStatusConnected: "已连接",
  connectionLoginRequired: "未登录",
  connectionLoginTitle: "尚未登录",
  connectionConfigurationRequired: "待配置",
  connectionConfigurationTitle: "尚未完成配置",
  connectionCredentialAccessRequired: "待授权",
  connectionCredentialAccessTitle: "需要授权访问凭证",
  connectionConfigurationDescription:
    "请在所选 Host 上配置该 Harness 的 Provider 及所需认证信息，然后重新检测连接。",
  connectionLoginDescription: "请在所选 Host 上完成该 Harness 的登录或认证配置，然后重新检测连接。",
  connectionCredentialAccessDescription:
    "请在所选 Host 上授权访问该 Harness 的本地凭证，然后点击「重新检测」。",
  connectionStatusChecking: "检查中",
  connectionStatusNotInstalled: "未安装",
  connectionStatusUnavailable: "不可用",
  connectionStatusError: "错误",
  connectionStatusInstalling: "安装中",
  connectionStatusUpdating: "更新中",
  connectionStatusUnsupported: "不支持",
  connectionStatusDisabled: "已禁用",
  connectionEnablementLabel: "启用 {name}",
  connectionEnablementRestart: "重启主机后释放已加载的 Harness。",
  connectionEnablementError: "无法保存 Harness 启用设置。",
  connectionEnablementReadOnly: "此主机的 Harness 启用设置为只读。",
  connectionComponent: "组件",
  connectionStatus: "状态",
  connectionHostsScrollLeft: "查看前面的 Host",
  connectionHostsScrollRight: "查看更多 Host",
  dshLaunchPathLabel: "DSH 启动路径",
  dshLaunchPathPlaceholder: "桌面端安装目录或 dsh 命令的绝对路径",
  dshLaunchPathHelp: "自动发现失败或切换安装版本时填写。修改后重启 CodexHost 生效。",
  dshLaunchPathReset: "恢复默认路径",
  dshAdvancedSettings: "高级设置",
  dshCustomPath: "高级设置 · 自定义路径",
  dshDefaultPath: "高级设置 · 未指定路径",
  dshVerificationHistory: "查看完整验证记录",
  dshWebProviderHint: "桌面端与 Web 的模型服务配置相互独立。缺少模型时，请在 Web 中配置。",
  launchPathLabel: "应用安装路径",
  launchPathPlaceholder: "填写安装目录，例如 D:\\program\\WorkBuddy",
  launchPathWorkbuddyHelp:
    "此接入依赖 WorkBuddy 应用。若未自动识别，请填写应用安装目录，CodexHost 会自动定位所需文件。保存后重启 CodexHost 生效。",
  launchPathZcodePlaceholder: "填写应用路径，例如 /Applications/ZCode.app 或 D:\\program\\ZCode",
  launchPathZcodeHelp:
    "此接入依赖 ZCode Desktop 应用。若未自动识别，请填写应用路径（macOS 为 .app，Windows 和 Linux 为安装目录），CodexHost 会自动定位所需文件。保存后重启 CodexHost 生效。",
  launchPathSave: "保存路径",
  launchPathReset: "清除自定义路径",
  launchPathRestart: "已保存，重启 CodexHost 后生效；当前运行中的会话不受影响。",
  launchPathSaved: "此 Host 正在使用已保存的路径；是否可用仍以连接检测结果为准。",
  launchPathAutomatic: "未设置自定义路径，使用环境变量配置或自动发现。",
  launchPathSaving: "正在保存…",
  launchPathLoading: "正在读取启动设置…",
  launchPathLoadError: "无法读取启动设置。保存安装目录或恢复自动发现即可替换。",
  launchPathSaveError: "保存失败。请填写此 Host 上实际存在的安装目录绝对路径，并确认配置目录可写。",
  launchPathMismatch: "此路径属于 {target}。前往核对后再保存，这里的路径会保留。",
  launchPathOpen: "前往 {target}",
  launchPathDraft: "已从 {source} 预填路径，请核对后保存。",
  launchPathOccupied: "此引擎已有自定义路径，已保留原设置。",
  launchPathCheckFailed: "无法确认两边的路径，未保存。请重新打开引擎检查。",
  launchPathCleanup:
    "已保存。重启 CodexHost 并确认连接正常后，再手动清除 {source} 的旧路径并再次重启。",
  connectionOfficialWebsite: "访问官网",
  connectionOpenHarnessWeb: "打开 DeepSeek Harness Web",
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
  harnessVersionErrorTimeout: "更新相关命令执行超时。",
  harnessVersionErrorCommandFailed: "更新命令执行失败。",
  harnessVersionErrorNotInstalled: "未检测到已安装的 CLI。",
  harnessVersionErrorVersionUnconfirmed: "更新后未检测到新版本，请检查本机安装。",
  harnessVersionManualUpdateHint: "也可以在终端手动运行以下命令更新：",
  harnessVersionCopyCommand: "复制",
  harnessVersionCommandCopied: "已复制",
  harnessVersionUnsupported: "当前 Host 或插件不支持 CLI 版本管理。",
  harnessVersionManual: "请使用原安装方式更新此 Harness。",
  harnessVersionNote:
    "更新的是所选 Host 上的 Harness CLI，不是 CodexHost 插件。已有会话不会重启；离开页面后已开始的更新仍会继续。",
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
    "Harness 排序同步失败，当前显示上次确认的顺序。请确认 CodexHost 正常运行后重试修改。",
  connectionGroupUnavailable: "此连接不支持修改 Harness 排序，已保留上次确认的顺序。",
  connectionLocalHarnessUnsupported:
    "此本地连接不支持 CodexHost Harness，仍可使用原生 Codex。在 Windows 上，如果 Agent environment 设为 WSL，请在 Codex「设置 → 常规」中切换到 Windows，再通过 CodexHost 重启 Desktop。若要使用安装在 WSL 内的 Harness，请改用 Remote SSH 连接 WSL。",
  pickerMoreAgentsLabel: "更多 Agent",
  pickerManageLink: "管理",
  pickerHideUnusedAgentsCta: "收起不常用的 Agent",
  enabled: "已开启",
  disabled: "已关闭",
  openSettings: "打开 CodexHost 设置",
  settingsButtonTitle: "CodexHost 设置",
  settingsUnavailableTitle: "CodexHost 设置不可用",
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
  updateFallbackBannerLabel: "CodexHost 更新提示",
  updateFallbackTitle: "CodexHost 有新版本",
  updateFallbackVersionAvailable: "有新版本 v{version}",
  updateFallbackOpenUpdates: "查看更新",
  updateFallbackDismiss: "关闭更新提示",
  updateBackgroundDownloading: "正在后台下载 v{version}...",
  updateBackgroundFailedTitle: "已发现新版本 v{version}，后台自动下载失败",
  updateBackgroundFailedHint:
    "你可以点击重试，或直接使用下方的手动更新命令与 GitHub Release 下载链接安装。",
  updatePreferencesGroup: "更新偏好",
  updateBackgroundStagingTitle: "后台自动预下载更新",
  updateBackgroundStagingDescription:
    "关闭后仍会自动检查更新并提醒，仅在你手动点击更新时再下载安装包。",
  updatePreferencesSaveFailed: "无法保存更新偏好，请重试。",
  updateNpmDownloadProgress: "正在下载 npm 安装包（{completed}/{total} · {percent}%）",
  updateAndRestart: "更新",
  updateRestartToUpdate: "重启以更新",
  updateConfirmRunningTitle: "有会话正在运行",
  updateConfirmRunningDetail: "当前有 {count} 个会话正在运行，可等待完成后重启，或立即更新。",
  updateConfirmAllFinishedTitle: "可以立即重启更新",
  updateConfirmAllFinishedDetail: "所有运行中会话已完成，现在可以直接重启以应用更新。",
  updateConfirmUntitledSession: "未命名会话",
  updateConfirmSubagentBadge: "子会话",
  updateConfirmNotWaitableBadge: "不可等待",
  updateConfirmFallbackCountRow: "当前有 {count} 个会话正在运行",
  updateConfirmBackgroundNote: "后台终端与常驻命令不会等待，重启时会停止。",
  updateConfirmAutoResumeLabel: "立即重启后自动续跑上述会话，并保留排队消息",
  updateConfirmAutoResumeHint: "取消勾选时，排队中的追问将保留并默认暂停。",
  updateConfirmCancel: "取消",
  updateConfirmRestartWhenIdle: "完成后重启",
  updateConfirmRestartNow: "立即重启",
  updateConfirmProceed: "立即重启",
  updateWaitingForIdleTitle: "等待 {count} 个会话完成后自动重启…",
  updateWaitingForIdleZeroTitle: "会话已完成，正在准备重启更新…",
  updateWaitingForIdleDetail: "活跃会话全部结束后，将自动安装更新并重启。",
  updateWaitingForIdleDetailWithVersion: "目标版本 v{version} · 活跃会话结束后自动安装并重启。",
  updateWaitingCancel: "取消等待",
  updateWaitingRestartNow: "立即重启",
  updateWaitingAutoResumeOn: "若提前立即重启，将自动续跑上述会话",
  updateRecoveryResumingTitle: "已更新至 v{version}，正在后台自动续跑 {count} 个会话",
  updateRecoveryResumedTitle: "已更新至 v{version}，已自动续跑 {count} 个会话",
  updateRecoveryInterruptedTitle: "已更新至 v{version}，有 {count} 个会话在重启时中断",
  updateRecoveryShowDetails: "查看会话",
  updateRecoveryHideDetails: "收起",
  updateRecoveryDismiss: "关闭",
  updateRecoveryOpenSession: "打开",
  updateRecoveryStatusPending: "等待续跑",
  updateRecoveryStatusResuming: "续跑中",
  updateRecoveryStatusResumed: "已续跑",
  updateRecoveryStatusFailed: "续跑失败",
  updateRecoveryStatusManual: "待继续",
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
  updateCheckTimeoutRetained: "本次检查更新超时，当前仍保留上次获取的更新状态。",
  updateServiceUnavailable: "暂时无法自动更新，请通过下方 GitHub Releases 手动下载最新版本。",
  updateReconnecting: "正在等待更新服务重新连接...",
  updateResultUnavailable: "暂时无法确认更新结果，请稍后重新打开更新页面查看。",
  updateRestarting: "正在重启以完成更新...",
  updateSucceeded: "更新安装成功。",
  updateFailed: "更新失败。",
  updateCompletedWithWarning: "已更新至 {version}，但更新过程中出现问题。",
  updateBackupCleanupDetail:
    "旧版本备份未能自动删除，仍占用磁盘空间。可手动删除 codexhost.app 同目录下隐藏的 .codexhost-backup-*.app 文件夹。",
  updateRollbackSucceeded: "已回滚到更新前的版本。",
  updateRollbackFailed: "未能回滚到更新前的版本，请按下方说明重新安装。",
  updateRollbackUsable: "已回滚到更新前的版本，可继续使用。",
  updateRecoverySucceeded: "服务已恢复，可继续使用。",
  updateRecoveryFailed: "更新程序未能自动重启服务。",
  updateRestartRecovered: "更新后首次重启未成功，自动重试后服务已恢复，可继续使用。",
  updateWaitingForRegistry: "新版本已发布，你使用的 npm 源还没有同步，同步后即可更新，请稍后再试。",
  updateRetry: "重试",
  updateRetryAutomatic: "重试自动更新",
  updateManualNpmDescription:
    "如需手动更新，请在终端运行以下命令。更新完成后，请退出 Codex 并通过 CodexHost 重新启动。",
  updateWindowsInstallerDescription: "如需手动更新，请下载并运行适用于当前系统的安装包。",
  updateManualTitle: "手动更新",
  updateManualFallbackDescription:
    "自动更新未能完成，请改用下列命令在终端手动更新。完成后请退出 Codex 并通过 CodexHost 重新启动。",
  updateCopyCommand: "复制",
  updateCommandCopied: "已复制",
  updateCopyFailed: "复制失败",
  updateDownloadFromReleases: "前往 GitHub Releases 下载",
  updateDownloadWindowsInstaller: "下载 Windows 安装包",
  updateViewAnnouncement: "查看本版公告",
  updateResourcesGroup: "发布与获取",
  updateAnnouncementRowTitle: "本版更新公告",
  updateAnnouncementRowDescription: "查看当前版本的重点更新与亮点。",
  updateReleasesRowTitle: "GitHub Releases",
  updateNotesTitle: "更新日志",
  updateCheckedJustNow: "上次检查：刚刚",
  updateCheckedMinutesAgo: "上次检查：{minutes} 分钟前",
  updateCheckedHoursAgo: "上次检查：{hours} 小时前",
  updateCheckedAtTime: "上次检查：{time}",
  updateRefreshingBackground: "后台刷新中…",
  updateHistoryCount: "{count} 个版本",
  updateHistoryCountOne: "1 个版本",
  updateVersionCurrentTag: "当前版本",
  updateVersionNewTag: "新版本",
  updateHistoryDegradedHint: "历史版本列表暂不可用，仅展示当前已缓存的版本说明。",
  updateHistoryViewOnGitHub: "在 GitHub 查看 v{version}",
  updateHistoryNoNotes: "该版本暂无详细更新说明。",
  updateHistoryLoading: "正在加载版本历史…",
  releaseAnnouncement: Object.freeze({
    title: "更新公告",
    acknowledge: "我知道了",
    fullNotes: "查看完整更新说明",
  }),
  updateStarCallout: "如果 CodexHost 帮到了你，请在 GitHub 点个 Star。",
  githubStar: "Star",
  githubStarred: "已 Star",
  githubStarring: "正在 Star…",
  githubStarWithGhTooltip: "通过本机 GitHub CLI 直接点 Star，不打开浏览器",
  githubStarInBrowserTooltip: "在浏览器中打开 GitHub 上的 BytePioneer-AI/codex-host",
  githubStarCardLabel: "在 GitHub 支持 CodexHost",
  githubStarCardBody: "CodexHost 用着顺手吗？点个 Star 支持一下开源吧。",
  githubStarCardThanks: "感谢你的 Star 支持！",
  githubStarCardClose: "关闭",
  aboutDescription: "了解 CodexHost 的产品定位、开源仓库与本机工具入口。",
  aboutTagline: "多 Agent 协作工作台，桌面、Web 与手机实时同步",
  aboutParagraphs: Object.freeze([
    "CodexHost 将 Codex、Claude Code、Antigravity、Grok、Pi 等多个编码 Agent 汇聚到统一工作台，支持跨 Agent 并行委派、群聊协作与多端实时同步。",
    "既可作为轻量独立桌面端与 Web/移动端开箱即用，也支持在官方 Codex Desktop 中原生增强使用。",
  ]),
  aboutOpenSource: "CodexHost 是一个免费开源项目，开源地址：",
  aboutSponsorButton: "赞助",
  aboutStarCallout: "如果这个项目对你有帮助，欢迎去 GitHub 点一个 Star。",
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
  aboutContributors: Object.freeze({
    title: "由社区共同塑造",
    contributorsUnit: "位贡献者",
    prsUnit: "个 PR",
    commitsUnit: "次提交",
    releasesUnit: "版本",
    searchPlaceholder: "搜索 @GitHub…",
    searchAriaLabel: "搜索 GitHub 贡献者",
    searchClearAriaLabel: "清除搜索",
    zeroGLabel: "失重",
    shakeLabel: "摇一摇",
    replayLabel: "重演",
    playPauseAriaLabel: "播放或暂停版本时间轴",
    timelineAriaLabel: "版本演进时间轴",
    desktopHint: "拖拽甩飞 · 长按空白吸聚释放 · 悬停看同期伙伴",
    touchHint: "轻点头像看详情 · 拖住头像可甩飞",
    mergedPrLabel: "合并 PR",
    commitsLabel: "次提交",
    firstJoinedLabel: "首次参与",
    cohortPeers: (count: number) => `同期伙伴 ${count} 人`,
    cohortSolo: "独立里程碑加入",
    desktopCardHint: "点击访问 GitHub · 拖拽可甩飞",
    githubProfileButton: "GitHub 主页",
    closeCardAriaLabel: "关闭详情卡",
    watermarkSubtitle: (contributors: number, prs: number) =>
      `${contributors.toLocaleString()} CONTRIBUTORS · ${prs.toLocaleString()} MERGED PRS`,
    tierLabels: Object.freeze({
      core: "核心贡献者",
      active: "高频贡献者",
      regular: "常规贡献者",
      community: "社区贡献者",
    }),
    legendShown: "已展示",
    legendUnshown: "未展示",
    legendReleaseNode: "发版节点",
    tooltipReleases: (count: number) => `${count} 个版本`,
    tooltipActivity: (count: number) => `+${count.toLocaleString()} 项变更`,
    tooltipNewContributors: (count: number) => `+${count} 位新成员`,
    tooltipInitPhase: "首个正式版前的早期开发",
    milestones: Object.freeze({
      init: { label: "启程", summary: "提交第一行代码" },
      public: { label: "公开", summary: "首个正式版 · Pi & Claude Code 接入" },
      collab: { label: "多 Agent 协作", summary: "SSH 远端节点与跨 Agent 委派" },
      crossPlatform: {
        label: "跨端",
        summary: "独立 Web、原生桌面、Android 与插件平台",
      },
      groupChat: { label: "Agent 群聊", summary: "多 Harness 群聊与角色体系" },
      now: { label: "此刻", summary: "22+ 外部 Harness 与完整工作台" },
    }),
    rosterTitle: "共创者名录",
    rosterSummary: (contributors: number, prs: number, firstTag: string, latestTag: string) =>
      `${contributors.toLocaleString()} 位贡献者 · ${prs.toLocaleString()} 个已合并 PR · 跨越 ${firstTag} — ${latestTag}`,
    rosterExpand: (total: number) => `展开全部 ${total.toLocaleString()} 位贡献者`,
    rosterCollapse: "收起完整名录",
  }),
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

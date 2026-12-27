import Foundation

enum L10n {
    static func string(_ key: String) -> String {
        NSLocalizedString(key, tableName: nil, bundle: .main, value: key, comment: "")
    }

    static func format(_ key: String, _ arguments: CVarArg...) -> String {
        let template = string(key)
        return String(format: template, locale: .autoupdatingCurrent, arguments: arguments)
    }

    enum Common {
        static var cancel: String { L10n.string("common.cancel") }
        static var delete: String { L10n.string("common.delete") }
        static var done: String { L10n.string("common.done") }
        static var ok: String { L10n.string("common.ok") }
        static var openSettings: String { L10n.string("common.open_settings") }
        static var rename: String { L10n.string("common.rename") }
        static var retry: String { L10n.string("common.retry") }
        static var save: String { L10n.string("common.save") }
    }

    enum Transport {
        static var https: String { L10n.string("transport.https") }
        static var relayHttps: String { L10n.string("transport.relay_https") }
        static var localHttp: String { L10n.string("transport.local_http") }
        static var publicHttp: String { L10n.string("transport.public_http") }
    }

    enum HostList {
        static var emptyTitle: String { L10n.string("host_list.empty.title") }
        static var emptyDescription: String { L10n.string("host_list.empty.description") }
        static var emptySignedInTitle: String { L10n.string("host_list.empty_signed_in.title") }
        static var emptySignedInDescription: String { L10n.string("host_list.empty_signed_in.description") }
        static var addComputer: String { L10n.string("host_list.add_computer") }
        static var addComputerManualFallback: String { L10n.string("host_list.add_computer_manual_fallback") }
        static var sectionAccountComputers: String { L10n.string("host_list.section.account") }
        static var sectionLocalComputers: String { L10n.string("host_list.section.local") }
        static var notifications: String { L10n.string("host_list.notifications") }
        static var moreActions: String { L10n.string("host_list.more_actions") }
        static var renameTitle: String { L10n.string("host_list.rename.title") }
        static var renamePlaceholder: String { L10n.string("host_list.rename.placeholder") }
        static var deleteFallbackName: String { L10n.string("host_list.delete.fallback_name") }
        static var deleteConfirmAction: String { L10n.string("host_list.delete.confirm_action") }
        static var deleteConfirmMessage: String { L10n.string("host_list.delete.confirm_message") }
        static var deleteFailedTitle: String { L10n.string("host_list.delete.failed_title") }
        static var deleteFailedMessage: String { L10n.string("host_list.delete.failed_message") }

        static func deleteConfirmTitle(name: String) -> String {
            L10n.format("host_list.delete.confirm_title", name)
        }
    }

    enum Onboarding {
        static var back: String { L10n.string("onboarding.back") }
        static var skip: String { L10n.string("onboarding.skip") }
        static var welcome: String { L10n.string("onboarding.welcome") }
        static var summary: String { L10n.string("onboarding.summary") }
        static var agents: String { L10n.string("onboarding.agents") }
        static var noAccount: String { L10n.string("onboarding.no_account") }
        static var relay: String { L10n.string("onboarding.relay") }
        static var local: String { L10n.string("onboarding.local") }
        static var start: String { L10n.string("onboarding.start") }
        static var connect: String { L10n.string("onboarding.connect") }
        static var accountTitle: String { L10n.string("onboarding.account_title") }
        static var accountDetail: String { L10n.string("onboarding.account_detail") }
        static var continueWithoutAccount: String { L10n.string("onboarding.continue_without_account") }
        static var qrTitle: String { L10n.string("onboarding.qr_title") }
        static var qrDetail: String { L10n.string("onboarding.qr_detail") }
        static var alertsTitle: String { L10n.string("onboarding.alerts_title") }
        static var alertsDetail: String { L10n.string("onboarding.alerts_detail") }
        static var enable: String { L10n.string("onboarding.enable") }
        static var enabled: String { L10n.string("onboarding.enabled") }
        static var settings: String { L10n.string("onboarding.settings") }
        static var permissionsTitle: String { L10n.string("onboarding.permissions_title") }
        static var permissionsDetail: String { L10n.string("onboarding.permissions_detail") }
        static var scan: String { L10n.string("onboarding.scan") }
        static var manual: String { L10n.string("onboarding.manual") }
        static var guide: String { L10n.string("onboarding.guide") }

        static func step(_ number: Int) -> String {
            L10n.format("onboarding.step", number)
        }
    }

    enum Pair {
        static var title: String { L10n.string("pair.title") }
        static var modePickerLabel: String { L10n.string("pair.mode.picker_label") }
        static var modeScan: String { L10n.string("pair.mode.scan") }
        static var modeManual: String { L10n.string("pair.mode.manual") }
        static var scanHint: String { L10n.string("pair.scan.hint") }
        static var privacyHidden: String { L10n.string("pair.privacy.hidden") }
        static var sectionConnection: String { L10n.string("pair.section.connection") }
        static var fieldAddress: String { L10n.string("pair.field.address") }
        static var fieldToken: String { L10n.string("pair.field.token") }
        static var fieldName: String { L10n.string("pair.field.name") }
        static var sectionPreview: String { L10n.string("pair.section.preview") }
        static var previewOrigin: String { L10n.string("pair.preview.origin") }
        static var previewRelay: String { L10n.string("pair.preview.relay") }
        static var previewTransport: String { L10n.string("pair.preview.transport") }
        static var publicHttpWarning: String { L10n.string("pair.warning.public_http") }
        static var saveAndConnect: String { L10n.string("pair.action.save_connect") }
        static var invalidQrError: String { L10n.string("pair.error.invalid_qr") }
        static var invalidLinkError: String { L10n.string("pair.error.invalid_link") }
    }

    enum QrScanner {
        static var requestingAccess: String { L10n.string("qr.requesting_access") }
        static var accessNeededTitle: String { L10n.string("qr.access_needed.title") }
        static var accessNeededDescription: String { L10n.string("qr.access_needed.description") }
        static var unavailableTitle: String { L10n.string("qr.unavailable.title") }
        static var unavailableMessage: String { L10n.string("qr.unavailable.message") }
    }

    enum Switcher {
        static var title: String { L10n.string("switcher.title") }
        static var sectionComputers: String { L10n.string("switcher.section.computers") }
        static var activeBadge: String { L10n.string("switcher.active_badge") }
        static var statusConnected: String { L10n.string("switcher.status.connected") }
        static var statusConnecting: String { L10n.string("switcher.status.connecting") }
        static var statusError: String { L10n.string("switcher.status.error") }
        static var addComputer: String { L10n.string("switcher.add_computer") }
        static var allComputers: String { L10n.string("switcher.all_computers") }
    }

    enum Notifications {
        static var title: String { L10n.string("notifications.title") }
        static var deniedTitle: String { L10n.string("notifications.denied.title") }
        static var deniedDescription: String { L10n.string("notifications.denied.description") }
        static var openSystemSettings: String { L10n.string("notifications.open_system_settings") }
        static var allowTaskNotifications: String { L10n.string("notifications.allow_task_notifications") }
        static var apnsFooter: String { L10n.string("notifications.apns_footer") }
        static var sectionAlertContent: String { L10n.string("notifications.section.alert_content") }
        static var toggleNeedsAttention: String { L10n.string("notifications.toggle.needs_attention") }
        static var toggleTaskFinished: String { L10n.string("notifications.toggle.task_finished") }
        static var sectionPrivacy: String { L10n.string("notifications.section.privacy") }
        static var toggleHideTitles: String { L10n.string("notifications.toggle.hide_titles") }
        static var privacyFooter: String { L10n.string("notifications.privacy_footer") }
        static var sectionLiveActivities: String { L10n.string("notifications.section.live_activities") }
        static var toggleLiveActivities: String { L10n.string("notifications.toggle.live_activities") }
        static var liveActivitiesDisabled: String { L10n.string("notifications.live_activities_disabled") }
        static var sectionSystemAndTest: String { L10n.string("notifications.section.system_and_test") }
        static var statusAwaitingToken: String { L10n.string("notifications.status.awaiting_token") }
        static var rowBannersSoundsBadges: String { L10n.string("notifications.row.banners_sounds_badges") }
        static var actionSendTest: String { L10n.string("notifications.action.send_test") }
        static var openSessionHint: String { L10n.string("notifications.test.open_session_hint") }
        static var testSent: String { L10n.string("notifications.test.sent") }
        static var testAwaitingToken: String { L10n.string("notifications.test.awaiting_token") }
        static var testErrorNoActiveHost: String { L10n.string("notifications.test.error.no_active_host") }
        static var testErrorDisabled: String { L10n.string("notifications.test.error.disabled") }
        static var testErrorTimeout: String { L10n.string("notifications.test.error.timeout") }
        static var testErrorGatewayAddressBlocked: String { L10n.string("notifications.test.error.gateway_address_blocked") }
        static var testErrorGeneric: String { L10n.string("notifications.test.error.generic") }

        static func statusApnsError(_ reason: String) -> String {
            L10n.format("notifications.status.apns_error", reason)
        }

        static func statusSyncError(_ reason: String) -> String {
            L10n.format("notifications.status.sync_error", reason)
        }

        static func statusDiagnostics(_ details: String) -> String {
            L10n.format("notifications.status.diagnostics", details)
        }

        static func testErrorWithReason(_ reason: String) -> String {
            L10n.format("notifications.test.error.with_reason", reason)
        }

        static var unmatchedHostTitle: String { L10n.string("notifications.unmatched_host.title") }
        static var unmatchedHostGenericMessage: String {
            L10n.string("notifications.unmatched_host.message_generic")
        }

        static func unmatchedHostNamedMessage(_ name: String) -> String {
            L10n.format("notifications.unmatched_host.message_named", name)
        }

        static func unmatchedHostIdMessage(_ hostId: String) -> String {
            L10n.format("notifications.unmatched_host.message_id", hostId)
        }
    }

    enum Session {
        static var switchComputer: String { L10n.string("session.switch_computer") }
        static var pairAgain: String { L10n.string("session.pair_again") }
        static var reconnecting: String { L10n.string("session.reconnecting") }
        static var offlineTitle: String { L10n.string("session.offline.title") }
        static var offlineMessage: String { L10n.string("session.offline.message") }
        static var offlineShort: String { L10n.string("session.offline.short") }
        static var notFoundTitle: String { L10n.string("session.error.not_found_title") }
        static var notFoundMessage: String { L10n.string("session.error.not_found_message") }
        static var invalidOrigin: String { L10n.string("session.error.invalid_origin") }
        static var invalidRelay: String { L10n.string("session.error.invalid_relay") }
        static var boundaryInit: String { L10n.string("session.error.boundary_init") }
        static var cookieStore: String { L10n.string("session.error.cookie_store") }
        static var rateLimited: String { L10n.string("session.error.rate_limited") }
        static var hostUnreachable: String { L10n.string("session.error.host_unreachable") }
        static var hostRejected: String { L10n.string("session.error.host_rejected") }
        static var destinationUrl: String { L10n.string("session.error.destination_url") }
        static var tooManyRequests: String { L10n.string("session.error.too_many_requests") }
        static var loadFailed: String { L10n.string("session.error.load_failed") }
        static var authRepeated: String { L10n.string("session.error.auth_repeated") }
        static var processTerminated: String { L10n.string("session.error.process_terminated") }
        static var downloadFailedTitle: String { L10n.string("session.download.failed_title") }
        static var downloadFailedMessage: String { L10n.string("session.download.failed_message") }
        static var revokedTitle: String { L10n.string("session.revoked.title") }
        static var revokedMessage: String { L10n.string("session.revoked.message") }
    }

    enum HeaderChrome {
        static var openSidebar: String { L10n.string("header_chrome.open_sidebar") }
        static var newSession: String { L10n.string("header_chrome.new_session") }
        static var openRightSidebar: String { L10n.string("header_chrome.open_right_sidebar") }
    }

    enum Keychain {
        static var encodingFailure: String { L10n.string("keychain.error.encoding") }

        static func failure(_ status: OSStatus) -> String {
            L10n.format("keychain.error.failure", Int32(status))
        }
    }

    enum Account {
        static var signIn: String { L10n.string("account.sign_in") }
        static var signInCodexHost: String { L10n.string("account.sign_in_codexhost") }
        static var manageTitle: String { L10n.string("account.manage_title") }
        static var loginTitle: String { L10n.string("account.login.title") }
        static var loginStarting: String { L10n.string("account.login.starting") }
        static var loginSubtitle: String { L10n.string("account.login.subtitle") }
        static var loginVerifyTitle: String { L10n.string("account.login.verify_title") }
        static var loginVerifyDescription: String { L10n.string("account.login.verify_description") }
        static var loginCodeLabel: String { L10n.string("account.login.code_label") }
        static var copyCode: String { L10n.string("account.login.copy_code") }
        static var codeCopied: String { L10n.string("account.login.code_copied") }
        static var loginWaitingBrowser: String { L10n.string("account.login.waiting_browser") }
        static var reopenBrowser: String { L10n.string("account.login.reopen_browser") }
        static var loginApproved: String { L10n.string("account.login.approved") }
        static var loginFailedTitle: String { L10n.string("account.login.failed_title") }
        static var sectionProviders: String { L10n.string("account.section.providers") }
        static var providerConnected: String { L10n.string("account.provider.connected") }
        static var manageInBrowser: String { L10n.string("account.action.manage_in_browser") }
        static var refreshDevices: String { L10n.string("account.action.refresh_devices") }
        static var signOut: String { L10n.string("account.action.sign_out") }
        static var signOutFooter: String { L10n.string("account.sign_out.footer") }
        static var signOutConfirmTitle: String { L10n.string("account.sign_out.confirm_title") }
        static var signOutConfirmMessage: String { L10n.string("account.sign_out.confirm_message") }
        static var loadingDevices: String { L10n.string("account.devices.loading") }
        static var reachabilityRelay: String { L10n.string("account.devices.reachability_relay") }
        static var reachabilityLan: String { L10n.string("account.devices.reachability_lan") }
        static var badgePaired: String { L10n.string("account.devices.badge_paired") }
        static var badgeRemoteOff: String { L10n.string("account.devices.badge_remote_off") }
        static var badgeUpdateRequired: String { L10n.string("account.devices.badge_update_required") }
        static var badgeNoEndpoint: String { L10n.string("account.devices.badge_no_endpoint") }
        static var pairingEstablishing: String { L10n.string("account.pairing.establishing") }
        static var notShareableTitle: String { L10n.string("account.not_shareable.title") }
        static var unavailableTitle: String { L10n.string("account.unavailable.title") }
        static var errorLoginExpired: String { L10n.string("account.error.login_expired") }
        static var errorLoginDenied: String { L10n.string("account.error.login_denied") }
        static var errorInvalidResponse: String { L10n.string("account.error.invalid_response") }
        static var errorSessionExpired: String { L10n.string("account.error.session_expired") }
        static var errorNetwork: String { L10n.string("account.error.network") }
        static var errorPairRejected: String { L10n.string("account.error.pair_rejected") }
        static var errorPairFailed: String { L10n.string("account.error.pair_failed") }
        static var errorPairCrypto: String { L10n.string("account.error.pair_crypto") }

        static func notShareableMessage(name: String) -> String {
            L10n.format("account.not_shareable.message", name)
        }

        static func errorHostUnreachable(name: String) -> String {
            L10n.format("account.error.host_unreachable", name)
        }

        static func errorHostSignatureInvalid(name: String) -> String {
            L10n.format("account.error.host_signature_invalid", name)
        }

        static func errorHostKeyMissing(name: String) -> String {
            L10n.format("account.error.host_key_missing", name)
        }

        static func errorMissingEndpoint(name: String) -> String {
            L10n.format("account.error.missing_endpoint", name)
        }
    }

    enum LiveActivity {
        static var fallbackActive: String { L10n.string("live_activity.fallback.active") }
        static var fallbackCompleted: String { L10n.string("live_activity.fallback.completed") }
        static var fallbackError: String { L10n.string("live_activity.fallback.error") }
        static var fallbackNeedsYou: String { L10n.string("live_activity.fallback.needs_you") }
        static var fallbackRunning: String { L10n.string("live_activity.fallback.running") }
        static var redactedTitleCompleted: String { L10n.string("live_activity.redacted.title.completed") }
        static var redactedTitleError: String { L10n.string("live_activity.redacted.title.error") }
        static var redactedTitleNeedsYou: String { L10n.string("live_activity.redacted.title.needs_you") }
        static var redactedTitleRunning: String { L10n.string("live_activity.redacted.title.running") }

        static func redactedSubtitleNeedsYouMany(_ count: Int) -> String {
            L10n.format("live_activity.redacted.subtitle.needs_you_many", count)
        }

        static func redactedSubtitleNeedsYouOne(hostName: String) -> String {
            L10n.format("live_activity.redacted.subtitle.needs_you_one", hostName)
        }

        static func redactedSubtitleRunningMany(_ count: Int) -> String {
            L10n.format("live_activity.redacted.subtitle.running_many", count)
        }

        static func redactedSubtitleRunningOne(hostName: String) -> String {
            L10n.format("live_activity.redacted.subtitle.running_one", hostName)
        }

        static func redactedSubtitleCompleted(hostName: String) -> String {
            L10n.format("live_activity.redacted.subtitle.completed", hostName)
        }

        static func redactedSubtitleError(hostName: String) -> String {
            L10n.format("live_activity.redacted.subtitle.error", hostName)
        }
    }
}

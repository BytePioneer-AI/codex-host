import type { ImportLocaleKey } from "./locales.ts";

/** Existing i18n keys plus dedicated search-keyword key indexed for Remote Access. */
export const CONNECT_DEVICES_KEYWORD_KEYS: readonly ImportLocaleKey[] = [
  "remoteAccess",
  "discovery.remoteHosts",
  "computerSwitcher.relaySaved",
  "connectDevices.pageDescription",
  "connectDevices.tabPeers",
  "connectDevices.tabShare",
  "connectDevices.mobile.title",
  "connectDevices.qrLabel",
  "connectDevices.relay.title",
  "connectDevices.selfRelay.title",
  "connectDevices.tokenTitle",
  "connectDevices.remote.tunnelTitle",
  "remotePeers.title",
  "settings.searchKeywords.connectDevices",
];

/** English fallback search keywords for the Remote Access (`codexhost-connect-devices`) settings section. */
export const CONNECT_DEVICES_ENGLISH_KEYWORDS: readonly string[] = [
  "remote",
  "remote access",
  "connect",
  "device",
  "devices",
  "mobile",
  "phone",
  "ios",
  "android",
  "qr",
  "qrcode",
  "lan",
  "wifi",
  "tailscale",
  "https",
  "funnel",
  "relay",
  "tunnel",
  "proxy",
  "reverse proxy",
  "ssh",
  "host",
  "token",
  "pair",
  "pairing",
];

/** Existing i18n keys plus dedicated search-keyword key indexed for Account & Sync. */
export const ACCOUNT_SYNC_KEYWORD_KEYS: readonly ImportLocaleKey[] = [
  "accountSync.pageDescription",
  "accountSync.cloudServicesGroup",
  "accountSync.syncGroup",
  "accountSync.domainRoles",
  "accountSync.storageTitle",
  "accountSync.signIn",
  "accountSync.signOut",
  "accountSync.deleteTitle",
  "account.devices.title",
  "account.devices.description",
  "settings.searchKeywords.accountSync",
];

/** English fallback search keywords for the Account & Sync (`codexhost-account-sync`) settings section. */
export const ACCOUNT_SYNC_ENGLISH_KEYWORDS: readonly string[] = [
  "account",
  "sync",
  "cloud",
  "cloud sync",
  "login",
  "sign in",
  "sign out",
  "profile",
  "device",
  "devices",
  "mesh",
  "backup",
  "roles",
  "storage",
];

export interface HostSettingsPageSpec {
  readonly pageId: string;
  readonly label: ImportLocaleKey;
  readonly order: number;
  readonly group: string;
  readonly icon: string;
  readonly hasUpdateBadge?: boolean;
  readonly keywordKeys: readonly ImportLocaleKey[];
  readonly englishKeywords: readonly string[];
}

/** Console settings pages shown in Web settings, grouped and ordered with dedicated icons and i18n search keywords. */
export const HOST_SETTINGS_PAGE_SPECS: readonly HostSettingsPageSpec[] = [
  {
    pageId: "connections",
    label: "settings.connections",
    order: 10,
    group: "agents",
    icon: "agents",
    keywordKeys: [
      "discovery.agents",
      "discovery.selectModel",
      "settings.searchKeywords.connections",
    ],
    englishKeywords: [
      "agent",
      "agents",
      "harness",
      "engine",
      "cli",
      "codex",
      "claude",
      "gemini",
      "deepseek",
      "opencode",
      "model",
      "provider",
      "proxy",
      "http_proxy",
      "env",
      "environment",
      "permission",
      "permissions",
      "sandbox",
      "approval",
      "launch",
      "install",
      "path",
      "executable",
      "connection",
    ],
  },
  {
    pageId: "delegation",
    label: "settings.delegation",
    order: 11,
    group: "agents",
    icon: "delegation",
    keywordKeys: [
      "discovery.agents",
      "discovery.defaultThinking",
      "discovery.selectModel",
      "settings.searchKeywords.delegation",
    ],
    englishKeywords: [
      "delegation",
      "delegate",
      "multi-agent",
      "subagent",
      "collaboration",
      "model",
      "thinking",
      "reasoning",
      "effort",
      "fast",
      "handoff",
      "routing",
    ],
  },
  {
    pageId: "accounts",
    label: "settings.accounts",
    order: 12,
    group: "agents",
    icon: "accounts",
    keywordKeys: [
      "opsStrip.popoverTitle",
      "opsStrip.balance",
      "usage.quota",
      "usage.resetCredits.short",
      "settings.searchKeywords.accounts",
    ],
    englishKeywords: [
      "account",
      "accounts",
      "quota",
      "limit",
      "rate limit",
      "credit",
      "credits",
      "billing",
      "plan",
      "subscription",
      "login",
      "auth",
      "oauth",
      "api key",
      "token",
      "credential",
      "provider",
      "permission",
    ],
  },
  {
    pageId: "usage-statistics",
    label: "settings.usage",
    order: 13,
    group: "agents",
    icon: "usage",
    keywordKeys: [
      "usage.details",
      "usage.cost",
      "usage.quota",
      "usage.tokens.total",
      "usage.group.plan",
      "settings.searchKeywords.usage",
    ],
    englishKeywords: [
      "usage",
      "statistics",
      "stats",
      "token",
      "tokens",
      "cost",
      "spend",
      "quota",
      "chart",
      "analytics",
      "billing",
      "model",
    ],
  },
  {
    pageId: "resources",
    label: "settings.resources",
    order: 14,
    group: "agents",
    icon: "resources",
    keywordKeys: ["createWorkspace.title", "settings.searchKeywords.resources"],
    englishKeywords: [
      "resource",
      "resources",
      "memory",
      "ram",
      "idle",
      "release",
      "background",
      "process",
      "worktree",
      "worktrees",
      "workspace",
      "storage",
      "disk",
      "cache",
      "clean",
      "cleanup",
      "session",
      "codex",
      "codex_home",
      "isolate",
      "isolation",
      "isolated",
      "data directory",
    ],
  },
  {
    pageId: "updates",
    label: "settings.updates",
    order: 30,
    group: "system",
    icon: "updates",
    hasUpdateBadge: true,
    keywordKeys: [
      "opsStrip.cliSectionTitle",
      "opsStrip.cliRefresh",
      "settings.searchKeywords.updates",
    ],
    englishKeywords: [
      "update",
      "updates",
      "upgrade",
      "version",
      "changelog",
      "release",
      "release notes",
      "channel",
      "preview",
      "beta",
      "download",
      "install",
      "restart",
    ],
  },
  {
    pageId: "about",
    label: "settings.about",
    order: 31,
    group: "system",
    icon: "about",
    keywordKeys: ["settings.searchKeywords.about"],
    englishKeywords: [
      "about",
      "version",
      "info",
      "github",
      "open source",
      "license",
      "contributors",
      "docs",
      "documentation",
      "issue",
      "feedback",
      "help",
      "console",
    ],
  },
  {
    pageId: "sponsor",
    label: "settings.sponsor",
    order: 32,
    group: "system",
    icon: "sponsor",
    keywordKeys: ["settings.searchKeywords.sponsor"],
    englishKeywords: ["sponsor", "donate", "donation", "support", "tip", "coffee", "funding"],
  },
];

function splitKeywordString(raw: string): readonly string[] {
  return raw
    .split(/[,，、;；\n]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function buildLocalizedKeywords(
  translate: (key: ImportLocaleKey) => string,
  keys: readonly ImportLocaleKey[],
  englishFallback: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const keywords: string[] = [];
  const push = (value: string) => {
    const trimmed = value.trim();
    if (trimmed === "") return;
    const folded = trimmed.toLowerCase();
    if (seen.has(folded)) return;
    seen.add(folded);
    keywords.push(trimmed);
  };
  for (const key of keys) {
    const translated = translate(key);
    if (!translated || translated === key) continue;
    for (const part of splitKeywordString(translated)) {
      push(part);
    }
  }
  for (const fallback of englishFallback) {
    push(fallback);
  }
  return keywords;
}

/** Resolve active-locale plus English-fallback keywords for Remote Access (`codexhost-connect-devices`). */
export function buildConnectDevicesSectionKeywords(
  translate: (key: ImportLocaleKey) => string,
): readonly string[] {
  return buildLocalizedKeywords(
    translate,
    CONNECT_DEVICES_KEYWORD_KEYS,
    CONNECT_DEVICES_ENGLISH_KEYWORDS,
  );
}

/** Resolve active-locale plus English-fallback keywords for Account & Sync (`codexhost-account-sync`). */
export function buildAccountSyncSectionKeywords(
  translate: (key: ImportLocaleKey) => string,
): readonly string[] {
  return buildLocalizedKeywords(
    translate,
    ACCOUNT_SYNC_KEYWORD_KEYS,
    ACCOUNT_SYNC_ENGLISH_KEYWORDS,
  );
}

/** Resolve active-locale plus English-fallback keywords for a console-backed Host settings page. */
export function buildHostSettingsPageKeywords(
  spec: HostSettingsPageSpec,
  translate: (key: ImportLocaleKey) => string,
): readonly string[] {
  return buildLocalizedKeywords(translate, spec.keywordKeys, spec.englishKeywords);
}

// SPDX-License-Identifier: LGPL-3.0-only

export { GrokBotAdapter, type GrokBotAdapterOptions } from "./adapter.js";
export {
  GROK_BOT_HARNESS_ID,
  GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
  GROK_BOT_PKCE_METHOD_ID,
  GROK_BOT_SECRET_METHOD_ID,
  GrokBotAuthManager,
  type GrokActiveCredential,
  type GrokActiveSlotSummary,
  type GrokBotAuthOptions,
  type GrokSlotCredentialPayload,
  type GrokSlotQuotaUpdate,
} from "./auth.js";
export {
  DEFAULT_KEYCHAIN_TIMEOUT_MS,
  GROK_BOT_DESKTOP_LOCAL_STATE_FILE,
  GROK_BOT_DESKTOP_SECRETS_FILE,
  MACOS_KEYCHAIN_SERVICES,
  decodePersistedCiphertext,
  decryptElectronSafeStorageV10,
  decryptWindowsElectronSafeStorageV10,
  defaultDesktopAppDataDir,
  discoverLocalDesktopCredential,
  tryDiscoverLocalDesktopCredential,
  type LocalDesktopCredential,
  type LocalDesktopDiscoveryFailureReason,
  type LocalDesktopDiscoveryOptions,
  type LocalDesktopDiscoveryResult,
  type SafeStoragePasswordReader,
  type WindowsDpapiBytesDecryptor,
} from "./local-desktop-auth.js";
export {
  GROK_LOGIN_BASE,
  REFRESH_MARGIN_MS,
  SAND_CLIENT_ID,
  buildGrokLoginUrl,
  createGrokPkce,
  decodeJwtPayload,
  exchangeGrokUserApiKey,
  extractAccountHandleFromJwt,
  parseGrokCredentialInput,
  parseSandTokens,
  parseWorkosCookieOrToken,
  refreshGrokToken,
  tokenExpiresAtMs,
  type GrokPkceChallenge,
  type GrokRefreshResult,
  type GrokSandTokens,
} from "./auth-tokens.js";
export {
  GROK_AUTO_REVIEW_RESOLUTION,
  GROK_CONNECTOR_GRANT_RESOLUTION,
  GROK_LOCAL_TOOL_RESOLUTION,
  GROK_VIRTUAL_CARD_RESOLUTION,
  dispatchApprovalResponse,
  dispatchQuestionResponse,
  toHostApprovalInteraction,
  toHostQuestionInteraction,
} from "./approvals.js";
export {
  GROK_API_BASE,
  GROK_SAND_BOX_NAMESPACE,
  GROK_SAND_CLIENT_VERSION,
  GROK_SERVICE,
  buildGrokConnectHeaders,
  createCursorChecksum,
  createGrokMachineId,
  obfuscateTimestampBytes,
  sandUserAgent,
  sendableDeviceTimeZone,
} from "./checksum.js";
export {
  DEFAULT_DASHBOARD_TIMEOUT_MS,
  GROK_DASHBOARD_SERVICE,
  GrokConnectClient,
  MAX_WATCH_FRAME_BYTES,
  encodeConnectEnvelope,
  extractGrokAgents,
  type GrokAgentSummary,
  type GrokConnectClientOptions,
  type GrokUnaryOptions,
  type GrokWatchCursor,
} from "./connect-client.js";
export {
  DEFAULT_QUOTA_COOLDOWN_MS,
  GrokBotQuotaController,
  mapGrokBotUsageToAccountSnapshot,
  type GrokBotQuotaControllerOptions,
  type GrokBotUsageMappingInput,
} from "./quota.js";
export {
  GrokConnectError,
  isGrokAuthError,
  isGrokProtocolStaleError,
  makeHarnessError,
  sanitizeGrokDiagnostic,
  toHarnessError,
} from "./errors.js";
export {
  GROK_BOT_SESSION_CAPABILITIES,
  GrokBotSession,
  type GrokBotSessionOptions,
} from "./session.js";
export {
  compareGrokEntries,
  decodeTranscriptBody,
  decodeTranscriptToTurns,
  grokSeq,
  parseGrokTranscriptEntry,
  parseTranscriptPage,
  type GrokApprovalKind,
  type GrokPendingApproval,
  type GrokPendingQuestion,
  type ParsedGrokTranscriptEntry,
} from "./transcript-decoder.js";
export {
  GrokWatchManager,
  type GrokWatchEvent,
  type GrokWatchManagerOptions,
  type GrokWatchSubscriber,
} from "./watch-manager.js";

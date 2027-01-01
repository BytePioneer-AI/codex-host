// SPDX-License-Identifier: LGPL-3.0-only

export { OpenAiDotsAdapter, type OpenAiDotsAdapterOptions } from "./adapter.js";
export {
  CodexReadOnlyAuthProvider,
  parseCodexReadOnlyAuth,
  resolveCodexAuthPath,
  type CodexReadOnlyAuthOptions,
  type OpenAiDotsCredential,
  type ParsedCodexAuthResult,
} from "./auth.js";
export {
  CalpicoClient,
  MAX_CALPICO_ROOM_MESSAGES_LIMIT,
  clampRoomMessagesLimit,
  isCalpicoAssistantMessage,
  normalizeCalpicoDot,
  normalizeCalpicoRoomMessage,
  type CalpicoClientOptions,
  type CalpicoDot,
  type CalpicoRoomMessage,
  type CalpicoRoomMessagePage,
} from "./calpico-client.js";
export {
  OPENAI_DOTS_DEFAULT_MODEL_ID,
  OPENAI_DOTS_DEFAULT_MODEL_LABEL,
  OPENAI_DOTS_DEFAULT_MODEL_REF,
  OPENAI_DOTS_MODEL_CATALOG,
  formatRoomSessionId,
  parseDotsRoomSessionId,
  type ParsedDotsRoomSession,
} from "./catalog.js";
export {
  CelsiusClient,
  DEFAULT_CELSIUS_PING_INTERVAL_MS,
  DEFAULT_CELSIUS_RECONNECT_MAX_MS,
  DEFAULT_CELSIUS_RECONNECT_MIN_MS,
  extractCelsiusRoomEvents,
  type CelsiusClientOptions,
  type CelsiusRoomEvent,
} from "./celsius-client.js";
export {
  OPENAI_DOTS_HARNESS_ID,
  OpenAiDotsError,
  isDotsAuthError,
  makeHarnessError,
  sanitizeDotsDiagnostic,
  toHarnessError,
  type OpenAiDotsErrorCode,
  type OpenAiDotsErrorOptions,
} from "./errors.js";
export {
  DEFAULT_DOTS_QUOTA_TIMEOUT_MS,
  DEFAULT_DOTS_QUOTA_TTL_MS,
  OpenAiDotsQuotaController,
  parseWhamUsageToAccountSnapshot,
  type OpenAiDotsQuotaOptions,
} from "./quota.js";
export {
  DEFAULT_ROOM_CANCEL_GRACE_MS,
  DEFAULT_ROOM_DEGRADED_POLL_MS,
  DEFAULT_ROOM_SETTLE_DELAY_MS,
  DEFAULT_ROOM_WS_POLL_MS,
  DEFAULT_ROOM_WS_SILENT_THRESHOLD_MS,
  ROOM_DOTS_SESSION_CAPABILITIES,
  RoomDotsSession,
  projectRoomMessagesToSnapshot,
  type RoomDotsSessionOptions,
} from "./room-session.js";
export {
  DEFAULT_CHATGPT_ORIGIN,
  DOTS_ORIGINATOR,
  buildDotsHeaders,
  buildDotsUserAgent,
  createWebSocketProxyAgent,
  dotsHttpRequest,
  isCloudflareChallengeResponse,
  isProxyBypassed,
  parseRetryAfterMs,
  resolveProxyUrl,
  type DotsFetch,
  type DotsHttpRequestInput,
  type DotsHttpResponse,
} from "./transport.js";

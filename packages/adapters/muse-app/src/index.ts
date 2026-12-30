// SPDX-License-Identifier: LGPL-3.0-or-later

export { MuseAppAdapter, type MuseAppAdapterOptions } from "./adapter.js";
export {
  MUSE_APP_HARNESS_ID,
  MUSE_BROWSER_METHOD_ID,
  MUSE_COOKIE_METHOD_ID,
  MUSE_IMPORT_LOCAL_BROWSER_METHOD_ID,
  MuseAuthCapability,
  detectLocalChromiumExecutable,
  parseMuseCookieInput,
  type MuseAuthOptions,
  type MuseBrowserLoginSession,
  type MuseSlotCredential,
} from "./auth.js";
export {
  decryptMacChromiumCookie,
  discoverLocalBrowserCookies,
  iterLocalBrowserCookieCandidates,
  type ChromiumCookieTarget,
  type DiscoveredBrowserCookies,
  type LocalBrowserDiscoveryOptions,
} from "./local-browser-cookies.js";
export {
  buildMuseApprovalDecideParams,
  extractPendingMuseApprovals,
  mapApprovalToHostInteraction,
  normalizeMuseApproval,
  type MappedMuseApproval,
  type MuseApprovalDecision,
  type MuseApprovalOption,
  type MuseApprovalRecord,
} from "./approvals.js";
export {
  DEFAULT_MUSE_ORIGIN,
  MuseControlPlane,
  type MuseControlPlaneOptions,
  type MuseFetch,
  type MuseGatewayCredentials,
  type MuseSessionProfile,
  type MuseVmLease,
} from "./control-plane.js";
export {
  MuseProtocolError,
  MuseRiskGuard,
  detectMuseRiskSignal,
  sanitizeMuseDiagnostic,
  toHarnessError,
  type MuseProtocolErrorCode,
  type MuseRiskLevel,
} from "./errors.js";
export {
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_NOISE_URL,
  MUSE_METHODS,
  MuseNativeGateway,
  RECONNECT_MAX_DELAY_MS,
  RECONNECT_MIN_DELAY_MS,
  computeReconnectDelayMs,
  type GatewayPhase,
  type MuseBinaryResponse,
  type MuseGatewayOptions,
  type MuseMethodSpec,
  type MuseSubscriptionHandle,
} from "./gateway.js";
export {
  CipherState,
  NoiseXXInitiator,
  NoiseXXResponder,
  buildMuseHandshakeMsg1Payload,
  isOwnerRvChallenge,
  type CipherStateOptions,
  type NoiseStaticKeyPair,
  type NoiseXXOptions,
} from "./noise.js";
export {
  MAX_NOISE_CHUNK,
  MAX_NOISE_CHUNKS,
  NoiseChunkAssembler,
  NoisePayloadTooLargeError,
  NoiseTransport,
  PbWriter,
  SERVICE,
  decodeServiceRequestPayload,
  encodeServiceBodyChunkFrames,
  encodeServiceResetFrames,
  encodeServiceResponseFrames,
  pbDecode,
  pbGet,
  splitAndEncryptPayload,
  utf8,
  type DecodedClientFrame,
  type InboundNoiseFrame,
  type NoiseHttpRequest,
  type PbField,
  type ServiceName,
} from "./protobuf.js";
export {
  MUSE_SESSION_CAPABILITIES,
  MuseAppSession,
  type MuseAppSessionOptions,
} from "./session.js";

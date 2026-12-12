import { packageMetadata as harnessAdapter } from "@codexhost/harness-adapter";
import { WORKSPACE_CONTRACT_VERSION } from "@codexhost/shared-contracts";

export {
  AntigravityAdapter,
  AntigravitySession,
  antigravitySessionCapabilities,
  normalizeAntigravityError,
} from "./antigravity-adapter.js";
export type { AntigravityAdapterOptions } from "./antigravity-adapter.js";
export {
  ANTIGRAVITY_AUTH_METHODS,
  ANTIGRAVITY_OAUTH_METHOD_ID,
  AntigravityAuthController,
  extractGoogleOAuthUrl,
} from "./antigravity-auth.js";
export type {
  AntigravityAuthControllerOptions,
  AntigravityAuthDependencies,
} from "./antigravity-auth.js";
export {
  ANTIGRAVITY_ENV_OVERRIDE_VARS,
  ANTIGRAVITY_KEYRING_ACCOUNT,
  ANTIGRAVITY_KEYRING_SERVICE,
  ANTIGRAVITY_SLOT_KEYCHAIN_PREFIX,
  ANTIGRAVITY_UNIFIED_KEYRING_ACCOUNT,
  AntigravityAuthStorage,
  AntigravityCredentialCorruptedError,
  AntigravityKeyringError,
  GO_KEYRING_BASE64_PREFIX,
  GO_KEYRING_ENCODED_PREFIX,
  antigravityFallbackTokenFilePath,
  antigravitySlotKeychainService,
  antigravityUnifiedFallbackTokenFilePath,
  antigravityUnifiedSessionMarkerPath,
  buildAntigravitySecurityUpsertCommand,
  decodeAntigravityKeyringPayload,
  decodeJwtEmail,
  detectActiveExternalAntigravityWriters,
  detectAntigravityEnvOverrides,
  encodeGoKeyringBase64,
  extractAntigravityEmail,
  extractAntigravityRefreshToken,
} from "./antigravity-auth-storage.js";
export type {
  ActiveExternalWalWriter,
  AntigravityAuthStorageDependencies,
  AntigravityOAuthTokenPayload,
  AntigravityProcessRunner,
} from "./antigravity-auth-storage.js";
export { AntigravityAcpTransport } from "./acp-transport.js";
export { AntigravityTransportError, ANTIGRAVITY_MIN_ACP_VERSION } from "./acp-types.js";
export type { AntigravityAcpTransportLike, AntigravityAcpTransportOptions } from "./acp-types.js";
export { resolveAntigravityExecutable } from "./command.js";
export {
  parseAntigravityModels,
  parseAntigravityAcpModelCatalog,
  readAcpEffectiveModelState,
} from "./model-catalog.js";
export { ANTIGRAVITY_PERMISSION_MODE_CATALOG } from "./permission-modes.js";
export {
  fetchAntigravityQuota,
  parseAntigravityUsageCommand,
  projectAntigravityQuota,
  readAntigravityUsageCommand,
} from "./quota.js";
export type {
  AntigravityCommandRunner,
  AntigravityQuotaBucket,
  AntigravityQuotaReading,
  AntigravityQuotaSnapshot,
} from "./quota.js";
export {
  ANTIGRAVITY_COMMAND_CATALOG,
  findAntigravityCommandDescriptor,
  parseAndFormatAntigravityCommand,
} from "./slash-commands.js";
export const packageMetadata = {
  name: "@codexhost/adapter-antigravity",
  contractVersion: WORKSPACE_CONTRACT_VERSION,
  adapterContract: harnessAdapter.name,
} as const;

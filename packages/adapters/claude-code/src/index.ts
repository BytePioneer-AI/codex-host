import { packageMetadata as harnessAdapter } from "@codexhost/harness-adapter";
import { WORKSPACE_CONTRACT_VERSION } from "@codexhost/shared-contracts";

export { ClaudeCodeAdapter } from "./claude-code-adapter.js";
export type { ClaudeCodeAdapterOptions } from "./claude-code-adapter.js";
export type { ClaudeTranscriptSource } from "./claude-transcript.js";
export {
  CLAUDE_API_KEY_METHOD_ID,
  CLAUDE_AUTH_METHODS,
  CLAUDE_OAUTH_METHOD_ID,
  ClaudeAuthController,
  extractClaudeAuthorizeUrl,
} from "./claude-auth.js";
export type { ClaudeAuthControllerOptions, ClaudeAuthDependencies } from "./claude-auth.js";
export {
  CLAUDE_DEFAULT_KEYCHAIN_ACCOUNT,
  CLAUDE_KEYCHAIN_SERVICE_PREFIX,
  CLAUDE_SLOT_KEYCHAIN_PREFIX,
  ClaudeAuthStorage,
  ClaudeCredentialCorruptedError,
  ClaudeKeychainError,
  buildSecurityInteractiveUpsertCommand,
  decodeKeychainJsonPayload,
  encodeSingleLineJsonHex,
  resolveClaudeConfigDir,
  resolveClaudeCredentialsFilePath,
  resolveClaudeKeychainAccount,
  resolveClaudeKeychainService,
  resolveClaudeProfilePath,
  slotKeychainServiceName,
} from "./claude-auth-storage.js";
export type {
  ClaudeAuthStorageDependencies,
  ClaudeLiveOAuthState,
  ClaudeOAuthAccountProfile,
  ClaudeOAuthCredentials,
  ClaudeSecurityRunner,
  ClaudeSlotPayload,
} from "./claude-auth-storage.js";

export const packageMetadata = {
  name: "@codexhost/adapter-claude-code",
  contractVersion: WORKSPACE_CONTRACT_VERSION,
  adapterContract: harnessAdapter.name,
} as const;

/**
 * Upstream `codex app-server` registers itself for OpenAI Remote Control when it starts, using
 * the installation identity it reads from its `CODEX_HOME`. CodexHost's own loopback app-server
 * runs against the same home as the official ChatGPT/Codex desktop app, so both processes claim
 * one server id and the backend rejects the later registrant with HTTP 409 ("Remote app server
 * already online"). The desktop app's toggle then flips itself back off.
 *
 * Upstream exposes that registration as a per-launch switch: `codex` reads
 * `CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED=1` and starts its transport in
 * `RemoteControlStartupMode::DisabledEphemeral`. That mode never writes the persisted
 * `remote_control_enabled` preference, so the official app's own enrollment is left untouched.
 * `features.remote_control` is not an alternative: upstream marks that key `Stage::Removed` and
 * ignores it. `requirements.allow_remote_control` is the durable switch, but only an
 * MDM/system-level requirements layer can set it, which is not something a per-launch child
 * process may declare for itself.
 */
export const OFFICIAL_REMOTE_CONTROL_DISABLED_ENV =
  "CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED";

export interface OfficialRemoteControlScope {
  /** The resolved `CODEX_HOME` the managed app-server will run against. */
  codexHome: string;
  /** The home the official desktop app uses when no separate profile is configured. */
  sharedCodexHome: string;
  /**
   * CodexHost owns Remote Control for this launch and must keep upstream registration: the
   * Windows Remote Control feature pairs through this very app-server.
   */
  remoteControlBridge?: boolean;
  /** The official Desktop is attached to this managed app-server and owns its registration. */
  desktopAttached?: boolean;
}

/**
 * Only a standalone shared-home launch needs the switch. For an attached Desktop or a Remote
 * Control bridge, this backend is the intended registrant. A separate `CODEX_HOME` already
 * gives the managed app-server its own installation identity.
 *
 * Paths are compared as given: the caller canonicalizes both through the same helper, and this
 * predicate stays a pure function of its input.
 */
export function needsOfficialRemoteControlDisabled(scope: OfficialRemoteControlScope): boolean {
  if (scope.remoteControlBridge || scope.desktopAttached) return false;
  const shared = scope.sharedCodexHome;
  if (!shared) return false;
  return scope.codexHome === shared;
}

/**
 * Returns the environment for the managed app-server process. Callers pass the result to `spawn`,
 * so the input is never mutated and the switch is never written into a saved startup record.
 */
export function officialAppServerEnvironment(
  environment: NodeJS.ProcessEnv,
  scope: OfficialRemoteControlScope,
): NodeJS.ProcessEnv {
  if (!needsOfficialRemoteControlDisabled(scope)) return environment;
  return { ...environment, [OFFICIAL_REMOTE_CONTROL_DISABLED_ENV]: "1" };
}

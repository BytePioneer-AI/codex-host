const KEYS = [
  "CODEXHOST_RUNTIME_ENDPOINT",
  "CODEXHOST_RUNTIME_TOKEN",
  "CODEXHOST_THREAD_ID",
  "CODEXHOST_CLI_PATH",
] as const;

/** Consume DSH's trusted per-execution shellEnv overlay without using local-cli identity. */
export function deepSeekDelegationEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (
    environment.CODEXHOST_RUNTIME_TOKEN ||
    environment.DSH_SHELL !== "1" ||
    !environment.DSH_SESSION_ID ||
    KEYS.some((key) => !environment[`DSH_${key}`])
  ) {
    return environment;
  }
  return {
    ...environment,
    ...Object.fromEntries(KEYS.map((key) => [key, environment[`DSH_${key}`]])),
  };
}

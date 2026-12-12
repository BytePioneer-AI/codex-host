import os from "node:os";
import path from "node:path";

/**
 * Resolves Pi's agent configuration directory from the provided environment.
 * Always evaluated dynamically (never cached at module load time) with `.trim()`,
 * `USERPROFILE` fallback, and leading `~` expansion.
 */
export function resolvePiAgentDir(environment: NodeJS.ProcessEnv = process.env): string {
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir();
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  if (!configured) {
    return path.join(home, ".pi", "agent");
  }
  if (configured === "~") {
    return path.resolve(home);
  }
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return path.resolve(home, configured.slice(2));
  }
  return path.resolve(configured);
}

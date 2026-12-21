/** Default-port bind conflict fallback and actionable diagnostics (Windows WinNAT EACCES, etc.). */
import { isBindConflictError } from "./hot-swap-listener.ts";

export const DEFAULT_WEB_PORT = 4400;
/**
 * Deterministic fallback ports tried when the default port (4400) hits EACCES or EADDRINUSE
 * without an explicit user-configured port, ending with 0 (OS ephemeral port).
 */
export const DEFAULT_FALLBACK_WEB_PORTS = [
  14400, 14401, 14402, 14403, 14404, 24400, 34400, 0,
] as const;

export interface PortListenerLike {
  listen(port: number, host: string): Promise<{ host: string; port: number }>;
}

export interface ListenWithPortFallbackOptions {
  readonly port: number;
  readonly host: string;
  readonly explicitPort: boolean;
  readonly fallbackPorts?: readonly number[];
}

export interface ListenWithPortFallbackResult {
  readonly host: string;
  readonly port: number;
  readonly fallbackFrom?: {
    readonly port: number;
    readonly code: string;
  };
}

export async function listenWithPortFallback(
  listener: PortListenerLike,
  options: ListenWithPortFallbackOptions,
): Promise<ListenWithPortFallbackResult> {
  try {
    return await listener.listen(options.port, options.host);
  } catch (primaryError) {
    if (options.explicitPort || !isBindConflictError(primaryError)) {
      throw primaryError;
    }
    const candidates = options.fallbackPorts ?? DEFAULT_FALLBACK_WEB_PORTS;
    for (const candidate of candidates) {
      if (candidate === options.port) continue;
      try {
        const bound = await listener.listen(candidate, options.host);
        return {
          host: bound.host,
          port: bound.port,
          fallbackFrom: {
            port: options.port,
            code: primaryError.code ?? "EACCES",
          },
        };
      } catch (candidateError) {
        if (!isBindConflictError(candidateError)) {
          throw candidateError;
        }
      }
    }
    throw primaryError;
  }
}

export type WebListenMode = "background" | "foreground";

export function formatWebListenError(
  error: unknown,
  options: {
    readonly port: number;
    readonly host: string;
    readonly mode: WebListenMode;
    readonly serviceConfigPath?: string;
    readonly platform?: NodeJS.Platform;
  },
): string {
  const errno = error as NodeJS.ErrnoException;
  const code = errno?.code;
  const platform = options.platform ?? process.platform;
  const configHint =
    options.mode === "background" && options.serviceConfigPath
      ? `in ${options.serviceConfigPath}`
      : "via --port or CODEXHOST_WEB_PORT";
  if (code === "EADDRINUSE") {
    return `Web port ${String(options.port)} is in use; use --port to select another port`;
  }
  if (code === "EACCES") {
    if (platform === "win32") {
      return (
        `Web port ${String(options.port)} on ${options.host} could not be bound ` +
        `(EACCES: permission denied). On Windows, Hyper-V / WSL2 / Docker Desktop (WinNAT) ` +
        `may reserve this TCP port range — check with ` +
        `"netsh interface ipv4 show excludedportrange protocol=tcp" or set another port ` +
        `(e.g. 14400) ${configHint}.`
      );
    }
    return (
      `Web port ${String(options.port)} on ${options.host} could not be bound ` +
      `(EACCES: permission denied); choose another port ${configHint}.`
    );
  }
  return errno instanceof Error ? errno.message : String(error);
}

export function formatPortFallbackNotice(options: {
  readonly requestedPort: number;
  readonly boundPort: number;
  readonly host: string;
  readonly code: string;
  readonly mode: WebListenMode;
  readonly serviceConfigPath?: string;
  readonly platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const reason =
    options.code === "EACCES" && platform === "win32"
      ? "EACCES, often reserved by Windows Hyper-V/WSL2/WinNAT"
      : options.code;
  const pinHint =
    options.mode === "background" && options.serviceConfigPath
      ? `set {"port": ${String(options.boundPort)}} in ${options.serviceConfigPath}`
      : `pass --port ${String(options.boundPort)} or set CODEXHOST_WEB_PORT=${String(options.boundPort)}`;
  return (
    `Web default port ${String(options.requestedPort)} on ${options.host} is unavailable ` +
    `(${reason}); fell back to port ${String(options.boundPort)}. ` +
    `To pin a port, ${pinHint}.`
  );
}

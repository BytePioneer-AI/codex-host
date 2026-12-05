const LOCAL_ACCESS_RETRY_BASE_MS = 1_000;
const LOCAL_ACCESS_RETRY_MAX_MS = 30_000;
/**
 * Automatic probes per round, including the first immediate probe.
 * A transient result arms another timer only while the count is below this cap,
 * so one round schedules at most four retries. After the fifth transient result,
 * timer polling stops. `online` or a visible tab starts a new round and resets
 * the attempt count and backoff.
 */
const LOCAL_ACCESS_MAX_PROBE_ATTEMPTS = 5;

export type LocalWebAccessProbe = "allowed" | "denied" | "transient";

/**
 * Classify a non-2xx `api/auth/status` status for the local remote-access shortcut.
 * Deterministic client errors (401, 403, 404, and other 4xx) are a deny.
 * 408, 429, and 5xx stay retryable.
 */
function failedStatusProbe(status: number): "denied" | "transient" {
  if (status === 408 || status === 429) return "transient";
  if (status >= 500 && status < 600) return "transient";
  return "denied";
}

/**
 * One `api/auth/status` read for the local remote-access shortcut.
 * `isLocalWebAccess` folds a non-success response into "not allowed", so a blip
 * would skip the shortcut for the rest of this long-lived settings scope.
 * A thrown fetch (except abort) or a retryable status (5xx, 408, 429) stays
 * retryable. Deterministic 4xx is a deny. A 2xx body is allowed only when the
 * session is authenticated and local — the same rule as `isLocalWebAccess`.
 */
export async function probeLocalWebAccess(signal: AbortSignal): Promise<LocalWebAccessProbe> {
  let response: Response;
  try {
    response = await fetch("api/auth/status", {
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return "transient";
  }
  if (!response.ok) return failedStatusProbe(response.status);
  try {
    const status = (await response.json()) as { authenticated?: unknown; local?: unknown };
    return status.authenticated === true && status.local === true ? "allowed" : "denied";
  } catch (error) {
    if (signal.aborted) throw error;
    return "transient";
  }
}

/**
 * Register the shortcut once local access is confirmed. Transient failures back
 * off from 1s to 30s, for at most `LOCAL_ACCESS_MAX_PROBE_ATTEMPTS` probes in a
 * round (the first probe plus scheduled retries). After that cap, timer polling
 * stops until an `online` event or a visible `visibilitychange` starts a fresh
 * round. A definitive deny does not poll. Coming online or returning to the tab
 * re-checks, because collapsing the sidebar does not re-run this effect. After a
 * successful registration the online and visibility listeners are removed.
 * @param register - inject the shortcut. Called at most once.
 * @returns dispose timers, listeners, the abort controller, and the injection.
 */
export function watchLocalRemoteAccessShortcut(register: () => () => void): () => void {
  const controller = new AbortController();
  let disposeRegistration: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let generation = 0;
  let retryDelay = LOCAL_ACCESS_RETRY_BASE_MS;
  let probeAttempts = 0;
  let recheckListening = false;

  const clearRetry = (): void => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const scheduleRetry = (): void => {
    clearRetry();
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, LOCAL_ACCESS_RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      probe();
    }, delay);
  };

  const detachRecheckListeners = (): void => {
    if (!recheckListening) return;
    recheckListening = false;
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibility);
  };

  const probe = (): void => {
    if (stopped || controller.signal.aborted || disposeRegistration !== undefined) return;
    const current = ++generation;
    const attemptsUsed = ++probeAttempts;
    void probeLocalWebAccess(controller.signal)
      .then((result) => {
        if (
          stopped ||
          controller.signal.aborted ||
          current !== generation ||
          disposeRegistration !== undefined
        ) {
          return;
        }
        if (result === "allowed") {
          clearRetry();
          disposeRegistration = register();
          detachRecheckListeners();
          return;
        }
        if (result === "denied") {
          retryDelay = LOCAL_ACCESS_RETRY_BASE_MS;
          return;
        }
        if (attemptsUsed >= LOCAL_ACCESS_MAX_PROBE_ATTEMPTS) return;
        scheduleRetry();
      })
      .catch(() => {
        if (stopped || controller.signal.aborted || current !== generation) return;
        if (attemptsUsed >= LOCAL_ACCESS_MAX_PROBE_ATTEMPTS) return;
        scheduleRetry();
      });
  };

  const recheck = (): void => {
    if (stopped || disposeRegistration !== undefined) return;
    retryDelay = LOCAL_ACCESS_RETRY_BASE_MS;
    probeAttempts = 0;
    clearRetry();
    probe();
  };
  const onOnline = (): void => {
    recheck();
  };
  const onVisibility = (): void => {
    if (document.visibilityState !== "visible") return;
    recheck();
  };

  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibility);
  recheckListening = true;
  probe();

  return () => {
    stopped = true;
    generation += 1;
    clearRetry();
    controller.abort();
    detachRecheckListeners();
    disposeRegistration?.();
  };
}

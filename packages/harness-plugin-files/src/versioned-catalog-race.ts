export interface VersionedCatalogRaceOptions<T> {
  readonly primaryUrl: string;
  readonly mirrorUrls?: readonly string[] | undefined;
  readonly fetcher: (url: string, signal: AbortSignal) => Promise<T>;
  readonly getTimestampMs: (candidate: T) => number;
  readonly minTimestampMs?: number | (() => number) | undefined;
  readonly acceptCandidate?: ((candidate: T) => boolean) | undefined;
  readonly preferPrimaryGraceMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onPrimaryFresher?: ((result: T, url: string) => void) | undefined;
}

export interface VersionedCatalogRaceResult<T> {
  readonly result: T;
  readonly url: string;
  readonly fromMirror: boolean;
}

interface SourceAttempt<T> {
  readonly url: string;
  readonly promise: Promise<T>;
  readonly cancel: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toSourceError(url: string, error: unknown): Error {
  return new Error(`${url}: ${errorMessage(error)}`, { cause: error });
}

function normalizeTimestampMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function startAttempt<T>(
  url: string,
  fetcher: (url: string, signal: AbortSignal) => Promise<T>,
  timeoutMs: number | undefined,
): SourceAttempt<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException(`Timed out after ${String(timeoutMs)}ms`, "TimeoutError"));
    }, timeoutMs);
    timer.unref?.();
  }
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const promise = (async () => {
    try {
      return await fetcher(url, controller.signal);
    } finally {
      clearTimer();
    }
  })();
  // Prevent unhandled rejections when an attempt loses the race or runs in the background.
  promise.catch(() => undefined);
  return {
    url,
    promise,
    cancel: () => {
      clearTimer();
      controller.abort();
    },
  };
}

/**
 * Race an authoritative primary catalog URL against zero or more CDN mirrors with
 * monotonic timestamp protection, background primary freshness catch-up, and an
 * optional primary grace window when an active refresh hits a mirror that is no
 * newer than the local baseline.
 */
export function raceVersionedCatalog<T>(
  options: VersionedCatalogRaceOptions<T>,
): Promise<VersionedCatalogRaceResult<T>> {
  const { primaryUrl, fetcher, getTimestampMs, acceptCandidate, timeoutMs, onPrimaryFresher } =
    options;
  const mirrors: string[] = [];
  const seen = new Set<string>([primaryUrl]);
  for (const url of options.mirrorUrls ?? []) {
    if (!seen.has(url)) {
      seen.add(url);
      mirrors.push(url);
    }
  }

  const resolveMinMs = (): number => {
    const raw =
      typeof options.minTimestampMs === "function"
        ? options.minTimestampMs()
        : options.minTimestampMs;
    return typeof raw === "number" ? normalizeTimestampMs(raw) : 0;
  };
  const graceMs =
    typeof options.preferPrimaryGraceMs === "number" &&
    Number.isFinite(options.preferPrimaryGraceMs) &&
    options.preferPrimaryGraceMs > 0
      ? options.preferPrimaryGraceMs
      : 0;

  const candidateTimestampMs = (candidate: T): number =>
    normalizeTimestampMs(getTimestampMs(candidate));
  const isStale = (candidate: T): boolean => {
    const minMs = resolveMinMs();
    const candidateMs = candidateTimestampMs(candidate);
    return minMs > 0 && candidateMs < minMs;
  };
  const isAccepted = (candidate: T): boolean =>
    !isStale(candidate) && (acceptCandidate ? acceptCandidate(candidate) : true);

  const primaryAttempt = startAttempt(primaryUrl, fetcher, timeoutMs);
  const mirrorAttempts = mirrors.map((url) => startAttempt(url, fetcher, timeoutMs));

  return new Promise<VersionedCatalogRaceResult<T>>((resolve, reject) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let primaryState:
      | { readonly status: "pending" }
      | {
          readonly status: "resolved";
          readonly result: T;
          readonly stale: boolean;
          readonly accepted: boolean;
        }
      | { readonly status: "rejected"; readonly error: unknown } = { status: "pending" };
    let pendingMirrors = mirrorAttempts.length;
    let bestMirror:
      { readonly result: T; readonly url: string; readonly timestampMs: number } | undefined;
    const errors: Error[] = [];

    const clearGraceTimer = () => {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };

    const abortMirrors = (exceptIndex?: number) => {
      for (let i = 0; i < mirrorAttempts.length; i += 1) {
        if (i !== exceptIndex) {
          mirrorAttempts[i]!.cancel();
        }
      }
    };

    const attachBackgroundPrimaryRefresh = (winnerMs: number) => {
      if (!onPrimaryFresher) {
        primaryAttempt.cancel();
        return;
      }
      if (primaryState.status !== "pending") {
        return;
      }
      void primaryAttempt.promise.then(
        (primaryResult) => {
          const primaryMs = candidateTimestampMs(primaryResult);
          if (primaryMs > winnerMs && isAccepted(primaryResult)) {
            try {
              onPrimaryFresher(primaryResult, primaryUrl);
            } catch {
              // Background refresh callbacks are best-effort.
            }
          }
        },
        () => undefined,
      );
    };

    const finishWithPrimary = (result: T) => {
      if (settled) return;
      settled = true;
      clearGraceTimer();
      abortMirrors();
      resolve({ result, url: primaryUrl, fromMirror: false });
    };

    const finishWithMirror = (
      winner: { readonly result: T; readonly url: string; readonly timestampMs: number },
      winnerIndex?: number,
    ) => {
      if (settled) return;
      settled = true;
      clearGraceTimer();
      abortMirrors(winnerIndex);
      attachBackgroundPrimaryRefresh(winner.timestampMs);
      resolve({ result: winner.result, url: winner.url, fromMirror: true });
    };

    const finishWithError = () => {
      if (settled) return;
      settled = true;
      clearGraceTimer();
      primaryAttempt.cancel();
      abortMirrors();
      const summary = errors.map((entry) => entry.message).join("; ") || "Catalog unavailable";
      const cause =
        errors.length > 1 ? new AggregateError(errors, summary) : (errors[0] ?? undefined);
      reject(new Error(summary, cause !== undefined ? { cause } : undefined));
    };

    const pruneStaleBestMirror = (): boolean => {
      if (!bestMirror) return false;
      if (isAccepted(bestMirror.result)) return true;
      errors.push(
        new Error(
          `${bestMirror.url}: ${isStale(bestMirror.result) ? "stale catalog" : "catalog did not satisfy acceptance criteria"}`,
        ),
      );
      bestMirror = undefined;
      return false;
    };

    const checkAllSettled = () => {
      if (settled) return;
      if (primaryState.status === "pending" || pendingMirrors > 0) return;
      if (pruneStaleBestMirror() && bestMirror) {
        finishWithMirror(bestMirror);
        return;
      }
      if (primaryState.status === "resolved" && !isStale(primaryState.result)) {
        finishWithPrimary(primaryState.result);
        return;
      }
      finishWithError();
    };

    void primaryAttempt.promise.then(
      (primaryResult) => {
        const stale = isStale(primaryResult);
        const accepted = !stale && (acceptCandidate ? acceptCandidate(primaryResult) : true);
        primaryState = { status: "resolved", result: primaryResult, stale, accepted };
        if (settled) return;

        const primaryMs = candidateTimestampMs(primaryResult);
        if (pruneStaleBestMirror() && bestMirror) {
          if (accepted && primaryMs >= bestMirror.timestampMs) {
            finishWithPrimary(primaryResult);
          } else {
            finishWithMirror(bestMirror);
          }
          return;
        }

        if (accepted) {
          finishWithPrimary(primaryResult);
          return;
        }

        errors.push(
          new Error(
            `${primaryUrl}: ${stale ? "stale catalog" : "catalog did not satisfy acceptance criteria"}`,
          ),
        );
        checkAllSettled();
      },
      (error: unknown) => {
        primaryState = { status: "rejected", error };
        errors.push(toSourceError(primaryUrl, error));
        if (settled) return;

        if (pruneStaleBestMirror() && bestMirror) {
          finishWithMirror(bestMirror);
          return;
        }
        checkAllSettled();
      },
    );

    mirrorAttempts.forEach((attempt, index) => {
      void attempt.promise.then(
        (mirrorResult) => {
          pendingMirrors -= 1;
          if (settled) return;

          if (!isAccepted(mirrorResult)) {
            const stale = isStale(mirrorResult);
            errors.push(
              new Error(
                `${attempt.url}: ${stale ? "stale catalog" : "catalog did not satisfy acceptance criteria"}`,
              ),
            );
            checkAllSettled();
            return;
          }

          pruneStaleBestMirror();
          const mirrorMs = candidateTimestampMs(mirrorResult);
          const candidate = { result: mirrorResult, url: attempt.url, timestampMs: mirrorMs };
          if (!bestMirror || mirrorMs > bestMirror.timestampMs) {
            bestMirror = candidate;
          }

          if (primaryState.status !== "pending") {
            finishWithMirror(bestMirror, index);
            return;
          }

          const minMs = resolveMinMs();
          const shouldWaitForPrimary = graceMs > 0 && mirrorMs <= minMs;
          if (!shouldWaitForPrimary) {
            finishWithMirror(bestMirror, index);
            return;
          }

          if (graceTimer === undefined) {
            graceTimer = setTimeout(() => {
              graceTimer = undefined;
              if (pruneStaleBestMirror() && bestMirror) {
                finishWithMirror(bestMirror);
              } else {
                finishWithError();
              }
            }, graceMs);
            graceTimer.unref?.();
          }
        },
        (error: unknown) => {
          pendingMirrors -= 1;
          errors.push(toSourceError(attempt.url, error));
          if (settled) return;
          checkAllSettled();
        },
      );
    });
  });
}

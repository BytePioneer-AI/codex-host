/**
 * Refcounted in-flight deduplication with caller AbortSignal support.
 * Concurrent callers share one underlying execution; aborting one caller
 * rejects only that caller while aborting all callers cancels the shared flight.
 */
export interface SharedFlight<T> {
  readonly controller: AbortController;
  promise: Promise<T>;
  callers: number;
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

export function joinSharedFlight<T>(
  flights: Map<string, SharedFlight<T>>,
  key: string,
  signal: AbortSignal | undefined,
  run: (sharedSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(abortErrorFromSignal(signal));
  }
  let flight = flights.get(key);
  if (!flight) {
    const controller = new AbortController();
    const created: SharedFlight<T> = {
      controller,
      promise: Promise.resolve() as Promise<T>,
      callers: 0,
    };
    created.promise = run(controller.signal).finally(() => {
      if (flights.get(key) === created) {
        flights.delete(key);
      }
    });
    flight = created;
    flights.set(key, flight);
  }
  const active = flight;
  active.callers += 1;
  if (signal === undefined) {
    return active.promise;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      active.callers -= 1;
      if (active.callers <= 0) {
        if (flights.get(key) === active) {
          flights.delete(key);
        }
        active.controller.abort(signal.reason);
      }
      reject(abortErrorFromSignal(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    active.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

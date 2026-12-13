import type { HostThreadId } from "@codexhost/shared-contracts";

const FIRST_RETRY_MS = 250;

/** A startup or publication schedules a scan. Only failed delivery keeps the retry timer alive. */
export class PublishedHandbackRecovery {
  #abort: AbortController | undefined;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | undefined;
  #requested = false;
  #backoff = FIRST_RETRY_MS;

  constructor(
    private readonly options: {
      targets(): Promise<HostThreadId[]>;
      finish(target: HostThreadId, signal: AbortSignal): Promise<void>;
      diagnose(error: unknown): void;
    },
  ) {}

  start(): Promise<void> {
    if (this.#abort) return this.#running ?? Promise.resolve();
    this.#abort = new AbortController();
    return this.#run(this.#abort.signal);
  }

  request() {
    if (!this.#abort) return;
    if (this.#running) this.#requested = true;
    else this.#schedule(FIRST_RETRY_MS);
  }

  async stop() {
    this.#abort?.abort();
    this.#abort = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#requested = false;
    await this.#running;
  }

  #schedule(delay: number) {
    if (this.#timer || !this.#abort) return;
    const signal = this.#abort.signal;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#run(signal);
    }, delay).unref();
  }

  #run(signal: AbortSignal) {
    const running: Promise<void> = (this.#running ?? Promise.resolve())
      .then(() => !signal.aborted && this.#scan(signal))
      .then((failed) => {
        if (this.#running === running) this.#running = undefined;
        if (signal.aborted) return;
        if (failed || this.#requested) this.#schedule(failed ? this.#backoff : FIRST_RETRY_MS);
        this.#requested = false;
        this.#backoff = failed ? Math.min(this.#backoff * 2, 60_000) : FIRST_RETRY_MS;
      });
    this.#running = running;
    return running;
  }

  async #scan(signal: AbortSignal) {
    let failed = false;
    try {
      for (const target of await this.options.targets()) {
        if (signal.aborted) break;
        try {
          await this.options.finish(target, signal);
        } catch (error) {
          if (signal.aborted) break;
          this.options.diagnose(error);
          failed = true;
        }
      }
    } catch (error) {
      if (!signal.aborted) this.options.diagnose(error);
      failed = true;
    }
    return failed;
  }
}

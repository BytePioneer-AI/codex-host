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

  start() {
    if (this.#abort) return;
    this.#abort = new AbortController();
    if (this.#running) void this.#running.then(() => this.#schedule(0));
    else this.#schedule(0);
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
      this.#running = this.#scan(signal).then((failed) => {
        this.#running = undefined;
        if (signal.aborted) return;
        if (failed || this.#requested) this.#schedule(failed ? this.#backoff : FIRST_RETRY_MS);
        this.#requested = false;
        this.#backoff = failed ? Math.min(this.#backoff * 2, 60_000) : FIRST_RETRY_MS;
      });
    }, delay).unref();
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

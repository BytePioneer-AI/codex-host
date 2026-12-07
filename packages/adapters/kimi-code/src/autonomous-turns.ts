import { watchFile, unwatchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HostTurnSnapshot } from "@codexhost/harness-adapter";
import { locateKimiSession, parseKimiWireLog } from "./history.js";

/** Kimi notification Turns have no ACP prompt response. Observe their committed
 * native history independently of the foreground prompt's handler. */
export class KimiAutonomousTurnObserver {
  readonly ready: Promise<void>;
  #wirePath: string | undefined;
  #seen = new Set<string>();
  #closed = false;
  #dirty = false;
  #work: Promise<void> | undefined;

  constructor(
    private readonly options: {
      sessionId: string;
      homeDirectory?: string;
      kimiCodeHome?: string;
      publish(snapshot: HostTurnSnapshot): void;
    },
  ) {
    this.ready = this.#start();
  }

  async #start(): Promise<void> {
    try {
      const located = await locateKimiSession(this.options.sessionId, this.options);
      if (!located || this.#closed) return;
      this.#wirePath = path.join(located.mainHomeDir, "wire.jsonl");
      await this.#read(true);
      if (this.#closed) return;
      watchFile(this.#wirePath, { persistent: false, interval: 250 }, this.#changed);
      // Reconcile the gap between the baseline read and installing the watcher.
      await this.#refresh();
    } catch {
      // Native history reads remain available when the file cannot be observed.
    }
  }

  #changed = (): void => {
    void this.#refresh();
  };

  #refresh(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#dirty = true;
    this.#work ??= (async () => {
      while (this.#dirty && !this.#closed) {
        this.#dirty = false;
        await this.#read(false);
      }
    })().finally(() => {
      this.#work = undefined;
    });
    return this.#work;
  }

  async #read(baseline: boolean): Promise<void> {
    if (!this.#wirePath) return;
    try {
      const wire = await readFile(this.#wirePath, "utf8");
      const turns = await parseKimiWireLog(
        wire,
        this.options.sessionId,
        path.dirname(this.#wirePath),
        { autonomousOnly: true },
      );
      if (this.#closed) return;
      for (const snapshot of turns) {
        const key = snapshot.nativeTurnRef.nativeTurnKey;
        if (this.#seen.has(key) || snapshot.outcome.status === "unknown") continue;
        this.#seen.add(key);
        if (!baseline) this.options.publish(snapshot);
      }
    } catch {
      // A partial/unreadable write is retried on the next file change.
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#wirePath) unwatchFile(this.#wirePath, this.#changed);
    await this.ready;
    await this.#work;
  }
}

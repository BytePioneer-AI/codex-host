import { randomUUID } from "node:crypto";
import { watchFile, unwatchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HostEvent, HostTextInput } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import {
  collectKimiWireTurnStreams,
  locateKimiSession,
  parseKimiWireLog,
  type KimiWireTurnStream,
} from "./history.js";
import { KimiAutonomousTurnStream } from "./autonomous-turn-projection.js";

interface ActiveAutonomousTurn {
  nativeTurnId: number;
  stream: KimiAutonomousTurnStream;
  finishing: boolean;
}

/** Kimi notification Turns have no ACP prompt response. Observe their native wire
 * records so the Host shows them running, streams their output, and can cancel them. */
export class KimiAutonomousTurnObserver {
  readonly ready: Promise<void>;
  #wirePath: string | undefined;
  #mainHomeDir: string | undefined;
  #seen = new Set<number>();
  #lastStreams: KimiWireTurnStream[] = [];
  #lastWire = "";
  #active: ActiveAutonomousTurn | null = null;
  #finishes = new Set<Promise<void>>();
  #foregroundActive = false;
  #closed = false;
  #dirty = false;
  #work: Promise<void> | undefined;

  constructor(
    private readonly options: {
      sessionId: string;
      cwd?: string;
      homeDirectory?: string;
      kimiCodeHome?: string;
      publish(event: HostEvent): void;
    },
  ) {
    this.ready = this.#start();
  }

  get hasActiveTurn(): boolean {
    if (this.#active) return true;
    return this.#lastStreams.some(
      (turn) => turn.autonomous && !turn.terminal && !this.#seen.has(turn.turnId),
    );
  }

  get activeTurnId() {
    return this.#active?.stream.turnId ?? null;
  }

  async #start(): Promise<void> {
    try {
      const located = await locateKimiSession(this.options.sessionId, this.options);
      if (!located || this.#closed) return;
      this.#wirePath = path.join(located.mainHomeDir, "wire.jsonl");
      this.#mainHomeDir = located.mainHomeDir;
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

  refresh(): Promise<void> {
    return this.#refresh();
  }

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

  beginForeground(): void {
    this.#foregroundActive = true;
  }

  endForeground(): void {
    this.#foregroundActive = false;
    this.#applyStreams(this.#lastStreams, this.#lastWire);
    void this.#refresh();
  }

  async #read(baseline: boolean): Promise<void> {
    if (!this.#wirePath) return;
    try {
      const wire = await readFile(this.#wirePath, "utf8");
      const streams = collectKimiWireTurnStreams(wire);
      if (this.#closed) return;
      this.#lastWire = wire;
      this.#lastStreams = streams;
      if (baseline) {
        // Existing replies are restored from native history, never replayed live.
        for (const turn of streams) if (turn.autonomous) this.#seen.add(turn.turnId);
        return;
      }
      this.#applyStreams(streams, wire);
    } catch {
      // A partial/unreadable write is retried on the next file change.
    }
  }

  #applyStreams(streams: readonly KimiWireTurnStream[], wire: string): void {
    if (this.#closed) return;
    const autonomous = streams.filter((turn) => turn.autonomous);
    const present = new Set(autonomous.map((turn) => turn.turnId));
    const active = this.#active;
    if (active && !present.has(active.nativeTurnId)) {
      this.#active = null;
      this.#seen.add(active.nativeTurnId);
      active.stream.abandon("Kimi notification turn was removed from active history");
    }
    for (const turn of autonomous) {
      if (this.#active?.nativeTurnId === turn.turnId) {
        this.#active.stream.consume(turn.events);
        if (turn.terminal) this.#startFinish(this.#active, wire);
        continue;
      }
      if (this.#seen.has(turn.turnId)) continue;
      // Another autonomous Turn owns the Host's foreground execution slot.
      if (this.#active) break;
      if (this.#foregroundActive) break;
      const input: HostTextInput[] = turn.input.map((item) => ({ ...item }));
      const stream = new KimiAutonomousTurnStream({
        turnId: hostTurnIdSchema.parse(randomUUID()),
        input,
        ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
        emit: (event) => {
          if (!this.#closed) this.options.publish(event);
        },
      });
      this.#active = { nativeTurnId: turn.turnId, stream, finishing: false };
      stream.start();
      stream.consume(turn.events);
      if (turn.terminal) this.#startFinish(this.#active, wire);
    }
  }

  #startFinish(active: ActiveAutonomousTurn, wire: string): void {
    if (active.finishing) return;
    active.finishing = true;
    const task = this.#finish(active, wire)
      .catch(() => {
        if (this.#active === active) active.finishing = false;
      })
      .finally(() => {
        this.#finishes.delete(task);
      });
    this.#finishes.add(task);
  }

  async #finish(active: ActiveAutonomousTurn, wire: string): Promise<void> {
    const snapshots = await parseKimiWireLog(wire, this.options.sessionId, this.#mainHomeDir, {
      autonomousOnly: true,
    });
    const match = snapshots.find(
      (snapshot) => snapshot.nativeTurnRef.nativeTurnKey === `turn:${active.nativeTurnId}`,
    );
    if (!match) throw new Error("Kimi notification turn did not reach a terminal snapshot");
    if (this.#closed || this.#active !== active) return;
    this.#active = null;
    this.#seen.add(active.nativeTurnId);
    active.stream.finish(match);
    this.#applyStreams(this.#lastStreams, this.#lastWire);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#wirePath) unwatchFile(this.#wirePath, this.#changed);
    await this.ready;
    await this.#work;
    await Promise.allSettled([...this.#finishes]);
  }
}

/**
 * Generic per-session projection value store (push model; see the
 * session-projection subsystem page, docs/subsystems/session-projection.md):
 * the host is the only computation site; the client holds finished whole
 * values per key in one of two row kinds. A `sequenced` row
 * (`{ value, seq }`) comes from the connected Host — a follow opening
 * baseline, a Session Controller `projection` frame, a list block the Host
 * computed for an attached Session — and merges under **higher seq wins**
 * against other sequenced rows. A `cached` row (`{ value }`) comes from the
 * session list's view of the persisted checkpoint, carries no comparable
 * seq, and yields to every sequenced write. List and history can each
 * supply newer Turn boundaries independently of their watermarks. Per-key
 * bare observable faces feed `useProjection` (ui-renderer binds them).
 */
import type { SessionProjectionMap } from "@deepseek-ai/dsh-session-projection/types";
import type { SessionSeqCursor } from "@deepseek-ai/dsh-session/types";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { Notifier } from "./notifier.ts";

// The single projection type table, typed end to end (host unit, wire block,
// client store, React hook) — the Service Definition package's pure-type outlet
// (`/types`, zero imports), never the package root: the root's dsh-agent →
// dsh-session chain would drag the host `Context.sessions` merge into the
// client program (one program must not hold both sides). No second
// client-side "views" table (rejected in the Alternatives of
// .agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md).
export type { SessionProjectionMap } from "@deepseek-ai/dsh-session-projection/types";

/**
 * The fifth framework hook seat (see the session-projection subsystem page,
 * docs/subsystems/session-projection.md): key-addressed
 * projection reader delivered through the standard kit. `undefined` uniformly
 * means capability absent — host unit unmounted, or no baseline/frame has
 * carried the key yet. The selector overload mirrors useSession (per-key uSES
 * binding; reference stability holds because a key's value reference changes
 * only when a frame or baseline lands).
 */
export type UseProjection = {
  <K extends Extract<keyof SessionProjectionMap, string>>(
    key: K,
  ): SessionProjectionMap[K] | undefined;
  <K extends Extract<keyof SessionProjectionMap, string>, S>(
    key: K,
    selector: (value: SessionProjectionMap[K] | undefined) => S,
    eq?: (a: S, b: S) => boolean,
  ): S;
};

/**
 * Follow-opening projection baseline, restated here so the
 * React-free store depends only on the type table, not the wire package's
 * response vocabulary.
 */
export interface ProjectionsBaseline {
  /** The consistent-cut seq (equals the window tail seq by construction). */
  asOfSeq: SessionSeqCursor;
  /** Whole current values by key; a registered key absent here means the capability is absent. */
  values: Readonly<Record<string, unknown>>;
}

/**
 * One key's row. A `sequenced` row was computed by the Host for this Session
 * within the current connection generation and carries the seq it is
 * consistent with; seqs of sequenced rows are comparable with each other. A
 * `cached` row was viewed from the persisted projection checkpoint by a
 * header-only listing without a Session: its origin cannot vouch that its
 * stored seq is comparable with the log the client later opens, so it carries
 * none and yields to every sequenced write.
 */
type Row =
  { kind: "cached"; value: unknown } | { kind: "sequenced"; value: unknown; seq: SessionSeqCursor };

/**
 * Global projections whose value can transition without advancing the durable journal `seq`
 * (e.g. a remote history read failing and later recovering at the same tail `seq`).
 * A fresh follow/control baseline at equal `seq` supersedes a stale value for these keys.
 */
const SAME_SEQ_BASELINE_KEYS: ReadonlySet<string> = new Set(["remoteHistoryError"]);

function turnTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Preserve each known Turn boundary without promoting other fields from a stale source. */
function withLatestTurnTimes(base: unknown, other: unknown): unknown {
  if (typeof base !== "object" || base === null) return base;
  const previous = other as Record<string, unknown> | undefined;
  const current = base as Record<string, unknown>;
  let result = current;
  for (const key of ["lastStartedAt", "lastCompletedAt"] as const) {
    const known = turnTime(previous?.[key]);
    const incoming = turnTime(current[key]);
    const latest = incoming === undefined ? known : Math.max(incoming, known ?? 0);
    if (current[key] === latest) continue;
    if (result === current) result = { ...current };
    if (latest === undefined) delete result[key];
    else result[key] = latest;
  }
  return result;
}

/** Per-key notification channel: the bare face plus its batching notifier. */
interface Channel {
  face: ObservableSnapshot<unknown>;
  notifier: Notifier;
}

/**
 * Sequenced writes compare watermarks within the current Host generation.
 * Cached values yield to sequenced ones except for independently observed
 * Turn times, which can advance through either source. A key the store
 * has never seen reads `undefined` (capability absent). Faces are identity-stable
 * per key (create-on-demand, cached) so the React side binds each exactly
 * once; the store-level channel (`subscribeAny`) serves coarse consumers (the
 * manager's list projection reads the `title` key).
 */
function sameProjectionValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameProjectionValue(a[i], b[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  if (protoA !== Object.getPrototypeOf(b) || (protoA !== Object.prototype && protoA !== null)) {
    return false;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bRecord, key)) return false;
    if (!sameProjectionValue(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

export class ProjectionValueStore {
  private readonly rows = new Map<string, Row>();
  private readonly channels = new Map<string, Channel>();
  private valuesCache: Readonly<Partial<SessionProjectionMap>> | undefined;
  private writeRevision = 0;
  /** Coarse any-key channel (no snapshot cache to rebuild: reads hit rows directly). */
  private readonly anyNotifier = new Notifier(() => {});

  constructor(private readonly anyIgnoredKeys?: ReadonlySet<string>) {}

  /** Monotonic counter incremented on every accepted write, including same-value confirmations. */
  get revision(): number {
    return this.writeRevision;
  }

  /**
   * Key-addressed bare observable face (the useProjection resolution path).
   * Always defined — absence is an `undefined` snapshot, never a missing
   * face, so a component may subscribe before the key ever carries a value.
   * @param key - projection key.
   * @returns the identity-stable face for this key.
   */
  faceOf(key: string): ObservableSnapshot<unknown> {
    return this.channel(key).face;
  }

  /**
   * Current whole value for a key (erased framework read; typed reads go
   * through `useProjection`'s map lookup).
   * @param key - projection key.
   * @returns the value, or undefined while the key is absent.
   */
  get(key: string): unknown {
    return this.rows.get(key)?.value;
  }

  /**
   * Read the accepted Host watermark without subscribing or copying a value.
   * @param key - projection key.
   * @returns the current sequence, or undefined for absent and cached values.
   */
  seqOf(key: string): SessionSeqCursor | undefined {
    const row = this.rows.get(key);
    return row?.kind === "sequenced" ? row.seq : undefined;
  }

  /**
   * Read every current projection value as one reference-stable snapshot.
   * @returns The same frozen value map until a row changes.
   */
  values(): Readonly<Partial<SessionProjectionMap>> {
    if (this.valuesCache === undefined) {
      this.valuesCache = Object.freeze(
        Object.fromEntries([...this.rows].map(([key, row]) => [key, row.value])),
      );
    }
    return this.valuesCache;
  }

  /**
   * Subscribe to any-key changes (microtask-batched) — the manager's list
   * rebuild channel.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribeAny(listener: () => void): () => void {
    return this.anyNotifier.subscribe(listener);
  }

  /**
   * Apply one finished value from the Session control stream.
   * @param key - projection key.
   * @param value - whole value computed by the host unit.
   * @param seq - the unit's watermark at emission.
   */
  apply(key: string, value: unknown, seq: SessionSeqCursor): boolean {
    const row = this.rows.get(key);
    // higher seq wins among sequenced rows; replays and stale frames drop. A
    // cached row has no comparable seq and always yields.
    if (row?.kind === "sequenced" && seq <= row.seq) return false;
    if (key === "sessionListMetadata") value = withLatestTurnTimes(value, row?.value);
    if (row !== undefined && sameProjectionValue(row.value, value)) {
      this.rows.set(key, { kind: "sequenced", value: row.value, seq });
      this.writeRevision += 1;
      return false;
    }
    this.rows.set(key, { kind: "sequenced", value, seq });
    this.changed(key);
    return true;
  }

  /**
   * Apply one live projection frame. Frames arrive in order on their stream, so an equal seq
   * is a newer value: CodexHost projections also change between journal events (token usage,
   * running tool output) without advancing the durable seq.
   * @param key - projection key.
   * @param value - replacement value.
   * @param seq - durable watermark carried by the frame.
   */
  applyLive(key: string, value: unknown, seq: SessionSeqCursor): boolean {
    const row = this.rows.get(key);
    if (row?.kind === "sequenced" && seq < row.seq) return false;
    if (key === "sessionListMetadata") value = withLatestTurnTimes(value, row?.value);
    if (row !== undefined && sameProjectionValue(row.value, value)) {
      this.rows.set(key, { kind: "sequenced", value: row.value, seq });
      this.writeRevision += 1;
      return false;
    }
    this.rows.set(key, { kind: "sequenced", value, seq });
    this.changed(key);
    return true;
  }

  /**
   * Fill missing keys and advance Turn times from a cached session list.
   * @param values - whole values by key viewed from the persisted checkpoint.
   */
  applyCached(values: Readonly<Record<string, unknown>>): void {
    for (const key of Object.keys(values)) {
      const row = this.rows.get(key);
      if (row?.kind === "sequenced" && key !== "sessionListMetadata") continue;
      // A background Turn can finish after the last history snapshot. Keep the
      // history watermark and all its other fields when only the times advance.
      let value = values[key];
      if (key === "sessionListMetadata") {
        value =
          row?.kind === "sequenced"
            ? withLatestTurnTimes(row.value, value)
            : withLatestTurnTimes(value, row?.value);
      }
      if (row !== undefined && sameProjectionValue(row.value, value)) {
        if (row.kind === "sequenced") continue;
        this.writeRevision += 1;
        continue;
      }
      this.rows.set(key, row?.kind === "sequenced" ? { ...row, value } : { kind: "cached", value });
      this.changed(key);
    }
  }

  /**
   * Seed from the history tail, discarding cached keys absent from the block.
   * Every carried key lands under the same seq rule as frames, and a
   * key the block omits is capability-absent as of the cut — its row clears
   * unless a newer frame already superseded the cut (a stale baseline can
   * neither overwrite nor clear newer sequenced values).
   * @param baseline - the response's projections block.
   * @param liveKeys - follow-owned keys whose ordered openings can replace values at equal seq.
   * @param preservedKeys - keys owned by another stream, retained when absent from this baseline.
   * @param allowSameSeqKeys - whether `SAME_SEQ_BASELINE_KEYS` may overwrite equal-seq rows.
   */
  seed(
    baseline: ProjectionsBaseline,
    liveKeys?: ReadonlySet<string>,
    preservedKeys?: ReadonlySet<string>,
    allowSameSeqKeys = true,
  ): void {
    // Erased walk: the framework crosses the open key space; per-key typing
    // is re-established at the consumer (useProjection's map lookup).
    const values = baseline.values as Record<string, unknown>;
    for (const [key, row] of this.rows) {
      if (row.kind !== "cached" || Object.hasOwn(values, key)) continue;
      this.rows.delete(key);
      this.changed(key);
    }
    for (const key of Object.keys(values)) {
      if (liveKeys?.has(key) || (allowSameSeqKeys && SAME_SEQ_BASELINE_KEYS.has(key))) {
        this.applyLive(key, values[key], baseline.asOfSeq);
      } else {
        this.apply(key, values[key], baseline.asOfSeq);
      }
    }
    for (const [key, row] of this.rows) {
      if (Object.hasOwn(values, key) || preservedKeys?.has(key)) continue;
      // Every cached row absent from `values` was deleted above; the kind test
      // only narrows the type so `row.seq` is readable.
      if (row.kind === "sequenced" && row.seq > baseline.asOfSeq) continue;
      this.rows.delete(key);
      this.changed(key);
    }
  }

  /** Release follow-only values when the corresponding recent view is evicted. */
  discard(keys: ReadonlySet<string>): boolean {
    let removed = false;
    for (const key of keys) {
      if (this.rows.delete(key)) {
        removed = true;
        this.changed(key);
      }
    }
    return removed;
  }

  /**
   * Discard one Host generation's values and watermarks while preserving subscribed faces.
   * @param displayKeys - read-only display keys whose last value stays visible, demoted to
   *   a cached row (no watermark, yields to any new frame) until the new baseline replaces it.
   */
  clear(displayKeys?: ReadonlySet<string>): void {
    for (const [key, row] of [...this.rows]) {
      if (displayKeys?.has(key) === true) {
        this.rows.set(key, { kind: "cached", value: row.value });
        continue;
      }
      this.rows.delete(key);
      this.changed(key);
    }
  }

  private changed(key: string): void {
    this.writeRevision += 1;
    this.valuesCache = undefined;
    this.channels.get(key)?.notifier.markDirty();
    if (!this.anyIgnoredKeys?.has(key)) {
      this.anyNotifier.markDirty();
    }
  }

  private channel(key: string): Channel {
    let channel = this.channels.get(key);
    if (channel === undefined) {
      // The notifier only batches (no snapshot cache to rebuild: faces read rows directly).
      const notifier = new Notifier(() => {});
      channel = {
        notifier,
        face: {
          getSnapshot: () => this.rows.get(key)?.value,
          subscribe: (listener) => notifier.subscribe(listener),
        },
      };
      this.channels.set(key, channel);
    }
    return channel;
  }
}

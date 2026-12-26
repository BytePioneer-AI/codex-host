import { createHash } from "node:crypto";
import type {
  HarnessAdapter,
  HarnessSession,
  HarnessSessionImportCapability,
  HarnessSessionImportSource,
} from "@codexhost/harness-adapter";
import {
  MappingStoreError,
  type StoredThreadRecordV1,
  type StoredThreadSummaryV1,
} from "@codexhost/mapping-store";
import {
  mapExternalThreadHarnessError,
  transportModelIdForHarness,
  type ExternalThreadRpcError,
  type JsonObject,
} from "@codexhost/protocol-core";
import {
  HARNESS_SESSION_IMPORT_DEFAULT_PAGE_SIZE,
  harnessSessionImportCandidateSchema,
  nativeSessionRefSchema,
  type HarnessId,
  type HarnessSessionImportCandidate,
  type HarnessSessionListParams,
  type HostThreadId,
} from "@codexhost/shared-contracts";

import {
  createExternalThreadRecordInput,
  externalThreadValue,
  type ExternalThreadRepository,
} from "./external-thread-repository.js";
import { threadDelegationEnvironment } from "./bearer-token.js";

export type HarnessSessionListOutcome =
  | { ok: true; candidates: HarnessSessionImportCandidate[]; total: number }
  | { ok: false; error: ExternalThreadRpcError };
export type HarnessSessionImportOutcome =
  | { ok: true; threadId: HostThreadId; thread: JsonObject }
  | { ok: false; error: ExternalThreadRpcError };

export interface PreparedSessionImportOptions {
  environment?: Record<string, string | undefined>;
  adoptPreparedSession?: (record: StoredThreadRecordV1, session: HarnessSession) => Promise<void>;
}

function fixedError(code: number, message: string): ExternalThreadRpcError {
  return { code, message };
}

function nativeRefMatchesSource(
  ref: StoredThreadSummaryV1["nativeSessionRef"],
  sourceKey: string,
  capability: HarnessSessionImportCapability | undefined,
): boolean {
  if (ref === undefined) return false;
  if ("sourceKey" in ref) return ref.sourceKey === sourceKey;
  return capability?.matchesNativeRefSource?.(ref, sourceKey) ?? false;
}

function importedThread(
  record: StoredThreadSummaryV1,
): Extract<HarnessSessionImportOutcome, { ok: true }> {
  return {
    ok: true,
    threadId: record.hostThreadId,
    thread: externalThreadValue({
      record,
      turns: [],
      sessionId: record.hostThreadId,
      loaded: false,
    }),
  };
}

/** Host-owned mapping transaction. Native discovery, eligibility and locators belong to the Adapter. */
export class HarnessSessionImporter {
  readonly #capability: HarnessSessionImportCapability | undefined;
  readonly #adapterRegistered: boolean;
  readonly #harnessId: HarnessId;
  readonly #diagnose: (error: unknown) => void;
  readonly #imports = new Map<string, Promise<HarnessSessionImportOutcome>>();
  readonly #repository: ExternalThreadRepository;
  readonly #preparedOptions: PreparedSessionImportOptions;

  constructor(
    input: {
      harnessId: HarnessId;
      adapter?: HarnessAdapter | undefined;
      diagnose?: (error: unknown) => void;
      repository: ExternalThreadRepository;
    } & PreparedSessionImportOptions,
  ) {
    this.#harnessId = input.harnessId;
    this.#adapterRegistered = input.adapter?.harnessId === input.harnessId;
    this.#capability = this.#adapterRegistered ? input.adapter?.sessionImport : undefined;
    this.#diagnose = input.diagnose ?? (() => undefined);
    this.#repository = input.repository;
    this.#preparedOptions = input;
  }

  #mappedRecord(
    records: readonly StoredThreadSummaryV1[],
    nativeSessionId: string,
    sourceKey?: string,
  ): StoredThreadSummaryV1 | undefined {
    return records.find(
      (record) =>
        !record.subagent &&
        [record.nativeSessionRef, record.importSourceRef].some(
          (ref) =>
            ref !== undefined &&
            ref.harnessId === this.#harnessId &&
            ref.nativeSessionId === nativeSessionId &&
            (sourceKey === undefined || nativeRefMatchesSource(ref, sourceKey, this.#capability)),
        ),
    );
  }

  #existing(record: StoredThreadSummaryV1): HarnessSessionImportOutcome {
    return record.state === "ready"
      ? importedThread(record)
      : {
          ok: false,
          error: fixedError(
            -32081,
            "Session import outcome is unconfirmed. No new import will be attempted; check the native Session before recovery.",
          ),
        };
  }

  #unavailable(): ExternalThreadRpcError {
    return this.#adapterRegistered
      ? fixedError(-32076, "Harness Session import is unsupported")
      : fixedError(-32077, "Harness is unavailable");
  }

  async list(
    input: Pick<HarnessSessionListParams, "query" | "offset" | "limit"> = {},
  ): Promise<HarnessSessionListOutcome> {
    const capability = this.#capability;
    if (!capability?.resolveCandidate) return { ok: false, error: this.#unavailable() };
    try {
      const listed = await capability.listCandidates();
      if (!listed.ok)
        return { ok: false, error: mapExternalThreadHarnessError(listed.error, "read") };
      // Adapter metadata is not a wire page: total storage must not be bounded by response size.
      const parsed = harnessSessionImportCandidateSchema.array().safeParse(listed.value);
      if (
        !parsed.success ||
        new Set(parsed.data.map(({ nativeSessionId }) => nativeSessionId)).size !==
          parsed.data.length
      ) {
        return { ok: false, error: fixedError(-32082, "Harness Session list is invalid") };
      }
      const summaries = await this.#repository.listSummaries();
      const mapped = new Map<string, StoredThreadSummaryV1>();
      const mappedNativeIds = new Set<string>();
      for (const record of summaries) {
        if (record.subagent || record.state !== "ready") continue;
        for (const ref of [record.nativeSessionRef, record.importSourceRef]) {
          if (ref?.harnessId === this.#harnessId) {
            mappedNativeIds.add(ref.nativeSessionId);
            const sourceKey =
              "sourceKey" in ref
                ? ref.sourceKey
                : this.#harnessId === "antigravity"
                  ? "antigravity-cli"
                  : "";
            const key = `${ref.nativeSessionId}\u0000${sourceKey}`;
            mapped.set(key, record);
          }
        }
      }
      const supersededBySource = new Map<string, ReadonlySet<string>>();
      const superseded = (sourceKey: string | undefined): ReadonlySet<string> => {
        const key = sourceKey ?? "";
        let result = supersededBySource.get(key);
        if (!result) {
          result = this.#repository.supersededNativeSessionIds(
            this.#harnessId,
            ...(sourceKey === undefined ? [] : [sourceKey]),
          );
          supersededBySource.set(key, result);
        }
        return result;
      };
      const query = input.query?.trim().toLowerCase() ?? "";
      const candidates = parsed.data
        .filter(
          (candidate) =>
            !mappedNativeIds.has(candidate.nativeSessionId) &&
            !mapped.has(`${candidate.nativeSessionId}\u0000${candidate.sourceKey ?? ""}`) &&
            !superseded(candidate.sourceKey).has(candidate.nativeSessionId) &&
            (!query ||
              [candidate.title, candidate.nativeSessionId, candidate.cwd].some((value) =>
                value?.toLowerCase().includes(query),
              )),
        )
        .sort(
          (left, right) =>
            right.updatedAt - left.updatedAt ||
            left.nativeSessionId.localeCompare(right.nativeSessionId, "en"),
        );
      const offset = input.offset ?? 0;
      return {
        ok: true,
        total: candidates.length,
        candidates: candidates.slice(
          offset,
          offset + (input.limit ?? HARNESS_SESSION_IMPORT_DEFAULT_PAGE_SIZE),
        ),
      };
    } catch {
      return {
        ok: false,
        error: fixedError(-32082, "Harness Session candidates could not be read"),
      };
    }
  }

  import(nativeSessionId: string, sourceKey?: string): Promise<HarnessSessionImportOutcome> {
    const importKey = `${nativeSessionId}\u0000${sourceKey ?? ""}`;
    const pending = this.#imports.get(importKey);
    if (pending) return pending;
    const operation = this.#import(nativeSessionId, sourceKey).finally(() => {
      if (this.#imports.get(importKey) === operation) this.#imports.delete(importKey);
    });
    this.#imports.set(importKey, operation);
    return operation;
  }

  async #import(nativeSessionId: string, sourceKey?: string): Promise<HarnessSessionImportOutcome> {
    let records: StoredThreadSummaryV1[];
    try {
      records = await this.#repository.listSummaries();
    } catch {
      return { ok: false, error: fixedError(-32081, "Session mappings could not be read") };
    }
    const existing = this.#mappedRecord(records, nativeSessionId, sourceKey);
    if (existing) return this.#existing(existing);
    // A stale page or a direct request must not turn a replaced Session into a second Thread.
    if (
      this.#repository
        .supersededNativeSessionIds(
          this.#harnessId,
          ...(sourceKey === undefined ? [] : [sourceKey]),
        )
        .has(nativeSessionId)
    )
      return { ok: false, error: fixedError(-32079, "Native Session is no longer available") };
    const capability = this.#capability;
    if (!capability?.resolveCandidate) return { ok: false, error: this.#unavailable() };

    let source;
    try {
      source = await capability.resolveCandidate(nativeSessionId, undefined, sourceKey);
    } catch {
      return { ok: false, error: fixedError(-32077, "Harness Session could not be resolved") };
    }
    // Another request may have committed while native discovery was in flight.
    try {
      records = await this.#repository.listSummaries();
    } catch {
      return { ok: false, error: fixedError(-32081, "Session mappings could not be read") };
    }
    const winner = this.#mappedRecord(records, nativeSessionId, sourceKey);
    if (winner) return this.#existing(winner);
    if (!source.ok)
      return {
        ok: false,
        error:
          source.error.code === "sessionNotFound"
            ? fixedError(-32079, "Native Session is no longer available")
            : mapExternalThreadHarnessError(source.error, "read"),
      };
    const metadata = harnessSessionImportCandidateSchema.safeParse(source.value.candidate);
    const ref = nativeSessionRefSchema.safeParse(source.value.nativeRef);
    if (
      !metadata.success ||
      !ref.success ||
      ref.data.harnessId !== this.#harnessId ||
      ref.data.nativeSessionId !== nativeSessionId ||
      metadata.data.nativeSessionId !== nativeSessionId ||
      (sourceKey !== undefined && metadata.data.sourceKey !== sourceKey)
    ) {
      return { ok: false, error: fixedError(-32076, "Harness Session import identity is invalid") };
    }
    const candidate = metadata.data;
    if (capability.prepareImport) {
      return this.#prepareImport(
        { candidate, nativeRef: ref.data },
        capability.prepareImport.bind(capability),
      );
    }
    if (candidate.running === true)
      return { ok: false, error: fixedError(-32072, "Native Session is busy") };

    let provisional: StoredThreadRecordV1;
    try {
      provisional = await this.#repository.createProvisional(
        createExternalThreadRecordInput({
          harnessId: this.#harnessId,
          cwd: candidate.cwd,
          ...(candidate.title ? { title: candidate.title } : {}),
          transportModelId: transportModelIdForHarness(this.#harnessId),
          ephemeral: false,
          historyMode: "paginated",
        }),
      );
    } catch {
      return { ok: false, error: fixedError(-32081, "Session import could not be persisted") };
    }
    try {
      const record = await this.#repository.commitNative(provisional.hostThreadId, ref.data, []);
      return importedThread(record);
    } catch (error) {
      await this.#repository
        .removeProvisional(provisional.hostThreadId)
        .catch((cleanupError) => this.#diagnose(cleanupError));
      if (error instanceof MappingStoreError && error.code === "DUPLICATE_NATIVE_SESSION") {
        try {
          const winner = this.#mappedRecord(
            await this.#repository.listSummaries(),
            nativeSessionId,
            sourceKey,
          );
          if (winner) return importedThread(winner);
          if (sourceKey !== undefined) {
            const anySource = this.#mappedRecord(
              await this.#repository.listSummaries(),
              nativeSessionId,
            );
            if (anySource) {
              return {
                ok: false,
                error: fixedError(-32085, "Native Session is already mapped to another source"),
              };
            }
          }
        } catch (readError) {
          this.#diagnose(readError);
        }
      }
      return { ok: false, error: fixedError(-32081, "Session import could not be persisted") };
    }
  }

  async #prepareImport(
    source: HarnessSessionImportSource,
    prepare: NonNullable<HarnessSessionImportCapability["prepareImport"]>,
  ): Promise<HarnessSessionImportOutcome> {
    const input = createExternalThreadRecordInput({
      harnessId: this.#harnessId,
      cwd: source.candidate.cwd,
      ...(source.candidate.title ? { title: source.candidate.title } : {}),
      transportModelId: transportModelIdForHarness(this.#harnessId),
      ephemeral: false,
      historyMode: "paginated",
      importSourceRef: source.nativeRef,
      createRequestId: `session-import:${this.#harnessId}:${createHash("sha256")
        .update(JSON.stringify([source.nativeRef.nativeSessionId, source.nativeRef]))
        .digest("hex")}`,
    });
    let provisional: StoredThreadRecordV1;
    try {
      provisional = await this.#repository.createProvisional(input);
    } catch {
      return { ok: false, error: fixedError(-32081, "Session import could not be persisted") };
    }
    // The persisted request excludes concurrent importers and survives Host restarts.
    if (provisional.hostThreadId !== input.hostThreadId) return this.#existing(provisional);
    let prepared;
    try {
      prepared = await prepare({
        source,
        environment: threadDelegationEnvironment(
          this.#preparedOptions.environment ?? {},
          provisional.hostThreadId,
        ),
      });
    } catch (error) {
      this.#diagnose(error);
      return this.#existing(provisional);
    }
    if (!prepared.ok) {
      await this.#repository.removeProvisional(provisional.hostThreadId).catch(this.#diagnose);
      return { ok: false, error: mapExternalThreadHarnessError(prepared.error, "resume") };
    }
    const { session } = prepared.value;
    const close = async () => {
      await session?.close().catch(this.#diagnose);
    };
    const ref = nativeSessionRefSchema.safeParse(prepared.value.nativeRef);
    if (!ref.success || ref.data.harnessId !== this.#harnessId) {
      await close();
      return this.#existing(provisional);
    }
    let record: StoredThreadRecordV1;
    try {
      record = await this.#repository.commitNative(provisional.hostThreadId, ref.data, []);
    } catch (error) {
      this.#diagnose(error);
      await close();
      return this.#existing(provisional);
    }
    // Once the native ID is durable, even hydration failure must never create another branch.
    if (session && this.#preparedOptions.adoptPreparedSession) {
      const actualRef = session.initialState.nativeRef;
      if (
        actualRef?.harnessId !== ref.data.harnessId ||
        actualRef.nativeSessionId !== ref.data.nativeSessionId
      ) {
        await close();
        return {
          ok: false,
          error: fixedError(-32076, "Harness Session import identity is invalid"),
        };
      }
      try {
        await this.#preparedOptions.adoptPreparedSession(record, session);
      } catch (error) {
        this.#diagnose(error);
        await close();
        return {
          ok: false,
          error: fixedError(
            -32082,
            "Session was imported but could not be opened. Reopen the imported Thread to retry.",
          ),
        };
      }
    } else {
      await close();
    }
    return importedThread(record);
  }
}

import {
  persistedThreadUsageValuesSchema,
  usageMeasurementsSchema,
} from "@codexhost/shared-contracts";
import {
  HARNESS_TRANSPORT_MODEL_ID_MAX_LENGTH,
  MAX_WORKSPACE_ROOT_PATHS,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  threadRoleSnapshotSchema,
  threadScheduleRefSchema,
  threadTitleSourceSchema,
  type HarnessId,
  type HostThreadId,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { z } from "zod";

const nonBlankTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Value must not be empty or whitespace",
});
const storedHostThreadIdSchema = hostThreadIdSchema.refine(
  (value) => /^[A-Za-z0-9._~-]+$/u.test(value),
  "Stored Host Thread ID is not filename-safe",
);
const isoDateSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Timestamp must be an ISO date",
});

export const storedTurnMappingV1Schema = z.object({
  hostTurnId: hostTurnIdSchema,
  nativeTurnRef: nativeTurnRefSchema,
  nativeCheckpointRef: nativeCheckpointRefSchema.optional(),
  /** Terminal result observed live. Execution failures are recorded in failedTurns. */
  liveOutcome: z.enum(["succeeded", "cancelled"]).optional().catch(undefined),
});

export type StoredTurnMappingV1 = z.infer<typeof storedTurnMappingV1Schema>;

export const storedTurnTimingV1Schema = z
  .object({
    startedAtMs: z.number().int().nonnegative(),
    completedAtMs: z.number().int().nonnegative(),
  })
  .refine((value) => value.completedAtMs >= value.startedAtMs, {
    message: "Turn completedAtMs must not precede startedAtMs",
  });

export type StoredTurnTimingV1 = z.infer<typeof storedTurnTimingV1Schema>;

const storedGitInfoV1Schema = z
  .object({
    branch: nonBlankTextSchema.max(4_096).optional(),
    originUrl: nonBlankTextSchema.max(16_384).optional(),
    sha: nonBlankTextSchema.max(1_024).optional(),
  })
  .strict();

/** At most this many `thread/inject_items` texts wait for the next Turn. */
export const MAX_PENDING_INJECTED_TEXTS = 64;

/** Fields owned by the Thread record file; Desktop metadata is stored separately. */
const storedThreadCoreV1Shape = {
  formatVersion: z.literal(1),
  revision: z.number().int().positive(),
  hostThreadId: storedHostThreadIdSchema,
  createRequestId: nonBlankTextSchema.max(1_024),
  harnessId: harnessIdSchema,
  state: z.enum(["creating", "ready"]),
  nativeSessionRef: nativeSessionRefSchema.optional(),
  /** Original import identity, retained when preparation derives a different Native Session. */
  importSourceRef: nativeSessionRefSchema.optional(),
  cwd: nonBlankTextSchema.max(16_384),
  title: z.string().max(4_096),
  titleIsPromptFallback: z.literal(true).optional(),
  titleSource: threadTitleSourceSchema.optional().catch(undefined),
  archived: z.boolean(),
  transportModelId: nonBlankTextSchema.max(HARNESS_TRANSPORT_MODEL_ID_MAX_LENGTH),
  ephemeral: z.boolean(),
  historyMode: z.enum(["legacy", "paginated"]),
  forkSource: z
    .object({
      hostThreadId: hostThreadIdSchema,
      hostTurnId: hostTurnIdSchema,
    })
    .strict()
    .optional(),
  subagent: z
    .object({
      parentHostThreadId: hostThreadIdSchema,
      nativeSubagentId: nonBlankTextSchema.max(1_024),
      role: z.string().max(1_024).optional(),
    })
    .strict()
    .optional(),
  // Side Chat fields fall back to absent rather than quarantining the Thread.
  /** Desktop Side Chat source; attached Threads are listed only under it. */
  attachedToThreadId: hostThreadIdSchema.optional().catch(undefined),
  /** Leading Turns an attached Side Chat inherited from its source; they are not listed. */
  inheritedTurnCount: z.number().int().nonnegative().optional().catch(undefined),
  /** Role identity captured at Thread creation, independent of future Role edits. */
  roleSnapshot: threadRoleSnapshotSchema.optional().catch(undefined),
  /** Schedule provenance when created by a scheduled run. */
  scheduleRef: threadScheduleRefSchema.optional().catch(undefined),
  /** Optional sidebar visibility hint (e.g. false for per-run scheduled Threads). */
  showInSidebar: z.boolean().optional().catch(undefined),
  /** Text not yet delivered; the next Turn carries it. */
  pendingInjectedText: z
    .array(z.string())
    .max(MAX_PENDING_INJECTED_TEXTS)
    .optional()
    .catch(undefined),
  /** How many held texts were released. A Turn releases by position, never by content. */
  releasedInjectedTexts: z.number().int().nonnegative().optional().catch(undefined),
  /**
   * Turns whose native input carries delivered injected text, hidden when replayed. One entry per
   * such Turn, never trimmed, so every replayed Turn stays clean.
   */
  injectedTurnPrefixes: z
    .array(
      z.object({
        hostTurnId: hostTurnIdSchema,
        length: z.number().int().positive(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        /** Index where the prefix was inserted in the Turn's first text; absent on older records. */
        offset: z.number().int().nonnegative().optional(),
        /** True when this record hides the entire Turn input (scoped strictly to `hostTurnId`). */
        hideInput: z.literal(true).optional(),
      }),
    )
    .optional()
    .catch(undefined),
  turnMappings: z.array(storedTurnMappingV1Schema),
  /** Host execution outcomes, separate from Native history; never includes Items or input. */
  failedTurns: z
    .array(
      z
        .object({
          hostTurnId: hostTurnIdSchema,
          afterTurnId: hostTurnIdSchema.optional(),
          nativeTurnRef: nativeTurnRefSchema.optional(),
          error: z.enum(["authenticationRequired", "executionFailed"]),
        })
        .strict(),
    )
    .optional()
    .catch(undefined),
  /** Exact pending identities, keyed by failed Host Turn ID. Kept outside strict failedTurns entries. */
  failedTurnSubmissions: z.record(hostTurnIdSchema, z.string().min(1)).optional().catch(undefined),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
};

export const storedUsageSnapshotV1Schema = z.object({
  nativeSessionRef: nativeSessionRefSchema,
  lastHostTurnId: hostTurnIdSchema.optional(),
  turnCount: z.number().int().nonnegative().optional(),
  updatedAtMs: z.number().int().nonnegative().optional(),
  values: persistedThreadUsageValuesSchema,
});

export type StoredUsageSnapshotV1 = z.infer<typeof storedUsageSnapshotV1Schema>;

/** Thread presentation/organization metadata, stored separately from its identity and mappings. */
const storedThreadMetadataFieldsShape = {
  usageMeasurements: z
    .object({ nativeSessionRef: nativeSessionRefSchema, values: usageMeasurementsSchema })
    .strict()
    .optional()
    .catch(undefined),
  /** Latest read-only usage snapshot for cold reads and reconnect continuity. */
  usageSnapshot: storedUsageSnapshotV1Schema.optional().catch(undefined),
  /** Turn start/completion fallback timestamps keyed by Host Turn ID. */
  turnTimes: z.record(hostTurnIdSchema, storedTurnTimingV1Schema).optional().catch(undefined),
  /** Bounded first user message, independent of the official title. Empty means textless. */
  preview: z.string().max(4_096).optional(),
  projectId: nonBlankTextSchema.max(1_024).optional(),
  /** Per-Codex-home project assignments for non-default isolated/custom scopes. */
  scopedProjectIds: z.preprocess(
    (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const kept: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (
          /^[0-9a-f]{32}$/u.test(key) &&
          typeof value === "string" &&
          value.trim().length > 0 &&
          value.length <= 1_024
        ) {
          kept[key] = value;
        }
      }
      return Object.keys(kept).length > 0 ? kept : undefined;
    },
    z.record(z.string().regex(/^[0-9a-f]{32}$/u), nonBlankTextSchema.max(1_024)).optional(),
  ),
  /** Ordered workspace roots captured for non-project multi-root External Threads. */
  runtimeWorkspaceRoots: z
    .array(nonBlankTextSchema.max(16_384))
    .max(MAX_WORKSPACE_ROOT_PATHS + 1)
    .optional()
    .catch(undefined),
  projectlessWorkspace: z
    .object({
      workspaceRoot: nonBlankTextSchema.max(16_384),
      outputDirectory: nonBlankTextSchema.max(16_384),
    })
    .strict()
    .optional(),
  daybreakEnabled: z.boolean().optional(),
  gitInfo: storedGitInfoV1Schema.optional(),
};

export const THREAD_METADATA_FIELDS = [
  "usageMeasurements",
  "usageSnapshot",
  "turnTimes",
  "preview",
  "projectId",
  "scopedProjectIds",
  "runtimeWorkspaceRoots",
  "projectlessWorkspace",
  "daybreakEnabled",
  "gitInfo",
] as const;

export const storedThreadMetadataV1Schema = z
  .object({
    formatVersion: z.literal(1),
    hostThreadId: storedHostThreadIdSchema,
    ...storedThreadMetadataFieldsShape,
  })
  .passthrough();

export type StoredThreadMetadataV1 = z.infer<typeof storedThreadMetadataV1Schema>;

function refineThreadRecord(
  record: z.infer<z.ZodObject<typeof storedThreadCoreV1Shape>>,
  context: z.RefinementCtx,
): void {
  if (record.state === "ready" && !record.nativeSessionRef) {
    context.addIssue({
      code: "custom",
      path: ["nativeSessionRef"],
      message: "Ready Thread must have a Native Session Ref",
    });
  }
  if (record.nativeSessionRef && record.nativeSessionRef.harnessId !== record.harnessId) {
    context.addIssue({
      code: "custom",
      path: ["nativeSessionRef", "harnessId"],
      message: "Native Session Harness must match the Thread Harness",
    });
  }
  if (record.importSourceRef && record.importSourceRef.harnessId !== record.harnessId) {
    context.addIssue({
      code: "custom",
      path: ["importSourceRef", "harnessId"],
      message: "Import source Harness must match the Thread Harness",
    });
  }
  if (record.importSourceRef && record.subagent) {
    context.addIssue({
      code: "custom",
      path: ["importSourceRef"],
      message: "Subagent Threads cannot have an import source",
    });
  }
  if (
    record.attachedToThreadId &&
    (record.attachedToThreadId === record.hostThreadId || record.subagent)
  ) {
    context.addIssue({
      code: "custom",
      path: ["attachedToThreadId"],
      message: "Only a non-Subagent Thread can attach to another Thread",
    });
  }
  const hostTurnIds = new Set<string>();
  const nativeTurnKeys = new Set<string>();
  for (const [index, mapping] of record.turnMappings.entries()) {
    if (hostTurnIds.has(mapping.hostTurnId)) {
      context.addIssue({
        code: "custom",
        path: ["turnMappings", index, "hostTurnId"],
        message: "Host Turn IDs must be unique in a Thread",
      });
    }
    hostTurnIds.add(mapping.hostTurnId);
    const nativeKey = `${mapping.nativeTurnRef.harnessId}\u0000${mapping.nativeTurnRef.nativeSessionId}\u0000${mapping.nativeTurnRef.nativeTurnKey}`;
    if (nativeTurnKeys.has(nativeKey)) {
      context.addIssue({
        code: "custom",
        path: ["turnMappings", index, "nativeTurnRef"],
        message: "Native Turn Refs must be unique in a Thread",
      });
    }
    nativeTurnKeys.add(nativeKey);
    for (const [name, ref] of [
      ["nativeTurnRef", mapping.nativeTurnRef],
      ["nativeCheckpointRef", mapping.nativeCheckpointRef],
    ] as const) {
      if (!ref) continue;
      if (ref.harnessId !== record.harnessId) {
        context.addIssue({
          code: "custom",
          path: ["turnMappings", index, name, "harnessId"],
          message: "Turn Ref Harness must match the Thread Harness",
        });
      }
      if (
        record.nativeSessionRef &&
        ref.nativeSessionId !== record.nativeSessionRef.nativeSessionId
      ) {
        context.addIssue({
          code: "custom",
          path: ["turnMappings", index, name, "nativeSessionId"],
          message: "Turn Ref Native Session must match the Thread Native Session",
        });
      }
    }
  }
}

/** On-disk Thread fields. Unknown fields are retained for forward-compatible writes. */
export const storedThreadCoreV1Schema = z
  .object(storedThreadCoreV1Shape)
  .passthrough()
  .superRefine(refineThreadRecord);

/**
 * A Thread record together with its Desktop metadata. Also accepts metadata written inline
 * by pre-release builds, which is moved to the metadata file on the next write.
 */
export const storedThreadRecordV1Schema = z
  .object({ ...storedThreadCoreV1Shape, ...storedThreadMetadataFieldsShape })
  .passthrough()
  .superRefine(refineThreadRecord);

export type StoredThreadRecordV1 = z.infer<typeof storedThreadRecordV1Schema>;

/** A Thread record without its Turn mappings, for catalogs that list Threads. */
// Key remapping keeps the declared fields; `Omit` would collapse them into the passthrough index.
export type StoredThreadSummaryV1 = {
  [Key in keyof StoredThreadRecordV1 as Exclude<Key, "turnMappings">]: StoredThreadRecordV1[Key];
};

export const delegationStatusSchema = z.enum([
  "creating",
  "running",
  "completed",
  "failed",
  "interrupted",
]);

export type DelegationStatus = z.infer<typeof delegationStatusSchema>;

export const storedDelegationRecordV1Schema = z
  .object({
    formatVersion: z.literal(1),
    revision: z.number().int().positive(),
    delegationId: storedHostThreadIdSchema,
    parentHostThreadId: hostThreadIdSchema,
    childHostThreadId: hostThreadIdSchema,
    sourceHarnessId: harnessIdSchema,
    targetHarnessId: harnessIdSchema,
    status: delegationStatusSchema,
    detached: z.literal(true).optional(),
    requestId: nonBlankTextSchema.max(1_024).optional(),
    taskDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    createdAt: isoDateSchema,
    updatedAt: isoDateSchema,
  })
  .strict()
  .refine((record) => record.parentHostThreadId !== record.childHostThreadId, {
    path: ["childHostThreadId"],
    message: "Delegation child Thread must differ from its parent",
  });

export type StoredDelegationRecordV1 = z.infer<typeof storedDelegationRecordV1Schema>;

export interface CreateDelegationInput {
  delegationId: HostThreadId;
  parentHostThreadId: HostThreadId;
  childHostThreadId: HostThreadId;
  sourceHarnessId: HarnessId;
  targetHarnessId: HarnessId;
  status?: DelegationStatus;
  requestId?: string;
  taskDigest: string;
}

export interface FindRecentDelegationInput {
  parentHostThreadId: HostThreadId;
  targetHarnessId: HarnessId;
  taskDigest: string;
  since: Date;
}

/**
 * Desktop organization metadata for an External Thread. Omitted fields stay
 * unchanged; `null` clears the stored value.
 */
export interface ThreadMetadataPatch {
  cwd?: string;
  preview?: string | null;
  projectId?: string | null;
  runtimeWorkspaceRoots?: readonly string[] | null;
  projectlessWorkspace?: StoredThreadRecordV1["projectlessWorkspace"] | null;
  daybreakEnabled?: boolean;
  gitInfo?: {
    branch?: string | null;
    originUrl?: string | null;
    sha?: string | null;
  };
}

export interface CreateProvisionalThreadInput {
  hostThreadId: HostThreadId;
  createRequestId: string;
  harnessId: HarnessId;
  importSourceRef?: NativeSessionRef;
  cwd: string;
  title?: string;
  transportModelId: string;
  ephemeral: boolean;
  historyMode: "legacy" | "paginated";
  projectId?: StoredThreadRecordV1["projectId"];
  runtimeWorkspaceRoots?: readonly string[];
  projectlessWorkspace?: StoredThreadRecordV1["projectlessWorkspace"];
  roleSnapshot?: StoredThreadRecordV1["roleSnapshot"];
  scheduleRef?: StoredThreadRecordV1["scheduleRef"];
  showInSidebar?: StoredThreadRecordV1["showInSidebar"];
  pendingInjectedText?: StoredThreadRecordV1["pendingInjectedText"];
  forkSource?: { hostThreadId: HostThreadId; hostTurnId: HostTurnId };
  attachedToThreadId?: HostThreadId;
  inheritedTurnCount?: number;
  subagent?: {
    parentHostThreadId: HostThreadId;
    nativeSubagentId: string;
    role?: string;
  };
}

/** Delivered injected text within a Turn's native input. */
export type InjectedTurnPrefix = NonNullable<StoredThreadRecordV1["injectedTurnPrefixes"]>[number];

export interface CommitReadyThreadInput {
  hostThreadId: HostThreadId;
  nativeSessionRef: NativeSessionRef;
  turnMappings?: StoredTurnMappingV1[];
}

/** Preserve a retained native child's Host identity after its parent Session is replaced. */
export interface RebindSubagentSessionInput {
  hostThreadId: HostThreadId;
  parentHostThreadId: HostThreadId;
  previousNativeSessionRef: NativeSessionRef;
  nativeSessionRef: NativeSessionRef;
  createRequestId: string;
}

export interface ReplaceReadySessionInput {
  hostThreadId: HostThreadId;
  expectedRevision: number;
  expectedNativeSessionRef: NativeSessionRef;
  nativeSessionRef: NativeSessionRef;
  turnMappings: StoredTurnMappingV1[];
  forkSource: { hostThreadId: HostThreadId; hostTurnId: HostTurnId };
}

export interface ReplaceReadySessionAfterLastTurnInput {
  hostThreadId: HostThreadId;
  expectedRevision: number;
  expectedNativeSessionRef: NativeSessionRef;
  nativeSessionRef: NativeSessionRef;
  turnMappings: StoredTurnMappingV1[];
  removeFailedTurnIds?: readonly HostTurnId[];
}

export type ReplaceReadySessionPrefixInput = ReplaceReadySessionAfterLastTurnInput;

export interface RemoveFailedTurnsInput {
  hostThreadId: HostThreadId;
  expectedRevision: number;
  hostTurnIds: readonly HostTurnId[];
}

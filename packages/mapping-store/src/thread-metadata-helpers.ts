import {
  THREAD_METADATA_FIELDS,
  type StoredThreadMetadataV1,
  type StoredThreadRecordV1,
  type StoredThreadSummaryV1,
} from "./records.js";

/** The Desktop metadata file content for a record, or null when it carries none. */
export function threadMetadataOf(
  record: Pick<StoredThreadSummaryV1, (typeof THREAD_METADATA_FIELDS)[number] | "hostThreadId">,
): StoredThreadMetadataV1 | null {
  const fields = Object.fromEntries(
    THREAD_METADATA_FIELDS.filter((name) => record[name] !== undefined).map((name) => [
      name,
      record[name],
    ]),
  );
  if (Object.keys(fields).length === 0) return null;
  return { formatVersion: 1, hostThreadId: record.hostThreadId, ...fields };
}

/** The record as written to the Thread file, which older releases must still accept. */
export function withoutThreadMetadata(record: StoredThreadRecordV1): StoredThreadRecordV1 {
  const {
    usageSnapshot,
    turnTimes,
    preview,
    projectId,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
    ...core
  } = record;
  void [
    usageSnapshot,
    turnTimes,
    preview,
    projectId,
    projectlessWorkspace,
    daybreakEnabled,
    gitInfo,
  ];
  return core;
}

export function withThreadMetadata(
  record: StoredThreadRecordV1,
  metadata: StoredThreadMetadataV1,
): StoredThreadRecordV1 {
  const core = withoutThreadMetadata(record);
  for (const name of THREAD_METADATA_FIELDS) {
    if (metadata[name] !== undefined) Object.assign(core, { [name]: metadata[name] });
  }
  return core;
}

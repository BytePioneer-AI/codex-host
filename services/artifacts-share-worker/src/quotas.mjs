import { DEFAULT_ACCOUNT_MAX_SUBDOMAINS, resolveAccountMaxSubdomains } from "./custom-domains.mjs";

export const DEFAULT_MAX_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_MAX_BUNDLE_FILES = 128;
export const DEFAULT_ACCOUNT_QUOTA_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_ACCOUNT_MAX_SHARES = 50;

export const QUOTA_CEILINGS = {
  maxShares: 10_000,
  quotaBytes: 100 * 1024 * 1024 * 1024, // 100 GiB
  maxSubdomains: 100,
  maxBundleBytes: 50 * 1024 * 1024, // 50 MiB
  maxBundleFiles: 512,
};

export const MAX_OVERRIDE_NOTE_CHARS = 200;

function parsePositiveIntEnv(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isNoSuchTableError(err) {
  return /no such table/i.test(String(err?.message || err || ""));
}

export function resolveEnvQuotaDefaults(env) {
  return {
    maxShares: parsePositiveIntEnv(env?.SHARE_ACCOUNT_MAX_SHARES, DEFAULT_ACCOUNT_MAX_SHARES),
    quotaBytes: parsePositiveIntEnv(env?.SHARE_ACCOUNT_QUOTA_BYTES, DEFAULT_ACCOUNT_QUOTA_BYTES),
    maxSubdomains: resolveAccountMaxSubdomains(env) || DEFAULT_ACCOUNT_MAX_SUBDOMAINS,
    maxBundleBytes: parsePositiveIntEnv(env?.SHARE_MAX_BUNDLE_BYTES, DEFAULT_MAX_BUNDLE_BYTES),
    maxBundleFiles: parsePositiveIntEnv(env?.SHARE_MAX_BUNDLE_FILES, DEFAULT_MAX_BUNDLE_FILES),
  };
}

function toNullableInt(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function toIsoOrNull(ms) {
  if (ms === null || ms === undefined) return null;
  const num = Number(ms);
  return Number.isFinite(num) ? new Date(num).toISOString() : null;
}

function formatUserOverrideRow(row) {
  if (!row) return null;
  return {
    userId: String(row.user_id),
    maxShares: toNullableInt(row.max_shares),
    quotaBytes: toNullableInt(row.quota_bytes),
    maxSubdomains: toNullableInt(row.max_subdomains),
    note: typeof row.note === "string" && row.note.length > 0 ? row.note : null,
    updatedAt: toIsoOrNull(row.updated_at),
    updatedBy:
      typeof row.updated_by === "string" && row.updated_by.length > 0 ? row.updated_by : null,
  };
}

function validateOptionalQuotaInt(raw, fieldName) {
  if (raw === undefined) {
    return { provided: false, value: undefined };
  }
  if (raw === null) {
    return { provided: true, value: null };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return { errorStatus: 400, error: "invalid_quota_value", field: fieldName };
  }
  const ceiling = QUOTA_CEILINGS[fieldName];
  if (raw < 1 || raw > ceiling) {
    return { errorStatus: 400, error: "quota_out_of_range", field: fieldName };
  }
  return { provided: true, value: raw };
}

export async function getGlobalQuotaSettings(db, env) {
  const defaults = resolveEnvQuotaDefaults(env);
  let row = null;
  try {
    row = await db
      .prepare(
        `SELECT max_shares, quota_bytes, max_subdomains, max_bundle_bytes, max_bundle_files,
                updated_at, updated_by
         FROM share_global_settings
         WHERE id = 1`,
      )
      .first();
  } catch (err) {
    if (!isNoSuchTableError(err)) throw err;
  }

  const overrides = {
    maxShares: toNullableInt(row?.max_shares),
    quotaBytes: toNullableInt(row?.quota_bytes),
    maxSubdomains: toNullableInt(row?.max_subdomains),
    maxBundleBytes: toNullableInt(row?.max_bundle_bytes),
    maxBundleFiles: toNullableInt(row?.max_bundle_files),
  };

  const effective = {
    maxShares: overrides.maxShares ?? defaults.maxShares,
    quotaBytes: overrides.quotaBytes ?? defaults.quotaBytes,
    maxSubdomains: overrides.maxSubdomains ?? defaults.maxSubdomains,
    maxBundleBytes: overrides.maxBundleBytes ?? defaults.maxBundleBytes,
    maxBundleFiles: overrides.maxBundleFiles ?? defaults.maxBundleFiles,
  };

  return {
    effective,
    overrides,
    defaults,
    ceilings: QUOTA_CEILINGS,
    updatedAt: toIsoOrNull(row?.updated_at),
    updatedBy: row?.updated_by ?? null,
  };
}

export async function getUserQuotaOverride(db, userId) {
  try {
    const row = await db
      .prepare(
        `SELECT user_id, max_shares, quota_bytes, max_subdomains, note, updated_at, updated_by
         FROM account_quota_overrides
         WHERE user_id = ?`,
      )
      .bind(userId)
      .first();
    return formatUserOverrideRow(row);
  } catch (err) {
    if (isNoSuchTableError(err)) return null;
    throw err;
  }
}

export async function resolveEffectiveAccountQuotas(db, env, userId) {
  const [global, override] = await Promise.all([
    getGlobalQuotaSettings(db, env),
    getUserQuotaOverride(db, userId),
  ]);

  const isOverridden = Boolean(
    override &&
    (override.maxShares !== null ||
      override.quotaBytes !== null ||
      override.maxSubdomains !== null),
  );

  return {
    maxShares: override?.maxShares ?? global.effective.maxShares,
    quotaBytes: override?.quotaBytes ?? global.effective.quotaBytes,
    maxSubdomains: override?.maxSubdomains ?? global.effective.maxSubdomains,
    maxBundleBytes: global.effective.maxBundleBytes,
    maxBundleFiles: global.effective.maxBundleFiles,
    isOverridden,
    override,
    global: global.effective,
  };
}

export async function listUserQuotaOverrides(db) {
  try {
    const res = await db
      .prepare(
        `SELECT user_id, max_shares, quota_bytes, max_subdomains, note, updated_at, updated_by
         FROM account_quota_overrides
         ORDER BY updated_at DESC, user_id ASC`,
      )
      .all();
    return (res.results || []).map((row) => formatUserOverrideRow(row));
  } catch (err) {
    if (isNoSuchTableError(err)) return [];
    throw err;
  }
}

export async function countUserQuotaOverrides(db) {
  try {
    const row = await db.prepare("SELECT COUNT(*) AS cnt FROM account_quota_overrides").first();
    return Number(row?.cnt ?? 0);
  } catch (err) {
    if (isNoSuchTableError(err)) return 0;
    throw err;
  }
}

export async function upsertGlobalQuotaSettings(db, env, input, { updatedBy, nowMs }) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { errorStatus: 400, error: "invalid_json" };
  }

  const fields = ["maxShares", "quotaBytes", "maxSubdomains", "maxBundleBytes", "maxBundleFiles"];
  const parsed = {};
  for (const field of fields) {
    const check = validateOptionalQuotaInt(input[field], field);
    if (check.errorStatus) return check;
    parsed[field] = check;
  }

  let existing;
  try {
    existing = await db
      .prepare(
        `SELECT max_shares, quota_bytes, max_subdomains, max_bundle_bytes, max_bundle_files
         FROM share_global_settings
         WHERE id = 1`,
      )
      .first();
  } catch (err) {
    if (isNoSuchTableError(err)) {
      return { errorStatus: 503, error: "quota_tables_not_migrated" };
    }
    throw err;
  }

  const next = {
    maxShares: parsed.maxShares.provided
      ? parsed.maxShares.value
      : toNullableInt(existing?.max_shares),
    quotaBytes: parsed.quotaBytes.provided
      ? parsed.quotaBytes.value
      : toNullableInt(existing?.quota_bytes),
    maxSubdomains: parsed.maxSubdomains.provided
      ? parsed.maxSubdomains.value
      : toNullableInt(existing?.max_subdomains),
    maxBundleBytes: parsed.maxBundleBytes.provided
      ? parsed.maxBundleBytes.value
      : toNullableInt(existing?.max_bundle_bytes),
    maxBundleFiles: parsed.maxBundleFiles.provided
      ? parsed.maxBundleFiles.value
      : toNullableInt(existing?.max_bundle_files),
  };

  try {
    await db
      .prepare(
        `INSERT INTO share_global_settings
           (id, max_shares, quota_bytes, max_subdomains, max_bundle_bytes, max_bundle_files, updated_at, updated_by)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           max_shares = excluded.max_shares,
           quota_bytes = excluded.quota_bytes,
           max_subdomains = excluded.max_subdomains,
           max_bundle_bytes = excluded.max_bundle_bytes,
           max_bundle_files = excluded.max_bundle_files,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .bind(
        next.maxShares,
        next.quotaBytes,
        next.maxSubdomains,
        next.maxBundleBytes,
        next.maxBundleFiles,
        nowMs,
        updatedBy || null,
      )
      .run();
  } catch (err) {
    if (isNoSuchTableError(err)) {
      return { errorStatus: 503, error: "quota_tables_not_migrated" };
    }
    throw err;
  }

  return { ok: true, global: await getGlobalQuotaSettings(db, env) };
}

export async function upsertUserQuotaOverride(db, { userId, input, updatedBy, nowMs }) {
  const cleanUserId = typeof userId === "string" ? userId.trim() : "";
  if (!cleanUserId || cleanUserId.length > 128) {
    return { errorStatus: 400, error: "invalid_user_id" };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { errorStatus: 400, error: "invalid_json" };
  }

  const parsedShares = validateOptionalQuotaInt(input.maxShares, "maxShares");
  if (parsedShares.errorStatus) return parsedShares;
  const parsedQuota = validateOptionalQuotaInt(input.quotaBytes, "quotaBytes");
  if (parsedQuota.errorStatus) return parsedQuota;
  const parsedSubs = validateOptionalQuotaInt(input.maxSubdomains, "maxSubdomains");
  if (parsedSubs.errorStatus) return parsedSubs;

  let noteProvided = false;
  let noteValue = null;
  if (input.note !== undefined) {
    noteProvided = true;
    if (input.note === null) {
      noteValue = null;
    } else if (typeof input.note === "string") {
      const trimmed = input.note.trim();
      if (trimmed.length > MAX_OVERRIDE_NOTE_CHARS) {
        return { errorStatus: 400, error: "note_too_long" };
      }
      noteValue = trimmed || null;
    } else {
      return { errorStatus: 400, error: "invalid_note" };
    }
  }

  let existing;
  try {
    existing = await db
      .prepare(
        `SELECT max_shares, quota_bytes, max_subdomains, note
         FROM account_quota_overrides
         WHERE user_id = ?`,
      )
      .bind(cleanUserId)
      .first();
  } catch (err) {
    if (isNoSuchTableError(err)) {
      return { errorStatus: 503, error: "quota_tables_not_migrated" };
    }
    throw err;
  }

  const nextMaxShares = parsedShares.provided
    ? parsedShares.value
    : toNullableInt(existing?.max_shares);
  const nextQuotaBytes = parsedQuota.provided
    ? parsedQuota.value
    : toNullableInt(existing?.quota_bytes);
  const nextMaxSubdomains = parsedSubs.provided
    ? parsedSubs.value
    : toNullableInt(existing?.max_subdomains);
  const nextNote = noteProvided
    ? noteValue
    : typeof existing?.note === "string" && existing.note.length > 0
      ? existing.note
      : null;

  if (nextMaxShares === null && nextQuotaBytes === null && nextMaxSubdomains === null) {
    try {
      await db
        .prepare("DELETE FROM account_quota_overrides WHERE user_id = ?")
        .bind(cleanUserId)
        .run();
    } catch (err) {
      if (isNoSuchTableError(err)) {
        return { errorStatus: 503, error: "quota_tables_not_migrated" };
      }
      throw err;
    }
    return { ok: true, deleted: true, override: null };
  }

  try {
    await db
      .prepare(
        `INSERT INTO account_quota_overrides
           (user_id, max_shares, quota_bytes, max_subdomains, note, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           max_shares = excluded.max_shares,
           quota_bytes = excluded.quota_bytes,
           max_subdomains = excluded.max_subdomains,
           note = excluded.note,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .bind(
        cleanUserId,
        nextMaxShares,
        nextQuotaBytes,
        nextMaxSubdomains,
        nextNote,
        nowMs,
        updatedBy || null,
      )
      .run();
  } catch (err) {
    if (isNoSuchTableError(err)) {
      return { errorStatus: 503, error: "quota_tables_not_migrated" };
    }
    throw err;
  }

  const override = await getUserQuotaOverride(db, cleanUserId);
  return { ok: true, deleted: false, override };
}

export async function deleteUserQuotaOverride(db, userId) {
  const cleanUserId = typeof userId === "string" ? userId.trim() : "";
  if (!cleanUserId) {
    return { errorStatus: 400, error: "invalid_user_id" };
  }
  try {
    await db
      .prepare("DELETE FROM account_quota_overrides WHERE user_id = ?")
      .bind(cleanUserId)
      .run();
  } catch (err) {
    if (isNoSuchTableError(err)) {
      return { errorStatus: 503, error: "quota_tables_not_migrated" };
    }
    throw err;
  }
  return { ok: true, deleted: true };
}

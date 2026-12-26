/**
 * SQLite-backed durable state for UserSignalDO (Cloudflare Free SQLite Durable Object).
 *
 * Stores ONLY routing/epoch/revocation metadata.
 * NEVER stores plaintext tokens, PSKs, or E2EE pairing ciphertexts.
 */

export class SignalDoStore {
  constructor(sql) {
    this.sql = sql;
    this._ensureSchema();
  }

  _ensureSchema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS do_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_epochs (
        device_id TEXT PRIMARY KEY,
        conn_epoch INTEGER NOT NULL,
        owner_session_id TEXT,
        owner_created_at INTEGER NOT NULL DEFAULT 0,
        owner_rowid INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS device_roles (
        device_id TEXT PRIMARY KEY,
        client_role TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revoked_entries (
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        revoked_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        reason TEXT NOT NULL,
        PRIMARY KEY (kind, target_id)
      );
      CREATE TABLE IF NOT EXISTS pair_sessions (
        request_id TEXT PRIMARY KEY,
        from_device_id TEXT NOT NULL,
        from_session_id TEXT NOT NULL,
        from_conn_epoch INTEGER NOT NULL,
        to_device_id TEXT NOT NULL,
        to_session_id TEXT NOT NULL,
        to_conn_epoch INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  pinAndVerifyOwnerUserId(userId) {
    const existing = this.sql
      .exec("SELECT value FROM do_meta WHERE key = 'owner_user_id'")
      .toArray()[0];
    if (!existing) {
      this.sql.exec("INSERT INTO do_meta (key, value) VALUES ('owner_user_id', ?)", userId);
      return true;
    }
    return existing.value === userId;
  }

  getOwnerUserId() {
    const existing = this.sql
      .exec("SELECT value FROM do_meta WHERE key = 'owner_user_id'")
      .toArray()[0];
    return existing ? String(existing.value) : null;
  }

  allocateNextConnEpoch(
    deviceId,
    nowMs,
    { sessionId = null, sessionCreatedAt = 0, sessionRowId = 0 } = {},
  ) {
    const existing = this.sql
      .exec(
        "SELECT conn_epoch, owner_session_id, owner_created_at, owner_rowid FROM device_epochs WHERE device_id = ?",
        deviceId,
      )
      .toArray()[0];

    if (existing && sessionId) {
      const prevSid =
        typeof existing.owner_session_id === "string" && existing.owner_session_id.length > 0
          ? existing.owner_session_id
          : null;
      if (prevSid && prevSid !== sessionId) {
        const prevCreated = Number(existing.owner_created_at ?? 0);
        const prevRowId = Number(existing.owner_rowid ?? 0);
        const isOlder =
          sessionCreatedAt !== prevCreated
            ? sessionCreatedAt < prevCreated
            : sessionRowId < prevRowId;
        if (isOlder) {
          return { ok: false, error: "device_session_superseded", ownerSessionId: prevSid };
        }
      }
    }

    const nextEpoch = existing ? Number(existing.conn_epoch) + 1 : 1;
    const nextOwnerSid = sessionId ?? existing?.owner_session_id ?? null;
    const nextOwnerCreated = sessionId
      ? Math.max(Number(existing?.owner_created_at ?? 0), Number(sessionCreatedAt || 0))
      : Number(existing?.owner_created_at ?? 0);
    const nextOwnerRowId = sessionId
      ? Number(sessionCreatedAt || 0) > Number(existing?.owner_created_at ?? 0)
        ? Number(sessionRowId || 0)
        : Math.max(Number(existing?.owner_rowid ?? 0), Number(sessionRowId || 0))
      : Number(existing?.owner_rowid ?? 0);

    this.sql.exec(
      `INSERT INTO device_epochs (device_id, conn_epoch, owner_session_id, owner_created_at, owner_rowid, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET
         conn_epoch = excluded.conn_epoch,
         owner_session_id = excluded.owner_session_id,
         owner_created_at = excluded.owner_created_at,
         owner_rowid = excluded.owner_rowid,
         updated_at = excluded.updated_at`,
      deviceId,
      nextEpoch,
      nextOwnerSid,
      nextOwnerCreated,
      nextOwnerRowId,
      nowMs,
    );
    return { ok: true, connEpoch: nextEpoch };
  }

  getCurrentConnEpoch(deviceId) {
    const row = this.sql
      .exec("SELECT conn_epoch FROM device_epochs WHERE device_id = ?", deviceId)
      .toArray()[0];
    return row ? Number(row.conn_epoch) : 0;
  }

  upsertDeviceRole(deviceId, clientRole, nowMs) {
    this.sql.exec(
      `INSERT INTO device_roles (device_id, client_role, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET
         client_role = excluded.client_role,
         updated_at = excluded.updated_at`,
      deviceId,
      clientRole,
      nowMs,
    );
  }

  getKnownDeviceRoles() {
    const rows = this.sql.exec("SELECT device_id, client_role FROM device_roles").toArray();
    const out = {};
    for (const row of rows) {
      out[String(row.device_id)] = String(row.client_role);
    }
    return out;
  }

  recordRevocation({ kind, targetId, revokedAt, expiresAt, reason }) {
    this.sql.exec(
      `INSERT INTO revoked_entries (kind, target_id, revoked_at, expires_at, reason)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (kind, target_id) DO UPDATE SET
         revoked_at = MAX(revoked_entries.revoked_at, excluded.revoked_at),
         expires_at = MAX(revoked_entries.expires_at, excluded.expires_at),
         reason = excluded.reason`,
      kind,
      targetId,
      revokedAt,
      expiresAt,
      reason || "revoked",
    );
  }

  purgeExpiredRevocations(nowMs) {
    this.sql.exec("DELETE FROM revoked_entries WHERE expires_at <= ?", nowMs);
  }

  /**
   * Check whether a connection/token is blocked by a local DO revocation tombstone.
   * - session tombstones block that exact sessionId unconditionally.
   * - device/user tombstones block sessions created at or before revokedAt (or tokens issued
   *   at or before revokedAt when sessionCreatedAt is unavailable), so a fresh post-revoke
   *   sign-in with a new sessionId is not locked out.
   */
  findRevocation({ userId, sessionId, deviceId, sessionCreatedAt = 0, tokenIatSec = 0, nowMs }) {
    this.purgeExpiredRevocations(nowMs);
    const effectiveCreatedAt =
      Number.isFinite(sessionCreatedAt) && sessionCreatedAt > 0
        ? sessionCreatedAt
        : Number(tokenIatSec || 0) * 1000;

    if (sessionId) {
      const sessRow = this.sql
        .exec(
          "SELECT kind, revoked_at, reason FROM revoked_entries WHERE kind = 'session' AND target_id = ? AND expires_at > ?",
          sessionId,
          nowMs,
        )
        .toArray()[0];
      if (sessRow) {
        return {
          kind: "session",
          revokedAt: Number(sessRow.revoked_at),
          reason: String(sessRow.reason),
        };
      }
    }

    if (deviceId) {
      const devRow = this.sql
        .exec(
          "SELECT kind, revoked_at, reason FROM revoked_entries WHERE kind = 'device' AND target_id = ? AND expires_at > ?",
          deviceId,
          nowMs,
        )
        .toArray()[0];
      if (devRow && effectiveCreatedAt <= Number(devRow.revoked_at)) {
        return {
          kind: "device",
          revokedAt: Number(devRow.revoked_at),
          reason: String(devRow.reason),
        };
      }
    }

    if (userId) {
      const userRow = this.sql
        .exec(
          "SELECT kind, revoked_at, reason FROM revoked_entries WHERE kind = 'user' AND target_id = ? AND expires_at > ?",
          userId,
          nowMs,
        )
        .toArray()[0];
      if (userRow && effectiveCreatedAt <= Number(userRow.revoked_at)) {
        return {
          kind: "user",
          revokedAt: Number(userRow.revoked_at),
          reason: String(userRow.reason),
        };
      }
    }

    return null;
  }

  purgeExpiredPairSessions(nowMs) {
    this.sql.exec("DELETE FROM pair_sessions WHERE expires_at <= ?", nowMs);
  }

  countActivePairSessions(nowMs) {
    this.purgeExpiredPairSessions(nowMs);
    const row = this.sql.exec("SELECT COUNT(*) AS cnt FROM pair_sessions").toArray()[0];
    return Number(row?.cnt ?? 0);
  }

  insertPairSession(session) {
    this.sql.exec(
      `INSERT INTO pair_sessions
       (request_id, from_device_id, from_session_id, from_conn_epoch, to_device_id, to_session_id, to_conn_epoch, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      session.requestId,
      session.fromDeviceId,
      session.fromSessionId,
      session.fromConnEpoch,
      session.toDeviceId,
      session.toSessionId,
      session.toConnEpoch,
      session.status,
      session.createdAt,
      session.expiresAt,
    );
  }

  getPairSession(requestId) {
    const row = this.sql
      .exec("SELECT * FROM pair_sessions WHERE request_id = ?", requestId)
      .toArray()[0];
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      fromDeviceId: String(row.from_device_id),
      fromSessionId: String(row.from_session_id),
      fromConnEpoch: Number(row.from_conn_epoch),
      toDeviceId: String(row.to_device_id),
      toSessionId: String(row.to_session_id),
      toConnEpoch: Number(row.to_conn_epoch),
      status: String(row.status),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  updatePairSessionStatus(requestId, status) {
    this.sql.exec("UPDATE pair_sessions SET status = ? WHERE request_id = ?", status, requestId);
  }

  deletePairSession(requestId) {
    this.sql.exec("DELETE FROM pair_sessions WHERE request_id = ?", requestId);
  }

  takePairSessionsForDevice(deviceId, { connEpoch = null } = {}) {
    const rows =
      connEpoch !== null
        ? this.sql
            .exec(
              `SELECT * FROM pair_sessions
               WHERE (from_device_id = ? AND from_conn_epoch = ?)
                  OR (to_device_id = ? AND to_conn_epoch = ?)`,
              deviceId,
              connEpoch,
              deviceId,
              connEpoch,
            )
            .toArray()
        : this.sql
            .exec(
              "SELECT * FROM pair_sessions WHERE from_device_id = ? OR to_device_id = ?",
              deviceId,
              deviceId,
            )
            .toArray();
    for (const row of rows) {
      this.deletePairSession(String(row.request_id));
    }
    return rows.map((row) => ({
      requestId: String(row.request_id),
      fromDeviceId: String(row.from_device_id),
      fromSessionId: String(row.from_session_id),
      fromConnEpoch: Number(row.from_conn_epoch),
      toDeviceId: String(row.to_device_id),
      toSessionId: String(row.to_session_id),
      toConnEpoch: Number(row.to_conn_epoch),
      status: String(row.status),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    }));
  }

  takePairSessionsForSession(sessionId) {
    const rows = this.sql
      .exec(
        "SELECT * FROM pair_sessions WHERE from_session_id = ? OR to_session_id = ?",
        sessionId,
        sessionId,
      )
      .toArray();
    for (const row of rows) {
      this.deletePairSession(String(row.request_id));
    }
    return rows.map((row) => ({
      requestId: String(row.request_id),
      fromDeviceId: String(row.from_device_id),
      fromSessionId: String(row.from_session_id),
      fromConnEpoch: Number(row.from_conn_epoch),
      toDeviceId: String(row.to_device_id),
      toSessionId: String(row.to_session_id),
      toConnEpoch: Number(row.to_conn_epoch),
      status: String(row.status),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    }));
  }

  takeAllPairSessions() {
    const rows = this.sql.exec("SELECT * FROM pair_sessions").toArray();
    this.sql.exec("DELETE FROM pair_sessions");
    return rows.map((row) => ({
      requestId: String(row.request_id),
      fromDeviceId: String(row.from_device_id),
      fromSessionId: String(row.from_session_id),
      fromConnEpoch: Number(row.from_conn_epoch),
      toDeviceId: String(row.to_device_id),
      toSessionId: String(row.to_session_id),
      toConnEpoch: Number(row.to_conn_epoch),
      status: String(row.status),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    }));
  }
}

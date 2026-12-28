export const ACCOUNT_DEVICE_ONLINE_MS = 5 * 60 * 1000;

export async function loadAccountPortalData(db, userId, nowMs) {
  const [devicesRes, sessionsRes, syncRes] = await Promise.all([
    db
      .prepare(
        `SELECT device_id, name, platform, app_version, reachability, session_id, last_seen_at, updated_at
         FROM account_devices
         WHERE user_id = ?
         ORDER BY last_seen_at DESC, device_id ASC`,
      )
      .bind(userId)
      .all(),
    db
      .prepare(
        `SELECT id, client_kind, client_name, created_at, last_used_at, expires_at
         FROM refresh_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_used_at DESC, id ASC`,
      )
      .bind(userId, nowMs)
      .all(),
    db
      .prepare(
        `SELECT object_key, size_bytes, updated_at
         FROM sync_metadata
         WHERE user_id = ?
         ORDER BY updated_at DESC, object_key ASC`,
      )
      .bind(userId)
      .all(),
  ]);

  const deviceRows = Array.isArray(devicesRes?.results) ? devicesRes.results : [];
  const sessionRows = Array.isArray(sessionsRes?.results) ? sessionsRes.results : [];
  const syncRows = Array.isArray(syncRes?.results) ? syncRes.results : [];

  const sessionMap = new Map(sessionRows.map((s) => [s.id, s]));
  const coveredSessions = new Set();
  const devices = [];

  for (const row of deviceRows) {
    const linkedSession = row.session_id ? sessionMap.get(row.session_id) : null;
    if (linkedSession) coveredSessions.add(linkedSession.id);
    const lastActiveAt = Math.max(
      Number(row.last_seen_at ?? 0),
      Number(linkedSession?.last_used_at ?? 0),
    );
    devices.push({
      kind: "device",
      deviceId: row.device_id,
      sessionId: row.session_id || null,
      name: row.name,
      platform: row.platform,
      appVersion: row.app_version || null,
      lastActiveAt,
      online: nowMs - lastActiveAt <= ACCOUNT_DEVICE_ONLINE_MS,
    });
  }

  for (const s of sessionRows) {
    if (coveredSessions.has(s.id)) continue;
    const lastActiveAt = Number(s.last_used_at ?? s.created_at ?? 0);
    devices.push({
      kind: "session",
      deviceId: null,
      sessionId: s.id,
      name: s.client_name || s.client_kind || "CodexHost Client",
      platform: s.client_kind || "desktop",
      appVersion: null,
      lastActiveAt,
      online: nowMs - lastActiveAt <= ACCOUNT_DEVICE_ONLINE_MS,
    });
  }

  devices.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return b.lastActiveAt - a.lastActiveAt;
  });

  const syncObjects = syncRows.map((r) => ({
    key: r.object_key,
    sizeBytes: Number(r.size_bytes ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  }));

  return { devices, syncObjects };
}

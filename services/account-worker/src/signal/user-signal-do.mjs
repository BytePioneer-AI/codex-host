/**
 * Per-account Cloudflare Durable Object implementing WebSocket Hibernation signaling.
 *
 * Hibernation invariants (enforced by unit tests):
 *  - Always accepts sockets via ctx.acceptWebSocket(server, tags); NEVER ws.accept().
 *  - Persists all per-socket metadata via ws.serializeAttachment() / ws.deserializeAttachment().
 *  - Configures ctx.setWebSocketAutoResponse("ping" -> "pong") so idle keepalive wakes 0 times.
 *  - Uses ctx.getWebSocketAutoResponseTimestamp(ws) for lazy liveness (150s timeout).
 *  - NEVER uses timers or addEventListener; zero volatile in-memory state across wakeups.
 */

import { createSigningKeyCache } from "../crypto.mjs";
import { jsonResponse, readJsonBody } from "../http.mjs";
import {
  checkSessionActiveInD1,
  checkSessionsActiveBatchInD1,
  claimOrVerifyDeviceSessionOwnership,
  verifySignalJwtOnly,
} from "./auth.mjs";
import {
  getSignalRevocationRetentionMs,
  isSignalEnabledForUser,
  normalizeDeviceProfile,
  SIGNAL_AUTH_RECHECK_INTERVAL_MS,
  SIGNAL_DIRECTORY_RENEW_INTERVAL_MS,
  SIGNAL_KEEPALIVE_INTERVAL_MS,
  SIGNAL_MAX_DEVICES_PER_USER,
  SIGNAL_MAX_MESSAGE_BYTES,
  SIGNAL_ONLINE_TIMEOUT_MS,
  SIGNAL_PROTOCOL_VERSION,
  WS_CLOSE_ACCOUNT_DISABLED,
  WS_CLOSE_KEEPALIVE_TIMEOUT,
  WS_CLOSE_POLICY_VIOLATION,
  WS_CLOSE_REPLACED_BY_NEWER,
  WS_CLOSE_SESSION_REVOKED,
  WS_CLOSE_SIGNAL_DISABLED,
} from "./constants.mjs";
import {
  handleDoPairCancel,
  handleDoPairFinalize,
  handleDoPairRequest,
  handleDoPairResponse,
} from "./signal-do-pairing.mjs";
import { SignalDoStore } from "./signal-do-store.mjs";

const textEncoder = new TextEncoder();

function safeCloseSocket(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    // Socket may already be closing or closed.
  }
}

function safeSendJson(ws, payload) {
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function getRuntimeOverrides(env) {
  return env?.__SIGNAL_TEST_RUNTIME__ ?? null;
}

function getEffectiveLastSeenAt(ctx, ws, attachment) {
  let lastSeenAt = Number(attachment?.lastSeenAt || attachment?.connectedAt || 0);
  if (typeof ctx.getWebSocketAutoResponseTimestamp === "function") {
    const autoTs = ctx.getWebSocketAutoResponseTimestamp(ws);
    if (autoTs instanceof Date) {
      const ms = autoTs.getTime();
      if (Number.isFinite(ms) && ms > lastSeenAt) lastSeenAt = ms;
    } else if (typeof autoTs === "number" && Number.isFinite(autoTs) && autoTs > lastSeenAt) {
      lastSeenAt = autoTs;
    }
  }
  return lastSeenAt;
}

function formatLiveDevice(attachment, effectiveLastSeenAt) {
  const profile = attachment.profile;
  return {
    deviceId: attachment.deviceId,
    name: profile?.name ?? attachment.deviceId,
    platform: profile?.platform ?? "unknown",
    appVersion: profile?.appVersion ?? null,
    clientRole: profile?.clientRole ?? "host",
    signalOnline: true,
    remoteAccessEnabled: Boolean(profile?.remoteAccessEnabled),
    reachability: profile?.remoteAccessEnabled ? (profile?.reachability ?? "none") : "none",
    transportKinds: profile?.remoteAccessEnabled ? [...(profile?.transportKinds ?? [])] : [],
    relayHostId: profile?.remoteAccessEnabled ? (profile?.relayHostId ?? null) : null,
    shareFingerprint: profile?.remoteAccessEnabled ? (profile?.shareFingerprint ?? null) : null,
    supportsSignalPair: Boolean(profile?.supportsSignalPair),
    connEpoch: attachment.connEpoch,
    connectedAt: attachment.connectedAt,
    lastSeenAt: effectiveLastSeenAt,
    registered: Boolean(profile),
  };
}

export class UserSignalDO {
  constructor(ctx, env = {}) {
    this.ctx = ctx;
    this.env = env;
    this.store = new SignalDoStore(ctx.storage.sql);
    this._getSigningKeyInfo = createSigningKeyCache(
      getRuntimeOverrides(env)?.signingKeyPair ?? null,
    );

    const PairCtor =
      getRuntimeOverrides(env)?.WebSocketRequestResponsePair ??
      globalThis.WebSocketRequestResponsePair;
    if (typeof this.ctx.setWebSocketAutoResponse === "function" && PairCtor) {
      this.ctx.setWebSocketAutoResponse(new PairCtor("ping", "pong"));
    }
  }

  _nowMs() {
    const overrides = getRuntimeOverrides(this.env);
    return typeof overrides?.now === "function" ? overrides.now() : Date.now();
  }

  _createWebSocketPair() {
    const overrides = getRuntimeOverrides(this.env);
    if (typeof overrides?.createWebSocketPair === "function") {
      return overrides.createWebSocketPair();
    }
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  }

  _createUpgradeResponse(clientSocket, headers) {
    const overrides = getRuntimeOverrides(this.env);
    if (typeof overrides?.createUpgradeResponse === "function") {
      return overrides.createUpgradeResponse(clientSocket, headers);
    }
    return new Response(null, { status: 101, webSocket: clientSocket, headers });
  }

  _readAttachment(ws) {
    try {
      const att = ws.deserializeAttachment();
      if (!att || typeof att !== "object" || typeof att.deviceId !== "string") return null;
      return att;
    } catch {
      return null;
    }
  }

  _saveAttachment(ws, attachment) {
    ws.serializeAttachment(attachment);
  }

  _getAllSocketEntries() {
    const sockets = this.ctx.getWebSockets();
    const entries = [];
    for (const ws of sockets) {
      const attachment = this._readAttachment(ws);
      if (!attachment) {
        safeCloseSocket(ws, WS_CLOSE_POLICY_VIOLATION, "missing_attachment");
        continue;
      }
      entries.push({ ws, attachment });
    }
    return entries;
  }

  _collectHealthyActiveByDevice(nowMs) {
    const nowSec = Math.floor(nowMs / 1000);
    const byDevice = new Map();

    for (const { ws, attachment } of this._getAllSocketEntries()) {
      if (!isSignalEnabledForUser(this.env, attachment.userId)) {
        this._abortPairsAndNotify(
          this.store.takePairSessionsForDevice(attachment.deviceId, {
            connEpoch: attachment.connEpoch,
          }),
          "signal_disabled",
          nowMs,
          attachment.deviceId,
        );
        safeCloseSocket(ws, WS_CLOSE_SIGNAL_DISABLED, "signal_disabled");
        continue;
      }

      const currentEpoch = this.store.getCurrentConnEpoch(attachment.deviceId);
      if (attachment.connEpoch < currentEpoch) {
        safeCloseSocket(ws, WS_CLOSE_REPLACED_BY_NEWER, "replaced_by_newer_connection");
        continue;
      }
      if (nowSec >= Number(attachment.tokenExpSec || 0)) {
        safeCloseSocket(ws, WS_CLOSE_SESSION_REVOKED, "token_expired");
        this._abortPairsAndNotify(
          this.store.takePairSessionsForDevice(attachment.deviceId, {
            connEpoch: attachment.connEpoch,
          }),
          "peer_token_expired",
          nowMs,
          attachment.deviceId,
        );
        continue;
      }
      const revoked = this.store.findRevocation({
        userId: attachment.userId,
        sessionId: attachment.sessionId,
        deviceId: attachment.deviceId,
        sessionCreatedAt: attachment.sessionCreatedAt,
        tokenIatSec: attachment.tokenIatSec,
        nowMs,
      });
      if (revoked) {
        const closeCode =
          revoked.reason === "account_disabled"
            ? WS_CLOSE_ACCOUNT_DISABLED
            : WS_CLOSE_SESSION_REVOKED;
        safeCloseSocket(ws, closeCode, revoked.reason);
        this._abortPairsAndNotify(
          this.store.takePairSessionsForDevice(attachment.deviceId, {
            connEpoch: attachment.connEpoch,
          }),
          "peer_revoked",
          nowMs,
          attachment.deviceId,
        );
        continue;
      }
      const effectiveLastSeenAt = getEffectiveLastSeenAt(this.ctx, ws, attachment);
      if (nowMs - effectiveLastSeenAt > SIGNAL_ONLINE_TIMEOUT_MS) {
        safeCloseSocket(ws, WS_CLOSE_KEEPALIVE_TIMEOUT, "keepalive_timeout");
        this._abortPairsAndNotify(
          this.store.takePairSessionsForDevice(attachment.deviceId, {
            connEpoch: attachment.connEpoch,
          }),
          "peer_timeout",
          nowMs,
          attachment.deviceId,
        );
        continue;
      }

      const prev = byDevice.get(attachment.deviceId);
      if (!prev) {
        byDevice.set(attachment.deviceId, { ws, attachment, effectiveLastSeenAt });
      } else if (attachment.connEpoch > prev.attachment.connEpoch) {
        safeCloseSocket(prev.ws, WS_CLOSE_REPLACED_BY_NEWER, "replaced_by_newer_connection");
        byDevice.set(attachment.deviceId, { ws, attachment, effectiveLastSeenAt });
      } else {
        safeCloseSocket(ws, WS_CLOSE_REPLACED_BY_NEWER, "replaced_by_newer_connection");
      }
    }

    return byDevice;
  }

  _broadcastToOthers(excludeDeviceId, payload, nowMs) {
    const active = this._collectHealthyActiveByDevice(nowMs);
    for (const [deviceId, entry] of active.entries()) {
      if (deviceId === excludeDeviceId) continue;
      safeSendJson(entry.ws, payload);
    }
  }

  _abortPairsAndNotify(pairSessions, reason, nowMs, excludeDeviceId = null) {
    if (!pairSessions || pairSessions.length === 0) return;
    const sockets = this._getAllSocketEntries();
    for (const pair of pairSessions) {
      for (const { ws, attachment } of sockets) {
        if (excludeDeviceId && attachment.deviceId === excludeDeviceId) continue;
        const isFrom =
          attachment.deviceId === pair.fromDeviceId && attachment.connEpoch === pair.fromConnEpoch;
        const isTo =
          attachment.deviceId === pair.toDeviceId && attachment.connEpoch === pair.toConnEpoch;
        if (isFrom || isTo) {
          safeSendJson(ws, {
            type: "pair_aborted",
            requestId: pair.requestId,
            reason,
            serverTime: nowMs,
          });
        }
      }
    }
  }

  _applySocketD1Failure(ws, attachment, d1, nowMs) {
    const kind = d1.revokeScope === "user" ? "user" : "session";
    const targetId = kind === "user" ? attachment.userId : attachment.sessionId;
    this.store.recordRevocation({
      kind,
      targetId,
      revokedAt: nowMs,
      expiresAt: nowMs + getSignalRevocationRetentionMs(this.env),
      reason: d1.error || "session_revoked",
    });
    const closeCode =
      d1.error === "account_disabled"
        ? WS_CLOSE_ACCOUNT_DISABLED
        : d1.error === "device_session_superseded"
          ? WS_CLOSE_REPLACED_BY_NEWER
          : WS_CLOSE_SESSION_REVOKED;
    safeCloseSocket(ws, closeCode, d1.error || "session_revoked");
    this._abortPairsAndNotify(
      this.store.takePairSessionsForDevice(attachment.deviceId, {
        connEpoch: attachment.connEpoch,
      }),
      d1.error === "device_session_superseded" ? "peer_reconnected" : "peer_revoked",
      nowMs,
      attachment.deviceId,
    );
    const hasNewerLiveSocket = this._getAllSocketEntries().some(
      (entry) =>
        entry.ws !== ws &&
        entry.attachment.deviceId === attachment.deviceId &&
        entry.attachment.connEpoch > attachment.connEpoch,
    );
    if (!hasNewerLiveSocket) {
      this._broadcastToOthers(
        attachment.deviceId,
        {
          type: "device_offline",
          deviceId: attachment.deviceId,
          reason: d1.error === "device_session_superseded" ? "superseded" : "revoked",
          serverTime: nowMs,
        },
        nowMs,
      );
    }
    return { ok: false, error: d1.error || "session_revoked" };
  }

  async _verifySocketActiveInD1(ws, attachment, nowMs, { force = false } = {}) {
    if (!this.env?.DB) return { ok: true };
    if (!force && nowMs - Number(attachment.authCheckedAt || 0) < SIGNAL_AUTH_RECHECK_INTERVAL_MS) {
      return { ok: true };
    }
    const d1 = await checkSessionActiveInD1(this.env.DB, {
      userId: attachment.userId,
      sessionId: attachment.sessionId,
      deviceId: attachment.deviceId,
      nowMs,
    });
    if (d1.ok) {
      attachment.authCheckedAt = nowMs;
      this._saveAttachment(ws, attachment);
      return { ok: true };
    }
    return this._applySocketD1Failure(ws, attachment, d1, nowMs);
  }

  async _reconcileActiveSocketsWithD1(nowMs) {
    const active = this._collectHealthyActiveByDevice(nowMs);
    if (active.size === 0 || !this.env?.DB) {
      return { verified: active, kickedSockets: 0 };
    }

    const activeEntries = [...active.values()];
    const userId = activeEntries[0].attachment.userId;
    const batchResults = await checkSessionsActiveBatchInD1(this.env.DB, {
      userId,
      entries: activeEntries.map((entry) => ({
        deviceId: entry.attachment.deviceId,
        sessionId: entry.attachment.sessionId,
      })),
      nowMs,
    });

    let kickedSockets = 0;
    const verified = new Map();
    for (const [deviceId, entry] of active.entries()) {
      const check = batchResults.get(deviceId) ?? {
        ok: false,
        error: "session_revoked",
        revokeScope: "session",
      };
      if (check.ok) {
        entry.attachment.authCheckedAt = nowMs;
        this._saveAttachment(entry.ws, entry.attachment);
        verified.set(deviceId, entry);
      } else {
        this._applySocketD1Failure(entry.ws, entry.attachment, check, nowMs);
        kickedSockets += 1;
      }
    }
    return { verified, kickedSockets };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const nowMs = this._nowMs();
    const userId = (request.headers.get("x-signal-user-id") || "").trim();
    if (!userId) {
      return jsonResponse(400, { ok: false, error: "missing_user_id" });
    }
    if (!this.store.pinAndVerifyOwnerUserId(userId)) {
      return jsonResponse(403, { ok: false, error: "cross_account_do_mismatch" });
    }

    if (url.pathname === "/internal/ws") {
      return this._handleWebSocketUpgrade(request, userId, nowMs);
    }
    if (url.pathname === "/internal/devices") {
      return this._handleInternalListDevices(nowMs);
    }
    if (url.pathname === "/internal/revoke") {
      return this._handleInternalRevoke(request, userId, nowMs);
    }
    if (url.pathname === "/internal/reconcile") {
      const { verified, kickedSockets } = await this._reconcileActiveSocketsWithD1(nowMs);
      return jsonResponse(200, {
        ok: true,
        kickedSockets,
        activeSockets: verified.size,
        serverTime: nowMs,
      });
    }
    return jsonResponse(404, { ok: false, error: "not_found" });
  }

  _handleWebSocketUpgrade(request, userId, nowMs) {
    const upgradeHeader = (request.headers.get("upgrade") || "").toLowerCase();
    if (upgradeHeader !== "websocket") {
      return jsonResponse(426, { ok: false, error: "upgrade_required" });
    }

    const sessionId = (request.headers.get("x-signal-session-id") || "").trim();
    const deviceId = (request.headers.get("x-signal-device-id") || "").trim();
    const tokenIatSec = Number.parseInt(request.headers.get("x-signal-token-iat") || "0", 10);
    const tokenExpSec = Number.parseInt(request.headers.get("x-signal-token-exp") || "0", 10);
    const sessionCreatedAt = Number.parseInt(
      request.headers.get("x-signal-session-created-at") || "0",
      10,
    );
    const sessionRowId = Number.parseInt(request.headers.get("x-signal-session-rowid") || "0", 10);
    const selectedProtocol = (request.headers.get("x-signal-selected-protocol") || "").trim();

    if (
      !sessionId ||
      !deviceId ||
      !Number.isFinite(tokenExpSec) ||
      tokenExpSec <= Math.floor(nowMs / 1000)
    ) {
      return jsonResponse(401, { ok: false, error: "invalid_signal_claims" });
    }

    const revoked = this.store.findRevocation({
      userId,
      sessionId,
      deviceId,
      sessionCreatedAt,
      tokenIatSec,
      nowMs,
    });
    if (revoked) {
      const status = revoked.reason === "account_disabled" ? 403 : 401;
      return jsonResponse(status, { ok: false, error: revoked.reason });
    }

    const active = this._collectHealthyActiveByDevice(nowMs);
    if (!active.has(deviceId) && active.size >= SIGNAL_MAX_DEVICES_PER_USER) {
      return jsonResponse(429, { ok: false, error: "too_many_active_devices" });
    }

    const epochClaim = this.store.allocateNextConnEpoch(deviceId, nowMs, {
      sessionId,
      sessionCreatedAt,
      sessionRowId,
    });
    if (!epochClaim.ok) {
      return jsonResponse(409, { ok: false, error: epochClaim.error });
    }
    const connEpoch = epochClaim.connEpoch;

    // Immediately replace any existing socket for the same deviceId.
    for (const { ws, attachment } of this._getAllSocketEntries()) {
      if (attachment.deviceId === deviceId && attachment.connEpoch < connEpoch) {
        safeCloseSocket(ws, WS_CLOSE_REPLACED_BY_NEWER, "replaced_by_newer_connection");
        this._abortPairsAndNotify(
          this.store.takePairSessionsForDevice(deviceId, { connEpoch: attachment.connEpoch }),
          "peer_reconnected",
          nowMs,
          deviceId,
        );
      }
    }

    const [client, server] = this._createWebSocketPair();
    this.ctx.acceptWebSocket(server, [`dev:${deviceId}`, `sid:${sessionId}`]);

    const attachment = {
      protocolVersion: SIGNAL_PROTOCOL_VERSION,
      userId,
      sessionId,
      deviceId,
      connEpoch,
      tokenIatSec,
      tokenExpSec,
      sessionCreatedAt,
      sessionRowId,
      connectedAt: nowMs,
      lastSeenAt: nowMs,
      authCheckedAt: nowMs,
      profile: null,
    };
    this._saveAttachment(server, attachment);

    safeSendJson(server, {
      type: "welcome",
      protocolVersion: SIGNAL_PROTOCOL_VERSION,
      userId,
      deviceId,
      sessionId,
      connEpoch,
      serverTime: nowMs,
      keepaliveIntervalMs: SIGNAL_KEEPALIVE_INTERVAL_MS,
      onlineTimeoutMs: SIGNAL_ONLINE_TIMEOUT_MS,
      directoryRenewIntervalMs: SIGNAL_DIRECTORY_RENEW_INTERVAL_MS,
    });

    const responseHeaders = new Headers();
    if (selectedProtocol) {
      responseHeaders.set("sec-websocket-protocol", selectedProtocol);
    }
    return this._createUpgradeResponse(client, responseHeaders);
  }

  async _handleInternalListDevices(nowMs) {
    const { verified } = await this._reconcileActiveSocketsWithD1(nowMs);
    const devices = [];
    for (const entry of verified.values()) {
      devices.push(formatLiveDevice(entry.attachment, entry.effectiveLastSeenAt));
    }
    devices.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.deviceId.localeCompare(b.deviceId));
    return jsonResponse(200, {
      ok: true,
      serverTime: nowMs,
      devices,
      knownRoles: this.store.getKnownDeviceRoles(),
    });
  }

  async _handleInternalRevoke(request, userId, nowMs) {
    const body = await readJsonBody(request);
    if (body.errorStatus) {
      return jsonResponse(body.errorStatus, { ok: false, error: body.error });
    }
    const scope = typeof body.data.scope === "string" ? body.data.scope : "device";
    const deviceId = typeof body.data.deviceId === "string" ? body.data.deviceId.trim() : "";
    const sessionId = typeof body.data.sessionId === "string" ? body.data.sessionId.trim() : "";
    const reason =
      typeof body.data.reason === "string" && body.data.reason.trim()
        ? body.data.reason.trim()
        : "session_revoked";
    const persistTombstone = body.data.persistTombstone !== false;
    const expiresAt = nowMs + getSignalRevocationRetentionMs(this.env);

    if (scope === "user") {
      if (persistTombstone) {
        this.store.recordRevocation({
          kind: "user",
          targetId: userId,
          revokedAt: nowMs,
          expiresAt,
          reason,
        });
      }
    } else if (scope === "session") {
      if (!sessionId) {
        return jsonResponse(400, { ok: false, error: "missing_session_id" });
      }
      // Session-scoped revocation MUST strictly target only this sessionId and never
      // write a device tombstone or affect a freshly re-authenticated session on the same device.
      if (persistTombstone) {
        this.store.recordRevocation({
          kind: "session",
          targetId: sessionId,
          revokedAt: nowMs,
          expiresAt,
          reason,
        });
      }
    } else {
      if (!deviceId && !sessionId) {
        return jsonResponse(400, { ok: false, error: "missing_revoke_target" });
      }
      if (persistTombstone && sessionId) {
        this.store.recordRevocation({
          kind: "session",
          targetId: sessionId,
          revokedAt: nowMs,
          expiresAt,
          reason,
        });
      }
      if (persistTombstone && deviceId) {
        this.store.recordRevocation({
          kind: "device",
          targetId: deviceId,
          revokedAt: nowMs,
          expiresAt,
          reason,
        });
      }
    }

    const closeCode =
      reason === "account_disabled" ? WS_CLOSE_ACCOUNT_DISABLED : WS_CLOSE_SESSION_REVOKED;
    const kickedDeviceIds = new Set();
    let kickedSockets = 0;

    for (const { ws, attachment } of this._getAllSocketEntries()) {
      const match =
        scope === "user"
          ? true
          : scope === "session"
            ? attachment.sessionId === sessionId
            : (Boolean(sessionId) && attachment.sessionId === sessionId) ||
              (Boolean(deviceId) && attachment.deviceId === deviceId);
      if (match) {
        safeCloseSocket(ws, closeCode, reason);
        kickedSockets += 1;
        kickedDeviceIds.add(attachment.deviceId);
      }
    }

    const abortedPairs = [];
    if (scope === "user") {
      abortedPairs.push(...this.store.takeAllPairSessions());
    } else if (scope === "session") {
      abortedPairs.push(...this.store.takePairSessionsForSession(sessionId));
    } else {
      if (sessionId) abortedPairs.push(...this.store.takePairSessionsForSession(sessionId));
      if (deviceId) abortedPairs.push(...this.store.takePairSessionsForDevice(deviceId));
    }
    this._abortPairsAndNotify(abortedPairs, "peer_revoked", nowMs);

    if (scope !== "user") {
      for (const kickedDevId of kickedDeviceIds) {
        this._broadcastToOthers(
          kickedDevId,
          { type: "device_offline", deviceId: kickedDevId, reason, serverTime: nowMs },
          nowMs,
        );
      }
    }

    return jsonResponse(200, {
      ok: true,
      kickedSockets,
      abortedPairs: abortedPairs.length,
      serverTime: nowMs,
    });
  }

  async webSocketMessage(ws, rawMessage) {
    const nowMs = this._nowMs();
    const attachment = this._readAttachment(ws);
    if (!attachment) {
      safeCloseSocket(ws, WS_CLOSE_POLICY_VIOLATION, "missing_attachment");
      return;
    }

    if (typeof rawMessage === "string" && rawMessage === "ping") {
      attachment.lastSeenAt = nowMs;
      this._saveAttachment(ws, attachment);
      try {
        ws.send("pong");
      } catch {
        // ignore
      }
      return;
    }

    if (!isSignalEnabledForUser(this.env, attachment.userId)) {
      this._abortPairsAndNotify(
        this.store.takePairSessionsForDevice(attachment.deviceId, {
          connEpoch: attachment.connEpoch,
        }),
        "signal_disabled",
        nowMs,
        attachment.deviceId,
      );
      safeCloseSocket(ws, WS_CLOSE_SIGNAL_DISABLED, "signal_disabled");
      return;
    }

    const currentEpoch = this.store.getCurrentConnEpoch(attachment.deviceId);
    if (attachment.connEpoch < currentEpoch) {
      safeCloseSocket(ws, WS_CLOSE_REPLACED_BY_NEWER, "replaced_by_newer_connection");
      return;
    }

    const nowSec = Math.floor(nowMs / 1000);
    if (nowSec >= Number(attachment.tokenExpSec || 0)) {
      safeCloseSocket(ws, WS_CLOSE_SESSION_REVOKED, "token_expired");
      return;
    }

    const revoked = this.store.findRevocation({
      userId: attachment.userId,
      sessionId: attachment.sessionId,
      deviceId: attachment.deviceId,
      sessionCreatedAt: attachment.sessionCreatedAt,
      tokenIatSec: attachment.tokenIatSec,
      nowMs,
    });
    if (revoked) {
      const closeCode =
        revoked.reason === "account_disabled"
          ? WS_CLOSE_ACCOUNT_DISABLED
          : WS_CLOSE_SESSION_REVOKED;
      safeCloseSocket(ws, closeCode, revoked.reason);
      return;
    }

    if (typeof rawMessage !== "string") {
      safeSendJson(ws, { type: "error", code: "invalid_message_format" });
      return;
    }
    if (textEncoder.encode(rawMessage).byteLength > SIGNAL_MAX_MESSAGE_BYTES) {
      safeSendJson(ws, { type: "error", code: "message_too_large" });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawMessage);
    } catch {
      safeSendJson(ws, { type: "error", code: "invalid_json" });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.type !== "string") {
      safeSendJson(ws, { type: "error", code: "invalid_message" });
      return;
    }

    attachment.lastSeenAt = nowMs;
    this._saveAttachment(ws, attachment);

    if (msg.type === "auth_refresh") {
      await this._handleAuthRefresh(ws, attachment, msg, nowMs);
      return;
    }

    const isPairingMsg =
      msg.type === "pair_request" || msg.type === "pair_response" || msg.type === "pair_finalize";
    const senderAuth = await this._verifySocketActiveInD1(ws, attachment, nowMs, {
      force: isPairingMsg,
    });
    if (!senderAuth.ok) {
      return;
    }

    if (msg.type === "register" || msg.type === "update_profile") {
      await this._handleProfileUpdate(ws, attachment, msg, nowMs);
      return;
    }
    if (msg.type === "list_devices") {
      const { verified } = await this._reconcileActiveSocketsWithD1(nowMs);
      const devices = [];
      for (const entry of verified.values()) {
        devices.push(formatLiveDevice(entry.attachment, entry.effectiveLastSeenAt));
      }
      devices.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.deviceId.localeCompare(b.deviceId));
      safeSendJson(ws, { type: "devices", serverTime: nowMs, devices });
      return;
    }
    if (msg.type === "pair_request") {
      await handleDoPairRequest(this._pairingHost(), ws, attachment, msg, nowMs);
      return;
    }
    if (msg.type === "pair_response") {
      await handleDoPairResponse(this._pairingHost(), ws, attachment, msg, nowMs);
      return;
    }
    if (msg.type === "pair_finalize") {
      await handleDoPairFinalize(this._pairingHost(), ws, attachment, msg, nowMs);
      return;
    }
    if (msg.type === "pair_cancel") {
      handleDoPairCancel(this._pairingHost(), ws, attachment, msg, nowMs);
      return;
    }

    safeSendJson(ws, { type: "error", code: "unknown_message_type" });
  }

  async _handleProfileUpdate(ws, attachment, msg, nowMs) {
    const normalized = normalizeDeviceProfile(msg.profile, attachment.profile ?? {});
    if (!normalized.ok) {
      safeSendJson(ws, { type: "error", code: normalized.error });
      return;
    }
    // Enforce unified monotonic D1 session ownership so a superseded older session can NEVER
    // reclaim account_devices.session_id via a delayed register/update_profile frame.
    if (this.env?.DB) {
      const p = normalized.profile;
      const legacyReach =
        p.reachability === "global"
          ? "global"
          : p.reachability === "tailscale" || p.reachability === "lan"
            ? "lan"
            : "none";
      const ownership = await claimOrVerifyDeviceSessionOwnership(this.env.DB, {
        userId: attachment.userId,
        deviceId: attachment.deviceId,
        sessionId: attachment.sessionId,
        sessionCreatedAt: attachment.sessionCreatedAt,
        sessionRowId: attachment.sessionRowId,
        createIfMissing: p.clientRole === "host",
        insertRow:
          p.clientRole === "host"
            ? {
                name: p.name,
                platform: p.platform,
                appVersion: p.appVersion,
                relayHostId: p.relayHostId,
                shareable: p.remoteAccessEnabled ? 1 : 0,
                shareFingerprint: p.shareFingerprint,
                reachability: legacyReach,
              }
            : null,
        nowMs,
      });
      if (!ownership.ok) {
        safeCloseSocket(ws, WS_CLOSE_REPLACED_BY_NEWER, ownership.error);
        return;
      }
    }

    const wasRegistered = Boolean(attachment.profile);
    attachment.profile = normalized.profile;
    attachment.lastSeenAt = nowMs;
    this._saveAttachment(ws, attachment);
    this.store.upsertDeviceRole(attachment.deviceId, normalized.profile.clientRole, nowMs);

    const deviceView = formatLiveDevice(attachment, nowMs);
    safeSendJson(ws, {
      type: msg.type === "register" ? "registered" : "profile_updated",
      deviceId: attachment.deviceId,
      connEpoch: attachment.connEpoch,
      device: deviceView,
      serverTime: nowMs,
    });

    this._broadcastToOthers(
      attachment.deviceId,
      {
        type: wasRegistered ? "device_updated" : "device_online",
        device: deviceView,
        serverTime: nowMs,
      },
      nowMs,
    );
  }

  async _handleAuthRefresh(ws, attachment, msg, nowMs) {
    if (!isSignalEnabledForUser(this.env, attachment.userId)) {
      safeCloseSocket(ws, WS_CLOSE_SIGNAL_DISABLED, "signal_disabled");
      return;
    }
    const token = typeof msg.signalToken === "string" ? msg.signalToken.trim() : "";
    const keyInfo = await this._getSigningKeyInfo(this.env);
    const verified = await verifySignalJwtOnly(token, { env: this.env, keyInfo, nowMs });
    if (
      !verified ||
      verified.userId !== attachment.userId ||
      verified.deviceId !== attachment.deviceId ||
      verified.sessionId !== attachment.sessionId
    ) {
      safeSendJson(ws, { type: "error", code: "invalid_signal_token" });
      return;
    }

    const d1 = await checkSessionActiveInD1(this.env.DB, {
      userId: verified.userId,
      sessionId: verified.sessionId,
      deviceId: verified.deviceId,
      nowMs,
    });
    if (!d1.ok) {
      const closeCode =
        d1.error === "account_disabled"
          ? WS_CLOSE_ACCOUNT_DISABLED
          : d1.error === "device_session_superseded"
            ? WS_CLOSE_REPLACED_BY_NEWER
            : WS_CLOSE_SESSION_REVOKED;
      safeCloseSocket(ws, closeCode, d1.error || "session_revoked");
      return;
    }

    attachment.tokenIatSec = verified.iat;
    attachment.tokenExpSec = verified.exp;
    attachment.authCheckedAt = nowMs;
    attachment.lastSeenAt = nowMs;
    this._saveAttachment(ws, attachment);

    safeSendJson(ws, {
      type: "auth_refreshed",
      expiresAt: verified.exp * 1000,
      serverTime: nowMs,
    });
  }

  _pairingHost() {
    return {
      store: this.store,
      sendJson: safeSendJson,
      collectHealthyActiveByDevice: (nowMs) => this._collectHealthyActiveByDevice(nowMs),
      verifySocketActiveInD1: (ws, attachment, nowMs, opts) =>
        this._verifySocketActiveInD1(ws, attachment, nowMs, opts),
      abortPairsAndNotify: (pairs, reason, nowMs, excludeDeviceId) =>
        this._abortPairsAndNotify(pairs, reason, nowMs, excludeDeviceId),
    };
  }

  webSocketClose(ws, _code, _reason, _wasClean) {
    this._handleSocketClosed(ws);
  }

  webSocketError(ws, _error) {
    this._handleSocketClosed(ws);
  }

  _handleSocketClosed(ws) {
    const nowMs = this._nowMs();
    const attachment = this._readAttachment(ws);
    if (!attachment) return;

    if (!isSignalEnabledForUser(this.env, attachment.userId)) {
      this._abortPairsAndNotify(
        this.store.takePairSessionsForDevice(attachment.deviceId, {
          connEpoch: attachment.connEpoch,
        }),
        "signal_disabled",
        nowMs,
        attachment.deviceId,
      );
      safeCloseSocket(ws, WS_CLOSE_SIGNAL_DISABLED, "signal_disabled");
      return;
    }

    const currentEpoch = this.store.getCurrentConnEpoch(attachment.deviceId);
    const aborted = this.store.takePairSessionsForDevice(attachment.deviceId, {
      connEpoch: attachment.connEpoch,
    });
    this._abortPairsAndNotify(aborted, "peer_disconnected", nowMs, attachment.deviceId);

    // Out-of-order stale close protection: NEVER clobber a newer connEpoch!
    if (attachment.connEpoch < currentEpoch) {
      return;
    }

    // Also guard if another live socket with the same or higher epoch still exists.
    for (const entry of this._getAllSocketEntries()) {
      if (
        entry.ws !== ws &&
        entry.attachment.deviceId === attachment.deviceId &&
        entry.attachment.connEpoch >= attachment.connEpoch
      ) {
        return;
      }
    }

    this._broadcastToOthers(
      attachment.deviceId,
      {
        type: "device_offline",
        deviceId: attachment.deviceId,
        connEpoch: attachment.connEpoch,
        reason: "disconnected",
        serverTime: nowMs,
      },
      nowMs,
    );
  }
}

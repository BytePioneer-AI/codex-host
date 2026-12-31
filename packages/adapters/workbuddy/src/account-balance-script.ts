/**
 * Self-contained credential reader run inside WorkBuddy Desktop's Electron via
 * `--eval` with `ELECTRON_RUN_AS_NODE=1` (or plain Node in tests).
 *
 * Mirrors the native `.info` `ProtectedFieldCodec.open` symmetric envelope format
 * and `normalizeAtRestKeyPayload` key derivation. Reads `CODEXHOST_WB_BALANCE_INFO`
 * from the environment, never prints tokens or stderr details on failure, and only
 * loads `electron_browser_workbuddy_storage.loggerGet()` when an encrypted field
 * envelope is actually present.
 *
 * Kept self-contained because this source is passed to Electron via `--eval`.
 * `credential-bootstrap.ts` is a separate preload script that hands the derived key
 * to the bundled CLI bootstrap socket; this script only decrypts `.info` fields
 * for the read-only balance query and never starts the CLI.
 */
export const WORKBUDDY_BALANCE_INFO_SCRIPT = String.raw`
(() => {
  "use strict";
  const crypto = require("node:crypto");
  const fs = require("node:fs");

  const MAX_INFO_BYTES = 16 * 1024 * 1024;
  const HEADER_SAFE_PATTERN = /^[\x21-\x7e]+$/u;
  const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;

  const fail = () => { throw new Error("wb-balance-info"); };
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const hasExactKeys = (value, expectedSorted) => {
    if (!isObject(value)) return false;
    const keys = Object.keys(value).sort();
    if (keys.length !== expectedSorted.length) return false;
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] !== expectedSorted[i]) return false;
    }
    return true;
  };
  const canonicalBase64 = (value, expectedLength) => {
    if (typeof value !== "string" || value.length === 0) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
    const decoded = Buffer.from(value, "base64");
    if (decoded.toString("base64") !== value) return false;
    return expectedLength === undefined || decoded.length === expectedLength;
  };
  const validHeaderText = (value, maxLength) =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    HEADER_SAFE_PATTERN.test(value);

  const u32 = (value) => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value >>> 0, 0);
    return out;
  };
  const lp = (value) => {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([u32(bytes.length), bytes]);
  };
  const buildAad = (suite, keyId) =>
    Buffer.concat([
      Buffer.from("WB-AAD\0", "ascii"),
      Buffer.from([1]),
      lp("WBEV1"),
      lp("sym-v1"),
      u32(suite),
      lp(keyId),
      Buffer.from([2, 0, 0]),
    ]);

  let cachedKey = null;
  const getKey = () => {
    if (cachedKey) return cachedKey;
    let provider;
    try {
      provider = process._linkedBinding("electron_browser_workbuddy_storage");
    } catch {
      fail();
    }
    if (!provider || typeof provider.loggerGet !== "function") fail();
    let payload;
    try {
      payload = JSON.parse(provider.loggerGet());
    } catch {
      fail();
    }
    if (!isObject(payload) || payload.version !== 1 || typeof payload.atRestSecretKey !== "string") {
      fail();
    }
    const secret = payload.atRestSecretKey;
    if (!canonicalBase64(secret, 32)) fail();
    const decoded = Buffer.from(secret, "base64");
    const allZero = decoded.every((byte) => byte === 0);
    decoded.fill(0);
    if (allZero) fail();
    // Native normalizeAtRestKeyPayload hashes the base64 text, not the decoded bytes.
    const key = crypto.createHash("sha256").update(secret, "utf8").digest();
    const keyId = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
    cachedKey = { key, keyId };
    return cachedKey;
  };

  const openField = (value) => {
    if (typeof value === "string") return value;
    if (
      !hasExactKeys(value, ["$wbEncrypted", "envelope"]) ||
      value.$wbEncrypted !== 1 ||
      !canonicalBase64(value.envelope)
    ) {
      fail();
    }
    const keyState = getKey();
    let envelope;
    try {
      envelope = JSON.parse(Buffer.from(value.envelope, "base64").toString("utf8"));
    } catch {
      fail();
    }
    if (
      !hasExactKeys(envelope, ["authTag", "ciphertext", "keyId", "nonce", "suite"]) ||
      envelope.suite !== 1 ||
      !Number.isInteger(envelope.suite) ||
      typeof envelope.keyId !== "string" ||
      !KEY_ID_PATTERN.test(envelope.keyId) ||
      envelope.keyId !== keyState.keyId ||
      !canonicalBase64(envelope.nonce, 12) ||
      !canonicalBase64(envelope.authTag, 16) ||
      !(envelope.ciphertext === "" || canonicalBase64(envelope.ciphertext))
    ) {
      fail();
    }
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    let plain;
    try {
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        keyState.key,
        Buffer.from(envelope.nonce, "base64"),
        { authTagLength: 16 },
      );
      decipher.setAAD(buildAad(envelope.suite, envelope.keyId));
      decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
      plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      fail();
    } finally {
      ciphertext.fill(0);
    }
    try {
      return plain.toString("utf8");
    } finally {
      plain.fill(0);
    }
  };

  try {
    const infoPath = process.env.CODEXHOST_WB_BALANCE_INFO;
    if (typeof infoPath !== "string" || !infoPath) fail();
    // Open once and validate/read the same descriptor so a path swap cannot bypass
    // the regular-file and size checks. O_NOFOLLOW is unavailable on Windows.
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = fs.openSync(infoPath, flags);
    } catch {
      fail();
    }
    let rawText;
    try {
      const stats = fs.fstatSync(fd);
      if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_INFO_BYTES) fail();
      const buffer = Buffer.alloc(stats.size);
      let offset = 0;
      while (offset < stats.size) {
        const read = fs.readSync(fd, buffer, offset, stats.size - offset, offset);
        if (read <= 0) fail();
        offset += read;
      }
      rawText = buffer.toString("utf8");
      buffer.fill(0);
    } finally {
      fs.closeSync(fd);
    }
    const raw = JSON.parse(rawText);
    if (!isObject(raw) || !isObject(raw.auth) || !isObject(raw.account)) fail();

    const token = openField(raw.auth.accessToken);
    if (!validHeaderText(token, 8192)) fail();
    const uid = openField(raw.account.uid);
    if (!validHeaderText(uid, 256)) fail();

    let enterpriseId;
    const rawEnterprise = raw.account.enterpriseId;
    if (rawEnterprise !== undefined && rawEnterprise !== null && rawEnterprise !== "") {
      if (!validHeaderText(rawEnterprise, 256)) fail();
      enterpriseId = rawEnterprise;
    }

    let domain;
    if (raw.auth.domain !== undefined && raw.auth.domain !== null && raw.auth.domain !== "") {
      const decodedDomain = openField(raw.auth.domain);
      if (!validHeaderText(decodedDomain, 256)) fail();
      domain = decodedDomain;
    }

    const output = JSON.stringify({
      token,
      uid,
      ...(enterpriseId ? { enterpriseId } : {}),
      ...(domain ? { domain } : {}),
    });
    if (cachedKey) cachedKey.key.fill(0);
    cachedKey = null;
    process.stdout.write(output);
  } catch {
    if (cachedKey) cachedKey.key.fill(0);
    cachedKey = null;
    try { process.stderr.write("workbuddy-balance-info-failed\n"); } catch {}
    process.exitCode = 1;
  }
})();
`;

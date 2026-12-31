import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import { encode as encodeQr } from "uqr";
import {
  MAX_HTTP_BODY_CHUNK,
  MUX_ACK,
  MUX_HTTP_REQ_BODY,
  MUX_HTTP_REQ_END,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  MUX_PING,
  MUX_PONG,
  MUX_STREAM_RST,
  MUX_WS_BINARY,
  MUX_WS_BINARY_PART,
  MUX_WS_CLOSE,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
  MUX_WS_TEXT_GZIP,
  MUX_WS_TEXT_GZIP_PART,
  MUX_WS_TEXT_PART,
  PACKET_CLIENT_HELLO,
  PACKET_ENCRYPTED_MUX,
  PACKET_RESUME_HELLO,
  PACKET_RESUME_OK,
  PACKET_RESUME_REJECT,
  PACKET_SERVER_HELLO,
  ReplayRingBuffer,
  acceptClientHandshake,
  bytesToBase64Url,
  computeSha256Sri,
  createClientHandshake,
  createResumeHello,
  createResumeOk,
  createResumeReject,
  decodeAckPayload,
  decodeMuxFrame,
  decodePingAckPayload,
  encodeAckPayload,
  encodeMuxFrame,
  encodePongAckPayload,
  encodeUint64BE,
  extractHtmlIntegrityMap,
  fetchWithSriFallback,
  mergeIntegrityMaps,
  parseAndVerifyResumeOk,
  parseResumeHello,
  parseSha256Sri,
  utf8Decode,
  utf8Encode,
  verifyResumeHelloProof,
  verifySha256Sri,
} from "./crypto.js";
import {
  CLOSE_CODE_BAD_REQUEST,
  CLOSE_CODE_OFFLINE,
  CLOSE_CODE_UNAUTHORIZED,
  RECONNECT_DELAYS_MS,
  RelayV2MuxSession,
  buildRelayConnectWsUrl,
  buildRelayInfoUrl,
} from "./mux.js";
import {
  RECONNECT_BANNER_GRACE_MS,
  ShellApp,
  clearAllHosts,
  createProxiedWebSocketClass,
  createProxiedWorkerClass,
  createProxiedXMLHttpRequestClass,
  createSwRegistrationController,
  createTunnelModuleLoader,
  decodeCompactRelayV2Fragment,
  encodeCompactRelayV2Fragment,
  extractDownloadFilename,
  fetchOverSessionNoSw,
  inferHostPlatform,
  installFileUploadHook,
  installNoSwDomProxies,
  isFixedOriginShellLink,
  normalizeRemotePlatform,
  parseFragmentProfile,
  parsePasteInput,
  parseSrcsetCandidates,
  registerAndBindServiceWorker,
  renameHost,
  sanitizeRemoteHostName,
  shouldAdoptAutoHostName,
  shouldProxySameOriginPath,
} from "./boot.js";
import { decodeQrFromRgba, decodeQrMatrix } from "./qr.js";

const WEB_SHELL_DIR = dirname(fileURLToPath(import.meta.url));

describe("Relay v2 WebCrypto E2EE primitives", () => {
  const hostId = "m5q2x7k9n3p8r4t6v2w5y8z1ab";
  const psk = "ch_secret_token_for_e2ee_test_0123456789";

  it("completes 1-RTT P-256 handshake and bidirectional AES-256-GCM mux encryption", async () => {
    const clientHs = await createClientHandshake({ hostId, psk });
    assert.equal(clientHs.clientHello[0], PACKET_CLIENT_HELLO);
    assert.equal(clientHs.clientHello.byteLength, 1 + 65 + 16 + 32);

    const serverMeta = { protocol: 2, appVersion: "0.9.4", hostId };
    const serverHs = await acceptClientHandshake({
      hostId,
      psk,
      clientHello: clientHs.clientHello,
      meta: serverMeta,
    });
    assert.equal(serverHs.serverHello[0], PACKET_SERVER_HELLO);

    const clientResult = await clientHs.finish(serverHs.serverHello);
    assert.deepEqual(clientResult.meta, serverMeta);

    // Client -> Host encrypted frame (seq = 1)
    const c2hPlain = encodeMuxFrame(MUX_HTTP_REQ_HEAD, 7, {
      method: "GET",
      path: "/api/auth/status",
      headers: {},
      hasBody: false,
    });
    const c2hWire = await clientResult.channel.encryptFrame(c2hPlain);
    assert.equal(c2hWire[0], PACKET_ENCRYPTED_MUX);
    const c2hDecrypted = await serverHs.channel.decryptFrame(c2hWire);
    assert.equal(c2hDecrypted.seq, 1n);
    const decodedReq = decodeMuxFrame(c2hDecrypted.plaintext);
    assert.equal(decodedReq.type, MUX_HTTP_REQ_HEAD);
    assert.equal(decodedReq.streamId, 7);
    assert.deepEqual(JSON.parse(utf8Decode(decodedReq.payload)), {
      method: "GET",
      path: "/api/auth/status",
      headers: {},
      hasBody: false,
    });

    // Host -> Client encrypted frame (seq = 1 after meta used seq = 0)
    const h2cPlain = encodeMuxFrame(MUX_HTTP_RES_BODY, 7, new Uint8Array([1, 2, 3, 4]));
    const h2cWire = await serverHs.channel.encryptFrame(h2cPlain);
    const h2cDecrypted = await clientResult.channel.decryptFrame(h2cWire);
    assert.equal(h2cDecrypted.seq, 1n);
    assert.deepEqual(Array.from(decodeMuxFrame(h2cDecrypted.plaintext).payload), [1, 2, 3, 4]);
  });

  it("interoperates byte-for-byte with Node.js node:crypto primitives", async () => {
    const clientHs = await createClientHandshake({ hostId, psk });
    const clientHello = Buffer.from(clientHs.clientHello);
    const clientPub = clientHello.subarray(1, 66);
    const clientNonce = clientHello.subarray(66, 82);
    const clientProof = clientHello.subarray(82, 114);

    // Verify clientProof using Node.js crypto.createHmac
    const pskBuf = Buffer.from(psk, "utf8");
    const expectedClientProof = nodeCrypto
      .createHmac("sha256", pskBuf)
      .update(
        Buffer.concat([
          Buffer.from("ch-v2-c2h|", "utf8"),
          Buffer.from(hostId, "utf8"),
          Buffer.from("|", "utf8"),
          clientPub,
          Buffer.from("|", "utf8"),
          clientNonce,
        ]),
      )
      .digest();
    assert.equal(nodeCrypto.timingSafeEqual(clientProof, expectedClientProof), true);

    // Generate server ECDH + ServerHello using pure Node.js node:crypto
    const serverEcdh = nodeCrypto.createECDH("prime256v1");
    serverEcdh.generateKeys();
    const serverPub = serverEcdh.getPublicKey(null, "uncompressed");
    const serverNonce = nodeCrypto.randomBytes(16);
    const shared = serverEcdh.computeSecret(clientPub);

    const okm = Buffer.from(
      nodeCrypto.hkdfSync(
        "sha256",
        Buffer.concat([shared, pskBuf]),
        Buffer.concat([clientNonce, serverNonce]),
        Buffer.from(`ch-v2-session|${hostId}`, "utf8"),
        64,
      ),
    );
    const keyC2H = okm.subarray(0, 32);
    const keyH2C = okm.subarray(32, 64);

    const serverProof = nodeCrypto
      .createHmac("sha256", pskBuf)
      .update(
        Buffer.concat([
          Buffer.from("ch-v2-h2c|", "utf8"),
          Buffer.from(hostId, "utf8"),
          Buffer.from("|", "utf8"),
          clientPub,
          Buffer.from("|", "utf8"),
          serverPub,
          Buffer.from("|", "utf8"),
          clientNonce,
          Buffer.from("|", "utf8"),
          serverNonce,
        ]),
      )
      .digest();

    const seq0 = Buffer.alloc(8);
    const iv0 = Buffer.concat([Buffer.alloc(4), seq0]);
    const metaJson = Buffer.from(
      JSON.stringify({ protocol: 2, appVersion: "1.2.3-node", hostId }),
      "utf8",
    );
    const cipher0 = nodeCrypto.createCipheriv("aes-256-gcm", keyH2C, iv0);
    cipher0.setAAD(seq0);
    const encMeta = Buffer.concat([
      cipher0.update(metaJson),
      cipher0.final(),
      cipher0.getAuthTag(),
    ]);

    const metaLen = Buffer.alloc(2);
    metaLen.writeUInt16BE(encMeta.length, 0);
    const serverHello = Buffer.concat([
      Buffer.from([PACKET_SERVER_HELLO]),
      serverPub,
      serverNonce,
      serverProof,
      metaLen,
      encMeta,
    ]);

    const { meta, channel } = await clientHs.finish(serverHello);
    assert.deepEqual(meta, { protocol: 2, appVersion: "1.2.3-node", hostId });

    // Encrypt on browser WebCrypto, decrypt with Node.js createDecipheriv
    const wire = Buffer.from(await channel.encryptFrame(utf8Encode("hello-node-crypto")));
    const seq1 = wire.subarray(1, 9);
    assert.equal(seq1.readBigUInt64BE(0), 1n);
    const iv1 = Buffer.concat([Buffer.alloc(4), seq1]);
    const ct = wire.subarray(9, wire.length - 16);
    const tag = wire.subarray(wire.length - 16);
    const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", keyC2H, iv1);
    decipher.setAAD(seq1);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    assert.equal(plain, "hello-node-crypto");
  });

  it("interoperates byte-for-byte with Node.js node:crypto for ResumeHello and ResumeOk HMACs", async () => {
    const clientHs = await createClientHandshake({ hostId, psk });
    const clientHello = Buffer.from(clientHs.clientHello);
    const clientPub = clientHello.subarray(1, 66);
    const clientNonce = clientHello.subarray(66, 82);

    const pskBuf = Buffer.from(psk, "utf8");
    const serverEcdh = nodeCrypto.createECDH("prime256v1");
    serverEcdh.generateKeys();
    const serverPub = serverEcdh.getPublicKey(null, "uncompressed");
    const serverNonce = nodeCrypto.randomBytes(16);
    const shared = serverEcdh.computeSecret(clientPub);

    // 96-byte HKDF expansion: keyC2H (0..32), keyH2C (32..64), resumeKey (64..96)
    const okm = Buffer.from(
      nodeCrypto.hkdfSync(
        "sha256",
        Buffer.concat([shared, pskBuf]),
        Buffer.concat([clientNonce, serverNonce]),
        Buffer.from(`ch-v2-session|${hostId}`, "utf8"),
        96,
      ),
    );
    const keyH2C = okm.subarray(32, 64);
    const nodeResumeKey = okm.subarray(64, 96);
    const tunnelSessionId = nodeCrypto.randomBytes(16).toString("base64url");

    const serverProof = nodeCrypto
      .createHmac("sha256", pskBuf)
      .update(
        Buffer.concat([
          Buffer.from("ch-v2-h2c|", "utf8"),
          Buffer.from(hostId, "utf8"),
          Buffer.from("|", "utf8"),
          clientPub,
          Buffer.from("|", "utf8"),
          serverPub,
          Buffer.from("|", "utf8"),
          clientNonce,
          Buffer.from("|", "utf8"),
          serverNonce,
        ]),
      )
      .digest();

    const seq0 = Buffer.alloc(8);
    const iv0 = Buffer.concat([Buffer.alloc(4), seq0]);
    const metaJson = Buffer.from(
      JSON.stringify({ protocol: 2, appVersion: "1.3.0-node", hostId, tunnelSessionId }),
      "utf8",
    );
    const cipher0 = nodeCrypto.createCipheriv("aes-256-gcm", keyH2C, iv0);
    cipher0.setAAD(seq0);
    const encMeta = Buffer.concat([
      cipher0.update(metaJson),
      cipher0.final(),
      cipher0.getAuthTag(),
    ]);
    const metaLen = Buffer.alloc(2);
    metaLen.writeUInt16BE(encMeta.length, 0);
    const serverHello = Buffer.concat([
      Buffer.from([PACKET_SERVER_HELLO]),
      serverPub,
      serverNonce,
      serverProof,
      metaLen,
      encMeta,
    ]);

    const { meta, resumeKey } = await clientHs.finish(serverHello);
    assert.equal(meta.tunnelSessionId, tunnelSessionId);

    // Browser WebCrypto produces 0x04 ResumeHello -> verify with Node.js node:crypto HMAC.
    const clientLastRecvSeq = 42n;
    const resumeHello = await createResumeHello({
      resumeKey,
      tunnelSessionId,
      lastRecvSeq: clientLastRecvSeq,
    });
    assert.equal(resumeHello.frame[0], PACKET_RESUME_HELLO);
    const parsedHello = parseResumeHello(resumeHello.frame);
    assert.equal(parsedHello.tunnelSessionId, tunnelSessionId);
    assert.equal(parsedHello.lastRecvSeq, clientLastRecvSeq);

    const seqBe = Buffer.alloc(8);
    seqBe.writeBigUInt64BE(clientLastRecvSeq, 0);
    const expectedNodeC2HProof = nodeCrypto
      .createHmac("sha256", nodeResumeKey)
      .update(
        Buffer.concat([
          Buffer.from("codexhost-relay-v2-resume-c2h|", "utf8"),
          Buffer.from(tunnelSessionId, "utf8"),
          Buffer.from("|", "utf8"),
          seqBe,
          Buffer.from("|", "utf8"),
          Buffer.from(parsedHello.clientNonce),
        ]),
      )
      .digest();
    assert.equal(
      nodeCrypto.timingSafeEqual(Buffer.from(parsedHello.proof), expectedNodeC2HProof),
      true,
    );

    // Node.js produces 0x05 ResumeOk -> verify with Browser WebCrypto parseAndVerifyResumeOk.
    const hostLastRecvSeq = 17n;
    const hostSeqBe = Buffer.alloc(8);
    hostSeqBe.writeBigUInt64BE(hostLastRecvSeq, 0);
    const nodeH2CProof = nodeCrypto
      .createHmac("sha256", nodeResumeKey)
      .update(
        Buffer.concat([
          Buffer.from("codexhost-relay-v2-resume-h2c|", "utf8"),
          Buffer.from(tunnelSessionId, "utf8"),
          Buffer.from("|", "utf8"),
          seqBe,
          Buffer.from("|", "utf8"),
          hostSeqBe,
          Buffer.from("|", "utf8"),
          Buffer.from(parsedHello.clientNonce),
        ]),
      )
      .digest();
    const resumeOkFrame = Buffer.concat([
      Buffer.from([PACKET_RESUME_OK]),
      Buffer.from(
        JSON.stringify({
          hostLastRecvSeq: hostLastRecvSeq.toString(),
          proof: nodeH2CProof.toString("base64url"),
        }),
        "utf8",
      ),
    ]);

    const verifiedOk = await parseAndVerifyResumeOk({
      frame: resumeOkFrame,
      resumeKey,
      tunnelSessionId,
      clientLastRecvSeq,
      clientNonce: resumeHello.clientNonce,
    });
    assert.equal(verifiedOk.hostLastRecvSeq, hostLastRecvSeq);

    // Tampered ResumeOk proof must be rejected with AUTH_FAILED.
    const tamperedOk = Buffer.concat([
      Buffer.from([PACKET_RESUME_OK]),
      Buffer.from(
        JSON.stringify({
          hostLastRecvSeq: hostLastRecvSeq.toString(),
          proof: bytesToBase64Url(
            Uint8Array.from(nodeH2CProof, (b, idx) => (idx === 0 ? b ^ 0xff : b)),
          ),
        }),
        "utf8",
      ),
    ]);
    await assert.rejects(
      () =>
        parseAndVerifyResumeOk({
          frame: tamperedOk,
          resumeKey,
          tunnelSessionId,
          clientLastRecvSeq,
          clientNonce: resumeHello.clientNonce,
        }),
      (err) => err.code === "AUTH_FAILED",
    );
  });

  it("rejects wrong PSK on both host and client proof verification", async () => {
    const clientHs = await createClientHandshake({ hostId, psk: "wrong-key" });
    await assert.rejects(
      () =>
        acceptClientHandshake({
          hostId,
          psk,
          clientHello: clientHs.clientHello,
          meta: { protocol: 2, appVersion: "0.9.4", hostId },
        }),
      (err) => err.code === "AUTH_FAILED",
    );

    // Valid clientHello, but tampered serverProof
    const goodClientHs = await createClientHandshake({ hostId, psk });
    const serverHs = await acceptClientHandshake({
      hostId,
      psk,
      clientHello: goodClientHs.clientHello,
      meta: { protocol: 2, appVersion: "0.9.4", hostId },
    });
    const tampered = serverHs.serverHello.slice();
    tampered[1 + 65 + 16 + 3] ^= 0xff;
    await assert.rejects(
      () => goodClientHs.finish(tampered),
      (err) => err.code === "AUTH_FAILED",
    );
  });

  it("rejects replayed, out-of-order, and tampered EncryptedMux frames", async () => {
    const clientHs = await createClientHandshake({ hostId, psk });
    const serverHs = await acceptClientHandshake({
      hostId,
      psk,
      clientHello: clientHs.clientHello,
      meta: { protocol: 2, appVersion: "0.9.4", hostId },
    });
    const { channel: clientChannel } = await clientHs.finish(serverHs.serverHello);
    const serverChannel = serverHs.channel;

    const frame1 = await clientChannel.encryptFrame(utf8Encode("msg-1"));
    const frame2 = await clientChannel.encryptFrame(utf8Encode("msg-2"));
    const frame3 = await clientChannel.encryptFrame(utf8Encode("msg-3"));

    // Skipping seq = 1 (sending frame2 first) must be rejected without advancing watermark
    await assert.rejects(() => serverChannel.decryptFrame(frame2), /Replay|out-of-order/);
    assert.throws(() => serverChannel.beginDecryptFrame(frame2), /Replay|out-of-order/);
    assert.equal(serverChannel.lastRecvSeq, 0n);

    // Tampered frame1 fails AEAD and does NOT advance watermark or poison seen seq
    const tampered1 = frame1.slice();
    tampered1[tampered1.byteLength - 1] ^= 0x01;
    await assert.rejects(() => serverChannel.decryptFrame(tampered1));
    assert.equal(serverChannel.lastRecvSeq, 0n);

    // Genuine frame1 succeeds (seq = 1)
    const dec1 = await serverChannel.decryptFrame(frame1);
    assert.equal(utf8Decode(dec1.plaintext), "msg-1");
    assert.equal(serverChannel.lastRecvSeq, 1n);

    // Replaying frame1 (seq = 1) is rejected
    await assert.rejects(() => serverChannel.decryptFrame(frame1), /Replay|out-of-order/);

    // Skipping seq = 2 (sending frame3 right after frame1) is rejected without advancing watermark
    await assert.rejects(() => serverChannel.decryptFrame(frame3), /Replay|out-of-order/);
    assert.throws(() => serverChannel.beginDecryptFrame(frame3), /Replay|out-of-order/);
    assert.equal(serverChannel.lastRecvSeq, 1n);

    // Genuine frame2 and frame3 succeed in strict contiguous order
    const dec2 = await serverChannel.decryptFrame(frame2);
    assert.equal(utf8Decode(dec2.plaintext), "msg-2");
    const dec3 = await serverChannel.decryptFrame(frame3);
    assert.equal(utf8Decode(dec3.plaintext), "msg-3");
    assert.equal(serverChannel.lastRecvSeq, 3n);

    // Out-of-order older frame1 (seq = 1 < 3) is rejected
    await assert.rejects(() => serverChannel.decryptFrame(frame1), /Replay|out-of-order/);
  });

  it("encodes and decodes all Mux frame types", () => {
    const binaryPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const encoded = encodeMuxFrame(MUX_WS_BINARY, 0x12345678, binaryPayload);
    const decoded = decodeMuxFrame(encoded);
    assert.equal(decoded.type, MUX_WS_BINARY);
    assert.equal(decoded.streamId, 0x12345678);
    assert.deepEqual(Array.from(decoded.payload), [0xde, 0xad, 0xbe, 0xef]);

    const empty = decodeMuxFrame(encodeMuxFrame(MUX_HTTP_REQ_END, 42));
    assert.equal(empty.type, MUX_HTTP_REQ_END);
    assert.equal(empty.streamId, 42);
    assert.equal(empty.payload.byteLength, 0);

    assert.throws(() => decodeMuxFrame(new Uint8Array([1, 2, 3])));
  });
});

describe("Relay v2 URL builders and Mux session manager", () => {
  it("builds connect WebSocket and info URLs preserving ports, IP literals, and prefixes", () => {
    assert.equal(
      buildRelayConnectWsUrl("https://ws.chost.dev", "host123"),
      "wss://ws.chost.dev/v2/connect/host123",
    );
    assert.equal(
      buildRelayConnectWsUrl("https://192.168.1.10:8443/relay-prefix/", "host 1"),
      "wss://192.168.1.10:8443/relay-prefix/v2/connect/host%201",
    );
    assert.equal(
      buildRelayInfoUrl("wss://relay.example.com:9000/edge/"),
      "https://relay.example.com:9000/edge/v2/info",
    );
  });

  it("multiplexes HTTP requests, WebSocket streams, and PING/PONG over an E2EE mock relay", async () => {
    const hostId = "test-host-id-01";
    const psk = "secret-psk-42";
    let serverChannel = null;
    let receivedPong = false;

    class MockWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (!serverChannel) {
          void acceptClientHandshake({
            hostId,
            psk,
            clientHello: bytes,
            meta: { protocol: 2, appVersion: "0.12.0", hostId },
          }).then(({ serverHello, channel }) => {
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }

        void serverChannel.decryptFrame(bytes).then(async ({ plaintext }) => {
          const frame = decodeMuxFrame(plaintext);
          if (frame.type === MUX_HTTP_REQ_HEAD) {
            const head = JSON.parse(utf8Decode(frame.payload));
            this._lastReq = { streamId: frame.streamId, head, chunks: [] };
          } else if (frame.type === MUX_HTTP_REQ_BODY) {
            this._lastReq.chunks.push(frame.payload.slice());
          } else if (frame.type === MUX_HTTP_REQ_END) {
            const total = this._lastReq.chunks.reduce((n, c) => n + c.byteLength, 0);
            const reqBody = new Uint8Array(total);
            let off = 0;
            for (const c of this._lastReq.chunks) {
              reqBody.set(c, off);
              off += c.byteLength;
            }
            const resBody = utf8Encode(
              JSON.stringify({ path: this._lastReq.head.path, echo: utf8Decode(reqBody) }),
            );
            for (const out of [
              encodeMuxFrame(MUX_HTTP_RES_HEAD, frame.streamId, {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
              encodeMuxFrame(MUX_HTTP_RES_BODY, frame.streamId, resBody),
              encodeMuxFrame(MUX_HTTP_RES_END, frame.streamId),
            ]) {
              const enc = await serverChannel.encryptFrame(out);
              this.onmessage?.({
                data: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength),
              });
            }
          } else if (frame.type === MUX_WS_OPEN) {
            const ok = await serverChannel.encryptFrame(
              encodeMuxFrame(MUX_WS_OPEN_OK, frame.streamId, { protocol: "mux.v1" }),
            );
            this.onmessage?.({
              data: ok.buffer.slice(ok.byteOffset, ok.byteOffset + ok.byteLength),
            });
          } else if (frame.type === MUX_WS_TEXT) {
            const echo = await serverChannel.encryptFrame(
              encodeMuxFrame(MUX_WS_TEXT, frame.streamId, `echo:${utf8Decode(frame.payload)}`),
            );
            this.onmessage?.({
              data: echo.buffer.slice(echo.byteOffset, echo.byteOffset + echo.byteLength),
            });
          } else if (frame.type === MUX_WS_CLOSE) {
            const closed = await serverChannel.encryptFrame(
              encodeMuxFrame(MUX_WS_CLOSE, frame.streamId, { code: 1000, reason: "bye" }),
            );
            this.onmessage?.({
              data: closed.buffer.slice(closed.byteOffset, closed.byteOffset + closed.byteLength),
            });
          } else if (frame.type === MUX_PONG) {
            receivedPong = true;
          }
        });
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    let capturedWs = null;
    const states = [];
    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: class extends MockWebSocket {
        constructor(url) {
          super(url);
          capturedWs = this;
        }
      },
      onStateChange: (ev) => states.push(ev.state),
    });

    session.start();
    const meta = await session.waitUntilReady(3000);
    assert.equal(meta.appVersion, "0.12.0");
    assert.deepEqual(states, ["connecting", "handshaking", "ready"]);

    // HTTP Mux test
    const httpRes = await session.fetchOverMux({
      method: "POST",
      path: "/api/echo",
      headers: { "content-type": "text/plain" },
      body: "ping-payload",
    });
    assert.equal(httpRes.status, 200);
    assert.deepEqual(JSON.parse(utf8Decode(httpRes.body)), {
      path: "/api/echo",
      echo: "ping-payload",
    });

    // WS Mux test
    const wsEvents = [];
    await new Promise((resolve) => {
      const wsHandle = session.openWebSocket({
        path: "/api/remote.mux",
        protocols: ["mux.v1"],
        onOpen: (proto) => {
          wsEvents.push(["open", proto]);
          void wsHandle.sendText("hi");
        },
        onMessage: (data) => {
          wsEvents.push(["msg", data]);
          wsHandle.close(1000, "done");
          resolve();
        },
      });
    });
    assert.deepEqual(wsEvents, [
      ["open", "mux.v1"],
      ["msg", "echo:hi"],
    ]);

    // Server PING -> client PONG
    const pingFrame = await serverChannel.encryptFrame(
      encodeMuxFrame(MUX_PING, 0, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
    );
    capturedWs.onmessage?.({
      data: pingFrame.buffer.slice(
        pingFrame.byteOffset,
        pingFrame.byteOffset + pingFrame.byteLength,
      ),
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedPong, true);

    session.close();
  });

  it("handles 4404 offline, 4401 auth-error, and drain transitions deterministically", async () => {
    const seen = [];

    class OfflineWs {
      constructor() {
        this.readyState = 0;
        queueMicrotask(() => {
          this.readyState = 3;
          this.onclose?.({ code: CLOSE_CODE_OFFLINE, reason: "offline" });
        });
      }
      close() {}
    }

    const offlineSession = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId: "offline-host",
      key: "k",
      WebSocketImpl: OfflineWs,
      onStateChange: (ev) => seen.push(ev.state),
    });
    offlineSession.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(offlineSession.state, "offline");
    offlineSession.close();

    const authSeen = [];
    class UnauthWs {
      constructor() {
        this.readyState = 0;
        queueMicrotask(() => {
          this.readyState = 3;
          this.onclose?.({ code: CLOSE_CODE_UNAUTHORIZED, reason: "bad key" });
        });
      }
      close() {}
    }
    const unauthSession = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId: "unauth-host",
      key: "bad",
      WebSocketImpl: UnauthWs,
      onStateChange: (ev) => authSeen.push(ev.state),
    });
    unauthSession.start();
    await assert.rejects(() => unauthSession.waitUntilReady(500), /rejected/i);
    assert.equal(unauthSession.state, "auth-error");
    unauthSession.close();

    const drainSeen = [];
    class DrainWs {
      constructor() {
        this.readyState = 1;
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ type: "drain", retryAfterMs: 500 }) });
          this.onclose?.({ code: 1001, reason: "draining" });
        });
      }
      close() {}
    }
    const drainSession = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId: "drain-host",
      key: "k",
      WebSocketImpl: DrainWs,
      onStateChange: (ev) => drainSeen.push(ev.state),
    });
    drainSession.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(drainSession.state, "draining");
    drainSession.close();
  });

  it("propagates paired.cdnBaseUrl without waiting on /v2/info and handles omission cleanly", async () => {
    const hostId = "cdn-host-01";
    const psk = "secret-psk-cdn";

    async function runWithPairedPayload(pairedPayload) {
      const events = [];
      let serverChannel = null;

      class PairedWs {
        constructor() {
          this.readyState = 0;
          this.binaryType = "arraybuffer";
          queueMicrotask(() => {
            this.readyState = 1;
            this.onopen?.({});
            this.onmessage?.({ data: JSON.stringify(pairedPayload) });
          });
        }
        send(data) {
          if (!serverChannel) {
            void acceptClientHandshake({
              hostId,
              psk,
              clientHello: new Uint8Array(data),
              meta: { protocol: 2, appVersion: "0.14.0", hostId },
            }).then(({ serverHello, channel }) => {
              serverChannel = channel;
              this.onmessage?.({
                data: serverHello.buffer.slice(
                  serverHello.byteOffset,
                  serverHello.byteOffset + serverHello.byteLength,
                ),
              });
            });
          }
        }
        close(code = 1000, reason = "") {
          this.readyState = 3;
          this.onclose?.({ code, reason });
        }
      }

      const session = new RelayV2MuxSession({
        relayUrl: "https://relay.example.test",
        hostId,
        key: psk,
        WebSocketImpl: PairedWs,
        onStateChange: (ev) => events.push(ev),
      });
      session.start();
      await session.waitUntilReady(3000);
      const pairedCdn = session.pairedCdnBaseUrl;
      session.close();
      return { pairedCdn, events };
    }

    const withCdn = await runWithPairedPayload({
      type: "paired",
      cdnBaseUrl: " https://cdn.example.test/releases ",
    });
    assert.equal(withCdn.pairedCdn, "https://cdn.example.test/releases");
    assert.equal(
      withCdn.events.find((e) => e.state === "handshaking")?.pairedCdnBaseUrl,
      "https://cdn.example.test/releases",
    );
    assert.equal(
      withCdn.events.find((e) => e.state === "ready")?.pairedCdnBaseUrl,
      "https://cdn.example.test/releases",
    );

    const withoutCdn = await runWithPairedPayload({ type: "paired" });
    assert.equal(withoutCdn.pairedCdn, "");
    assert.equal(withoutCdn.events.find((e) => e.state === "ready")?.pairedCdnBaseUrl, "");
  });

  it("decrypts burst frames concurrently while delivering them strictly in arrival order", async () => {
    const hostId = "parallel-host-01";
    const psk = "secret-psk-parallel";
    let serverChannel = null;
    let capturedWs = null;

    class BurstWs {
      constructor() {
        capturedWs = this;
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }
      send(data) {
        if (!serverChannel) {
          void acceptClientHandshake({
            hostId,
            psk,
            clientHello: new Uint8Array(data),
            meta: { protocol: 2, appVersion: "0.14.0", hostId },
          }).then(({ serverHello, channel }) => {
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
        }
      }
      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: BurstWs,
    });
    session.start();
    await session.waitUntilReady(3000);

    // Pre-encrypt a 5-frame HTTP response burst (HEAD + 3 BODY chunks + END).
    const streamId = 1;
    const frames = [];
    for (const plain of [
      encodeMuxFrame(MUX_HTTP_RES_HEAD, streamId, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
      encodeMuxFrame(MUX_HTTP_RES_BODY, streamId, utf8Encode("chunk-1|")),
      encodeMuxFrame(MUX_HTTP_RES_BODY, streamId, utf8Encode("chunk-2|")),
      encodeMuxFrame(MUX_HTTP_RES_BODY, streamId, utf8Encode("chunk-3")),
      encodeMuxFrame(MUX_HTTP_RES_END, streamId),
    ]) {
      frames.push(await serverChannel.encryptFrame(plain));
    }

    // Wrap crypto.subtle.decrypt so earlier frames resolve slower than later frames,
    // proving both concurrent dispatch (maxInFlight > 1) and arrival-order delivery.
    const subtle = globalThis.crypto.subtle;
    const origDecrypt = subtle.decrypt.bind(subtle);
    let inFlight = 0;
    let maxInFlight = 0;
    let callIndex = 0;
    const delaysMs = [45, 30, 15, 5, 0];
    subtle.decrypt = async function patchedDecrypt(algorithm, key, data) {
      const idx = callIndex++;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        const delay = delaysMs[idx] ?? 0;
        if (delay > 0) {
          await new Promise((r) => setTimeout(r, delay));
        }
        return await origDecrypt(algorithm, key, data);
      } finally {
        inFlight -= 1;
      }
    };

    try {
      const delivered = [];
      let doneResolve;
      const donePromise = new Promise((resolve) => {
        doneResolve = resolve;
      });
      session.openHttpStream({
        method: "GET",
        path: "/assets/burst.js",
        onHead: (head) => delivered.push(`head:${head.status}`),
        onChunk: (chunk) => delivered.push(utf8Decode(chunk)),
        onEnd: () => {
          delivered.push("end");
          doneResolve();
        },
        onError: (err) => {
          throw err;
        },
      });
      // Let openHttpStream allocate streamId=1 before delivering burst.
      await new Promise((r) => setTimeout(r, 10));

      // Deliver all 5 encrypted frames synchronously back-to-back.
      for (const frame of frames) {
        capturedWs.onmessage?.({
          data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength),
        });
      }

      await donePromise;
      assert.ok(
        maxInFlight >= 4,
        `expected concurrent decrypt dispatch, got maxInFlight=${maxInFlight}`,
      );
      assert.deepEqual(delivered, ["head:200", "chunk-1|", "chunk-2|", "chunk-3", "end"]);

      // Replaying an earlier frame in steady state must reject and close the socket with 4400.
      let closedCode = null;
      const origClose = capturedWs.close.bind(capturedWs);
      capturedWs.close = (code, reason) => {
        closedCode = code;
        origClose(code, reason);
      };
      const replayFrame = frames[0];
      capturedWs.onmessage?.({
        data: replayFrame.buffer.slice(
          replayFrame.byteOffset,
          replayFrame.byteOffset + replayFrame.byteLength,
        ),
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(closedCode, CLOSE_CODE_BAD_REQUEST);
    } finally {
      subtle.decrypt = origDecrypt;
      session.close();
    }
  });

  it("resumes E2EE session across dropped WS with 0ms reconnect, missed-frame replay, and zero inner WS teardown", async () => {
    assert.equal(RECONNECT_DELAYS_MS[0], 0);

    const hostId = "resume-host-01";
    const psk = "secret-psk-resume";
    const tunnelSessionId = bytesToBase64Url(nodeCrypto.randomBytes(16));

    let serverChannel = null;
    let serverResumeKey = null;
    const serverOutboundRing = new ReplayRingBuffer(256 * 1024);
    let serverLastRecvSeq = 0n;
    let activeMockWs = null;
    let connectCount = 0;
    let resumeHelloCount = 0;
    const receivedOnServer = [];

    async function serverEncryptAndBuffer(plainMux, sendNow) {
      const { seq, frame } = await serverChannel.encryptFrameWithSeq(plainMux);
      serverOutboundRing.push(seq, frame);
      if (sendNow && activeMockWs && activeMockWs.readyState === 1) {
        activeMockWs.onmessage?.({
          data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength),
        });
      }
      return frame;
    }

    class ResumableMockWs {
      constructor() {
        connectCount += 1;
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        activeMockWs = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (bytes[0] === PACKET_CLIENT_HELLO) {
          void acceptClientHandshake({
            hostId,
            psk,
            clientHello: bytes,
            meta: { protocol: 2, appVersion: "0.15.0", hostId, tunnelSessionId },
          }).then(({ serverHello, channel, resumeKey }) => {
            serverChannel = channel;
            serverResumeKey = resumeKey;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }
        if (bytes[0] === PACKET_RESUME_HELLO) {
          resumeHelloCount += 1;
          const hello = parseResumeHello(bytes);
          void verifyResumeHelloProof({
            resumeKey: serverResumeKey,
            tunnelSessionId: hello.tunnelSessionId,
            lastRecvSeq: hello.lastRecvSeq,
            clientNonce: hello.clientNonce,
            proof: hello.proof,
          }).then(async (valid) => {
            if (!valid || hello.tunnelSessionId !== tunnelSessionId) {
              const rej = createResumeReject("auth");
              this.onmessage?.({
                data: rej.buffer.slice(rej.byteOffset, rej.byteOffset + rej.byteLength),
              });
              return;
            }
            const replay = serverOutboundRing.getReplayFrames(hello.lastRecvSeq);
            if (!replay.ok) {
              const rej = createResumeReject("overflow");
              this.onmessage?.({
                data: rej.buffer.slice(rej.byteOffset, rej.byteOffset + rej.byteLength),
              });
              return;
            }
            const okFrame = await createResumeOk({
              resumeKey: serverResumeKey,
              tunnelSessionId,
              clientLastRecvSeq: hello.lastRecvSeq,
              hostLastRecvSeq: serverLastRecvSeq,
              clientNonce: hello.clientNonce,
            });
            this.onmessage?.({
              data: okFrame.buffer.slice(
                okFrame.byteOffset,
                okFrame.byteOffset + okFrame.byteLength,
              ),
            });
            for (const pkt of replay.frames) {
              this.onmessage?.({
                data: pkt.buffer.slice(pkt.byteOffset, pkt.byteOffset + pkt.byteLength),
              });
            }
          });
          return;
        }
        if (bytes[0] === PACKET_ENCRYPTED_MUX && serverChannel) {
          void serverChannel.decryptFrame(bytes).then(async ({ seq, plaintext }) => {
            serverLastRecvSeq = seq;
            const frame = decodeMuxFrame(plaintext);
            if (frame.type === MUX_ACK) {
              serverOutboundRing.ack(decodeAckPayload(frame.payload));
            } else if (frame.type === MUX_WS_OPEN) {
              await serverEncryptAndBuffer(
                encodeMuxFrame(MUX_WS_OPEN_OK, frame.streamId, { protocol: "mux.v1" }),
                true,
              );
            } else if (frame.type === MUX_WS_TEXT) {
              const text = utf8Decode(frame.payload);
              receivedOnServer.push(text);
              await serverEncryptAndBuffer(
                encodeMuxFrame(MUX_WS_TEXT, frame.streamId, `reply:${text}`),
                true,
              );
            } else if (frame.type === MUX_PING) {
              const pingAck = decodePingAckPayload(frame.payload);
              if (pingAck) {
                serverOutboundRing.ack(pingAck.lastRecvSeq);
                await serverEncryptAndBuffer(
                  encodeMuxFrame(
                    MUX_PONG,
                    frame.streamId,
                    encodePongAckPayload(serverLastRecvSeq, pingAck.token),
                  ),
                  true,
                );
              }
            }
          });
        }
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const stateEvents = [];
    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: ResumableMockWs,
      onStateChange: (ev) => stateEvents.push(ev),
    });

    session.start();
    await session.waitUntilReady(3000);
    assert.equal(connectCount, 1);

    let wsClosedCount = 0;
    const receivedMessages = [];
    let wsHandle;
    await new Promise((resolve) => {
      wsHandle = session.openWebSocket({
        path: "/api/remote.mux",
        protocols: ["mux.v1"],
        onOpen: () => resolve(),
        onMessage: (msg) => receivedMessages.push(msg),
        onClose: () => {
          wsClosedCount += 1;
        },
      });
    });

    await wsHandle.sendText("before-drop");
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(receivedMessages, ["reply:before-drop"]);

    // Drop the outer WebSocket abruptly; queue 2 server frames AND 1 client frame while detached!
    const droppedWs = activeMockWs;
    activeMockWs = null;
    await serverEncryptAndBuffer(
      encodeMuxFrame(MUX_WS_TEXT, wsHandle.streamId, "missed-server-1"),
      false,
    );
    await serverEncryptAndBuffer(
      encodeMuxFrame(MUX_WS_TEXT, wsHandle.streamId, "missed-server-2"),
      false,
    );

    const dropAt = performance.now();
    droppedWs.readyState = 3;
    droppedWs.onclose?.({ code: 1006, reason: "network dropped" });

    // Send a client message right during the disconnected grace window.
    void wsHandle.sendText("during-drop");

    // Wait for automatic 0 ms reconnect + ResumeOk + missed-frame replay.
    const deadline = Date.now() + 2000;
    while (receivedMessages.length < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const resumeElapsedMs = performance.now() - dropAt;

    assert.equal(wsClosedCount, 0, "inner WebSocket stream MUST NOT close on seamless resume");
    assert.equal(resumeHelloCount, 1, "expected 0x04 ResumeHello on reconnect");
    assert.equal(connectCount, 2);
    assert.ok(
      stateEvents.some((ev) => ev.state === "ready" && ev.resumed === true),
      "expected ready event with resumed=true",
    );
    assert.deepEqual(receivedMessages, [
      "reply:before-drop",
      "missed-server-1",
      "missed-server-2",
      "reply:during-drop",
    ]);
    assert.deepEqual(receivedOnServer, ["before-drop", "during-drop"]);
    assert.ok(
      resumeElapsedMs < 500,
      `expected fast 0ms reconnect resume, took ${resumeElapsedMs}ms`,
    );

    // Active foreground probeLiveness returns true when healthy and recovers when half-open!
    assert.equal(await session.probeLiveness({ timeoutMs: 200 }), true);

    // Simulate half-open silent socket (drop all sends without firing onclose).
    const silentWs = activeMockWs;
    silentWs.send = () => {};
    const probeAlive = await session.probeLiveness({ timeoutMs: 60 });
    assert.equal(probeAlive, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(resumeHelloCount, 2, "half-open probe timeout must trigger ResumeHello reconnect");
    assert.equal(wsClosedCount, 0, "inner WS stream still alive after half-open probe recovery");

    session.close();
  });

  it("falls back cleanly to full ClientHello handshake on 0x06 ResumeReject", async () => {
    const hostId = "reject-host-01";
    const psk = "secret-psk-reject";
    let fullHandshakeCount = 0;
    let resumeRejectCount = 0;
    let activeWs = null;

    class RejectingMockWs {
      constructor() {
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        activeWs = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (bytes[0] === PACKET_RESUME_HELLO) {
          resumeRejectCount += 1;
          const rej = createResumeReject("expired");
          assert.equal(rej[0], PACKET_RESUME_REJECT);
          this.onmessage?.({
            data: rej.buffer.slice(rej.byteOffset, rej.byteOffset + rej.byteLength),
          });
          return;
        }
        if (bytes[0] === PACKET_CLIENT_HELLO) {
          fullHandshakeCount += 1;
          void acceptClientHandshake({
            hostId,
            psk,
            clientHello: bytes,
            meta: {
              protocol: 2,
              appVersion: "0.15.0",
              hostId,
              tunnelSessionId: `sess-${fullHandshakeCount}`,
            },
          }).then(({ serverHello }) => {
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
        }
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const readyEvents = [];
    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: RejectingMockWs,
      onStateChange: (ev) => {
        if (ev.state === "ready") readyEvents.push(ev);
      },
    });

    session.start();
    await session.waitUntilReady(3000);
    assert.equal(fullHandshakeCount, 1);

    // Drop outer WS -> browser tries ResumeHello -> gets ResumeReject -> transparently falls back
    // to fresh P-256 ClientHello on the same socket and reaches ready(resumed=false)!
    activeWs.readyState = 3;
    activeWs.onclose?.({ code: 1006, reason: "dropped" });

    const deadline = Date.now() + 2000;
    while (readyEvents.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(resumeRejectCount, 1);
    assert.equal(fullHandshakeCount, 2);
    assert.equal(readyEvents[1].resumed, false);
    assert.equal(readyEvents[1].meta.tunnelSessionId, "sess-2");
    session.close();
  });
});

describe("Relay v2 SHA-256 SRI verification and E2EE fallback", () => {
  it("computes, parses, and strictly verifies SHA-256 SRI digests", async () => {
    const payload = utf8Encode("export const app = 'authentic';");
    const sri = await computeSha256Sri(payload);
    assert.match(sri, /^sha256-[A-Za-z0-9+/]+=*$/);
    assert.equal(parseSha256Sri(`sha384-ignored ${sri}`), sri);
    assert.equal(await verifySha256Sri(payload, sri), true);

    // Tampering a single bit must fail verification.
    const tampered = payload.slice();
    tampered[0] ^= 0x01;
    assert.equal(await verifySha256Sri(tampered, sri), false);

    // Malformed, empty, or non-sha256 SRI values must never pass.
    assert.equal(await verifySha256Sri(payload, ""), false);
    assert.equal(await verifySha256Sri(payload, "sha256-not-valid-length"), false);
    assert.equal(await verifySha256Sri(payload, "sha512-AAAA"), false);
  });

  it("extracts and merges SRI digests from tunneled HTML and asset-integrity.json", async () => {
    const jsSri = await computeSha256Sri(utf8Encode("console.log('entry');"));
    const cssSri = await computeSha256Sri(utf8Encode("body{margin:0}"));
    const chunkSri = await computeSha256Sri(utf8Encode("export default 42;"));
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="./assets/index-aaa.css" integrity="${cssSri}">
      <link rel="modulepreload" integrity="${chunkSri}" href="/assets/chunk-bbb.js">
      <link rel="stylesheet" href="https://evil.example/a.css" integrity="${cssSri}">
      <script type="module" crossorigin src="/assets/index-aaa.js" integrity="${jsSri}"></script>
    </head><body></body></html>`;

    const fromHtml = extractHtmlIntegrityMap(html);
    assert.deepEqual(fromHtml, {
      "/assets/index-aaa.css": cssSri,
      "/assets/chunk-bbb.js": chunkSri,
      "/assets/index-aaa.js": jsSri,
    });

    const lazySri = await computeSha256Sri(utf8Encode("export const lazy = true;"));
    const merged = mergeIntegrityMaps(fromHtml, {
      "/assets/lazy-ccc.js": lazySri,
      "https://external.example/x.js": lazySri,
      "/assets/bad.js": "sha256-invalid",
    });
    assert.deepEqual(merged, {
      "/assets/index-aaa.css": cssSri,
      "/assets/chunk-bbb.js": chunkSri,
      "/assets/index-aaa.js": jsSri,
      "/assets/lazy-ccc.js": lazySri,
    });
  });

  it("accepts verified direct static fetches and transparently falls back to E2EE on tamper, 404, or missing SRI", async () => {
    const authenticBytes = utf8Encode("export const version = 'v1';");
    const tamperedBytes = utf8Encode("export const version = 'evil';");
    const expectedSri = await computeSha256Sri(authenticBytes);

    const makeResponse = (bytes, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    });

    // 1. Authentic CDN bytes match SHA-256 -> served directly without hitting E2EE fallback.
    let fallbackCalled = 0;
    const directOk = await fetchWithSriFallback({
      directUrl: "https://cdn.example.test/0.14.0/assets/app.js",
      expectedSri,
      directFetch: async () => makeResponse(authenticBytes, 200),
      fallbackFetch: async () => {
        fallbackCalled += 1;
        return makeResponse(authenticBytes, 200);
      },
    });
    assert.equal(directOk.source, "direct");
    assert.equal(directOk.verified, true);
    assert.equal(utf8Decode(new Uint8Array(directOk.body)), "export const version = 'v1';");
    assert.equal(fallbackCalled, 0);

    // 2. Tampered CDN bytes fail SHA-256 -> discarded, mismatch logged, transparently falls back to E2EE tunnel.
    let mismatchEvents = 0;
    const tamperedFallback = await fetchWithSriFallback({
      directUrl: "https://cdn.example.test/0.14.0/assets/app.js",
      expectedSri,
      directFetch: async () => makeResponse(tamperedBytes, 200),
      fallbackFetch: async () => makeResponse(authenticBytes, 200),
      onMismatch: () => {
        mismatchEvents += 1;
      },
    });
    assert.equal(mismatchEvents, 1);
    assert.equal(tamperedFallback.source, "tunnel");
    assert.equal(tamperedFallback.verified, false);
    assert.equal(
      utf8Decode(new Uint8Array(await tamperedFallback.response.arrayBuffer())),
      "export const version = 'v1';",
    );

    // 3. 404 from CDN -> transparently falls back to E2EE tunnel without mismatch warning.
    let mismatchOn404 = 0;
    const notFoundFallback = await fetchWithSriFallback({
      directUrl: "https://cdn.example.test/0.14.0/assets/app.js",
      expectedSri,
      directFetch: async () => makeResponse(new Uint8Array(0), 404),
      fallbackFetch: async () => makeResponse(authenticBytes, 200),
      onMismatch: () => {
        mismatchOn404 += 1;
      },
    });
    assert.equal(mismatchOn404, 0);
    assert.equal(notFoundFallback.source, "tunnel");

    // 4. Missing expected SRI (e.g. dev build) -> skips directFetch entirely and goes straight to E2EE tunnel.
    let directCalledWithoutSri = 0;
    const noSriFallback = await fetchWithSriFallback({
      directUrl: "https://cdn.example.test/0.14.0/assets/app.js",
      expectedSri: null,
      directFetch: async () => {
        directCalledWithoutSri += 1;
        return makeResponse(authenticBytes, 200);
      },
      fallbackFetch: async () => makeResponse(authenticBytes, 200),
    });
    assert.equal(directCalledWithoutSri, 0);
    assert.equal(noSriFallback.source, "tunnel");
  });
});

describe("Relay v2 No-SW upload proxy (fetchOverSessionNoSw, ProxiedXMLHttpRequest, __DSH_FILE_UPLOAD__)", () => {
  const MAX_RELAY_WIRE_FRAME_BYTES = 256 * 1024;

  async function createLoopbackNoSwHarness(onHttpRequest) {
    const hostId = "nosw-upload-host-01";
    const psk = "secret-psk-nosw-upload-0123456789";
    let serverChannel = null;
    const wireFrameSizes = [];
    const reqBodyChunkSizes = [];
    const rstStreams = [];
    const activeStreams = new Map();
    let recvChain = Promise.resolve();

    class HarnessWs {
      constructor() {
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        this.bufferedAmount = 0;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        wireFrameSizes.push(bytes.byteLength);
        assert.ok(
          bytes.byteLength <= MAX_RELAY_WIRE_FRAME_BYTES,
          `wire frame ${bytes.byteLength} exceeded 256 KiB MaxFrameBytes`,
        );
        if (!serverChannel) {
          recvChain = recvChain.then(async () => {
            const { serverHello, channel } = await acceptClientHandshake({
              hostId,
              psk,
              clientHello: bytes,
              meta: { protocol: 2, appVersion: "0.24.0", hostId },
            });
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }
        recvChain = recvChain.then(async () => {
          const { plaintext } = await serverChannel.decryptFrame(bytes);
          const frame = decodeMuxFrame(plaintext);
          if (frame.type === MUX_HTTP_REQ_HEAD) {
            const head = JSON.parse(utf8Decode(frame.payload));
            activeStreams.set(frame.streamId, { head, chunks: [] });
          } else if (frame.type === MUX_HTTP_REQ_BODY) {
            reqBodyChunkSizes.push(frame.payload.byteLength);
            assert.ok(
              frame.payload.byteLength <= MAX_HTTP_BODY_CHUNK,
              `body chunk ${frame.payload.byteLength} exceeded 64 KiB`,
            );
            activeStreams.get(frame.streamId)?.chunks.push(frame.payload.slice());
          } else if (frame.type === MUX_HTTP_REQ_END) {
            const entry = activeStreams.get(frame.streamId);
            activeStreams.delete(frame.streamId);
            if (!entry) return;
            const total = entry.chunks.reduce((sum, c) => sum + c.byteLength, 0);
            const body = new Uint8Array(total);
            let offset = 0;
            for (const c of entry.chunks) {
              body.set(c, offset);
              offset += c.byteLength;
            }
            const reply = await onHttpRequest({
              streamId: frame.streamId,
              method: entry.head.method,
              path: entry.head.path,
              headers: entry.head.headers,
              hasBody: entry.head.hasBody,
              body,
            });
            if (!reply) return;
            const resBody =
              reply.body == null
                ? new Uint8Array(0)
                : reply.body instanceof Uint8Array
                  ? reply.body
                  : utf8Encode(String(reply.body));
            const outFrames = [
              encodeMuxFrame(MUX_HTTP_RES_HEAD, frame.streamId, {
                status: reply.status ?? 200,
                headers: reply.headers ?? { "content-type": "application/json" },
              }),
            ];
            if (resBody.byteLength > 0) {
              outFrames.push(encodeMuxFrame(MUX_HTTP_RES_BODY, frame.streamId, resBody));
            }
            outFrames.push(encodeMuxFrame(MUX_HTTP_RES_END, frame.streamId));
            for (const out of outFrames) {
              const enc = await serverChannel.encryptFrame(out);
              this.onmessage?.({
                data: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength),
              });
            }
          } else if (frame.type === MUX_STREAM_RST) {
            activeStreams.delete(frame.streamId);
            rstStreams.push(frame.streamId);
          }
        });
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: HarnessWs,
    });
    session.start();
    await session.waitUntilReady(3000);
    return { session, wireFrameSizes, reqBodyChunkSizes, rstStreams };
  }

  it("chunks >300 KiB binary uploads and preserves custom headers, FormData boundaries, and typed views in fetchOverSessionNoSw & __DSH_FILE_UPLOAD__", async () => {
    const received = [];
    const harness = await createLoopbackNoSwHarness(async (req) => {
      received.push(req);
      return {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-received-bytes": String(req.body.byteLength),
        },
        body: JSON.stringify({
          ok: true,
          path: req.path,
          bytes: req.body.byteLength,
          contentType: req.headers["content-type"] || "",
          contentLength: req.headers["content-length"] || "",
          fileName: req.headers["x-file-name"] || "",
          sessionId: req.headers["x-session-id"] || "",
        }),
      };
    });

    try {
      // 1. Large 384 KiB binary upload via fetchOverSessionNoSw with custom headers
      const largeBytes = new Uint8Array(384 * 1024 + 137);
      for (let i = 0; i < largeBytes.byteLength; i += 1) {
        largeBytes[i] = (i * 31 + 7) & 0xff;
      }
      const largeBlob = new Blob([largeBytes], { type: "image/png" });
      const uploadRes = await fetchOverSessionNoSw(
        harness.session,
        new URL(
          "https://relay.example.test/api/session/uploadFileBinary?sessionId=s-1&name=big.png&imageMediaType=image/png",
        ),
        {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "X-File-Name": "big.png",
            "X-Session-Id": "s-1",
          },
          body: largeBlob,
        },
        null,
      );
      assert.equal(uploadRes.status, 200);
      const uploadJson = await uploadRes.json();
      assert.equal(uploadJson.bytes, largeBytes.byteLength);
      assert.equal(uploadJson.contentType, "application/octet-stream");
      assert.equal(uploadJson.contentLength, String(largeBytes.byteLength));
      assert.equal(uploadJson.fileName, "big.png");
      assert.equal(uploadJson.sessionId, "s-1");
      assert.ok(harness.reqBodyChunkSizes.length >= 7, "expected >= 7 chunks for 384 KiB upload");
      assert.deepEqual(received[0].body, largeBytes);

      // 2. Multipart FormData upload preserves exact boundary header and file bytes
      const form = new FormData();
      form.append("sessionId", "sess-form-42");
      const formFileBytes = new Uint8Array(nodeCrypto.randomBytes(80 * 1024 + 19));
      form.append("file", new Blob([formFileBytes], { type: "image/webp" }), "clip.webp");
      const formRes = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://relay.example.test/api/multipart"),
        { method: "POST", body: form },
        null,
      );
      assert.equal(formRes.status, 200);
      const formReq = received[1];
      const formCt = formReq.headers["content-type"];
      assert.match(formCt, /^multipart\/form-data;\s*boundary=/i);
      assert.equal(formReq.headers["content-length"], String(formReq.body.byteLength));
      const parsedForm = await new Response(formReq.body, {
        headers: { "content-type": formCt },
      }).formData();
      assert.equal(parsedForm.get("sessionId"), "sess-form-42");
      const parsedBlob = parsedForm.get("file");
      assert.ok(parsedBlob instanceof Blob);
      assert.deepEqual(new Uint8Array(await parsedBlob.arrayBuffer()), formFileBytes);

      // 3. Non-Uint8Array ArrayBufferView (Int16Array slice), URLSearchParams, and ReadableStream
      const backing = new Uint8Array([0x00, 0x01, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]);
      const int16Slice = new Int16Array(backing.buffer, 2, 2); // bytes [0x12, 0x34, 0x56, 0x78]
      await fetchOverSessionNoSw(
        harness.session,
        new URL("https://relay.example.test/api/view"),
        { method: "POST", body: int16Slice },
        null,
      );
      assert.deepEqual(Array.from(received[2].body), [0x12, 0x34, 0x56, 0x78]);

      const usp = new URLSearchParams({ a: "1", b: "two words" });
      await fetchOverSessionNoSw(
        harness.session,
        new URL("https://relay.example.test/api/form-url"),
        { method: "POST", body: usp },
        null,
      );
      assert.equal(
        received[3].headers["content-type"],
        "application/x-www-form-urlencoded;charset=UTF-8",
      );
      assert.equal(utf8Decode(received[3].body), "a=1&b=two+words");

      const streamPart1 = new Uint8Array([10, 20, 30]);
      const streamPart2 = new Uint8Array([40, 50, 60]);
      const readable = new ReadableStream({
        start(controller) {
          controller.enqueue(streamPart1);
          controller.enqueue(streamPart2);
          controller.close();
        },
      });
      await fetchOverSessionNoSw(
        harness.session,
        new URL("https://relay.example.test/api/stream-up"),
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: readable,
        },
        null,
      );
      assert.deepEqual(Array.from(received[4].body), [10, 20, 30, 40, 50, 60]);

      // 4. Pre-Cordis __DSH_FILE_UPLOAD__ hook routes relative upload route over active E2EE session
      const prevLoc = globalThis.location;
      const prevHook = globalThis.__DSH_FILE_UPLOAD__;
      try {
        globalThis.location = new URL("https://relay.example.test/");
        delete globalThis.__DSH_FILE_UPLOAD__;
        installFileUploadHook(() => harness.session);
        assert.equal(typeof globalThis.__DSH_FILE_UPLOAD__?.fetch, "function");
        const hookRes = await globalThis.__DSH_FILE_UPLOAD__.fetch(
          "api/session/uploadFileBinary?sessionId=hook-1&name=pic.png&imageMediaType=image/png",
          {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])]),
          },
        );
        assert.equal(hookRes.status, 200);
        const hookJson = await hookRes.json();
        assert.equal(
          hookJson.path,
          "/api/session/uploadFileBinary?sessionId=hook-1&name=pic.png&imageMediaType=image/png",
        );
        assert.equal(hookJson.bytes, 8);
      } finally {
        if (prevLoc === undefined) delete globalThis.location;
        else globalThis.location = prevLoc;
        if (prevHook === undefined) delete globalThis.__DSH_FILE_UPLOAD__;
        else globalThis.__DSH_FILE_UPLOAD__ = prevHook;
      }
    } finally {
      harness.session.close();
    }
  });

  it("proxies XMLHttpRequest large uploads with upload.onprogress, FormData, responseTypes, abort, and cross-origin fallback", async () => {
    const received = [];
    const harness = await createLoopbackNoSwHarness(async (req) => {
      received.push(req);
      if (req.path === "/api/xhr-hang") {
        // Leave open until aborted by client.
        return null;
      }
      if (req.path === "/api/xhr-binary-res") {
        return {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": "4",
          },
          body: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        };
      }
      return {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-echo-file": req.headers["x-file-name"] || "",
          "x-echo-multi": req.headers["x-multi"] || "",
        },
        body: JSON.stringify({
          ok: true,
          bytes: req.body.byteLength,
          contentType: req.headers["content-type"] || "",
        }),
      };
    });

    const prevLoc = globalThis.location;
    globalThis.location = new URL("https://relay.example.test/");

    let nativeOpenedUrl = "";
    class FakeNativeXhr extends EventTarget {
      constructor() {
        super();
        this.readyState = 0;
        this.status = 0;
        this.statusText = "";
        this.responseType = "";
        this.response = "";
        this.responseText = "";
        this.upload = new EventTarget();
      }
      open(_method, url) {
        nativeOpenedUrl = url;
        this.readyState = 1;
      }
      send() {
        this.readyState = 4;
        this.status = 200;
        this.response = "external-ok";
        this.responseText = "external-ok";
        this.dispatchEvent(new Event("load"));
      }
      abort() {}
      getResponseHeader() {
        return null;
      }
      getAllResponseHeaders() {
        return "";
      }
    }

    try {
      const ProxiedXHR = createProxiedXMLHttpRequestClass(() => harness.session, FakeNativeXhr);

      // 1. Large 320 KiB Blob upload with upload.onprogress, custom headers, readyState transitions, and JSON responseType
      const payload = new Uint8Array(320 * 1024 + 55);
      for (let i = 0; i < payload.byteLength; i += 1) payload[i] = (i * 17 + 3) & 0xff;
      const uploadProgress = [];
      const readyStates = [];
      let uploadLoaded = false;

      const xhrResult = await new Promise((resolve, reject) => {
        const xhr = new ProxiedXHR();
        xhr.responseType = "json";
        xhr.onreadystatechange = () => readyStates.push(xhr.readyState);
        xhr.upload.onprogress = (ev) => {
          uploadProgress.push({
            loaded: ev.loaded,
            total: ev.total,
            computable: ev.lengthComputable,
          });
        };
        xhr.upload.onload = () => {
          uploadLoaded = true;
        };
        xhr.onload = () => resolve(xhr);
        xhr.onerror = () => reject(new Error("XHR failed"));
        xhr.open("POST", "api/session/uploadFileBinary?sessionId=xhr-1");
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.setRequestHeader("X-File-Name", "large.png");
        xhr.setRequestHeader("X-Multi", "a");
        xhr.setRequestHeader("X-Multi", "b");
        xhr.send(new Blob([payload]));
      });

      assert.equal(xhrResult.status, 200);
      assert.equal(xhrResult.statusText, "OK");
      assert.equal(xhrResult.getResponseHeader("x-echo-file"), "large.png");
      assert.equal(xhrResult.getResponseHeader("x-echo-multi"), "a, b");
      assert.ok(xhrResult.getAllResponseHeaders().includes("x-echo-file: large.png"));
      assert.deepEqual(xhrResult.response, {
        ok: true,
        bytes: payload.byteLength,
        contentType: "application/octet-stream",
      });
      assert.deepEqual(received[0].body, payload);
      assert.ok(
        uploadProgress.length >= 6,
        "expected incremental upload progress per 64 KiB chunk",
      );
      assert.equal(uploadProgress.at(-1).loaded, payload.byteLength);
      assert.equal(uploadProgress.at(-1).total, payload.byteLength);
      assert.equal(uploadProgress.at(-1).computable, true);
      assert.equal(uploadLoaded, true);
      assert.ok(readyStates.includes(1));
      assert.ok(readyStates.includes(2));
      assert.ok(readyStates.includes(4));

      // 2. FormData upload via XHR
      const fd = new FormData();
      fd.append("kind", "avatar");
      fd.append("image", new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" }), "a.png");
      const formXhr = await new Promise((resolve, reject) => {
        const xhr = new ProxiedXHR();
        xhr.onload = () => resolve(xhr);
        xhr.onerror = () => reject(new Error("FormData XHR failed"));
        xhr.open("POST", "/api/xhr-form");
        xhr.send(fd);
      });
      assert.equal(formXhr.status, 200);
      const parsedXhrJson = JSON.parse(formXhr.responseText);
      assert.match(parsedXhrJson.contentType, /^multipart\/form-data;\s*boundary=/i);
      const reparsed = await new Response(received[1].body, {
        headers: { "content-type": received[1].headers["content-type"] },
      }).formData();
      assert.equal(reparsed.get("kind"), "avatar");
      assert.deepEqual(
        Array.from(new Uint8Array(await reparsed.get("image").arrayBuffer())),
        [1, 2, 3, 4],
      );

      // 3. responseType = 'arraybuffer' and 'blob'
      const abXhr = await new Promise((resolve, reject) => {
        const xhr = new ProxiedXHR();
        xhr.responseType = "arraybuffer";
        xhr.onload = () => resolve(xhr);
        xhr.onerror = () => reject(new Error("arraybuffer XHR failed"));
        xhr.open("GET", "/api/xhr-binary-res");
        xhr.send();
      });
      assert.ok(abXhr.response instanceof ArrayBuffer);
      assert.deepEqual(Array.from(new Uint8Array(abXhr.response)), [0xde, 0xad, 0xbe, 0xef]);

      const blobXhr = await new Promise((resolve, reject) => {
        const xhr = new ProxiedXHR();
        xhr.responseType = "blob";
        xhr.onload = () => resolve(xhr);
        xhr.onerror = () => reject(new Error("blob XHR failed"));
        xhr.open("GET", "/api/xhr-binary-res");
        xhr.send();
      });
      assert.ok(blobXhr.response instanceof Blob);
      assert.deepEqual(
        Array.from(new Uint8Array(await blobXhr.response.arrayBuffer())),
        [0xde, 0xad, 0xbe, 0xef],
      );

      // 4. abort() cancels active stream with MUX_STREAM_RST
      let abortFired = false;
      let loadendFired = false;
      const abortXhr = new ProxiedXHR();
      abortXhr.onabort = () => {
        abortFired = true;
      };
      abortXhr.onloadend = () => {
        loadendFired = true;
      };
      abortXhr.open("POST", "/api/xhr-hang");
      abortXhr.send("wait");
      await new Promise((r) => setTimeout(r, 25));
      abortXhr.abort();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(abortFired, true);
      assert.equal(loadendFired, true);
      assert.ok(harness.rstStreams.length >= 1, "expected MUX_STREAM_RST on XHR abort");

      // 5. Cross-origin request delegates to NativeXhr instead of E2EE tunnel
      const extXhr = await new Promise((resolve) => {
        const xhr = new ProxiedXHR();
        xhr.onload = () => resolve(xhr);
        xhr.open("GET", "https://cdn.other-origin.test/file.txt");
        xhr.send();
      });
      assert.equal(nativeOpenedUrl, "https://cdn.other-origin.test/file.txt");
      assert.equal(extXhr.responseText, "external-ok");
    } finally {
      if (prevLoc === undefined) delete globalThis.location;
      else globalThis.location = prevLoc;
      harness.session.close();
    }
  });
});

/* ====================== Parity Regression Test Suites ====================== */

function createSwTestSandbox({ fetchImpl, headTimeoutMs = 200, rebindTimeoutMs = 200 } = {}) {
  const listeners = new Map();
  const clientsMap = new Map();
  const openedWindows = [];
  const shownNotifications = [];
  const cacheStorage = new Map();

  const makeCache = (name) => {
    let store = cacheStorage.get(name);
    if (!store) {
      store = new Map();
      cacheStorage.set(name, store);
    }
    return {
      async match(req) {
        const key = typeof req === "string" ? req : req.url;
        const found = store.get(key);
        return found ? found.clone() : undefined;
      },
      async put(req, res) {
        const key = typeof req === "string" ? req : req.url;
        store.set(key, res.clone());
      },
      async keys() {
        return Array.from(store.keys()).map((u) => new Request(u));
      },
      async delete(req) {
        const key = typeof req === "string" ? req : req.url;
        return store.delete(key);
      },
    };
  };

  const sandbox = {
    location: new URL("https://app.chost.dev/sw.js"),
    __CODEXHOST_SW_HEAD_TIMEOUT_MS__: headTimeoutMs,
    __CODEXHOST_SW_REBIND_TIMEOUT_MS__: rebindTimeoutMs,
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    skipWaiting() {
      return Promise.resolve();
    },
    clients: {
      claim: () => Promise.resolve(),
      get: async (id) => clientsMap.get(id),
      matchAll: async () => Array.from(clientsMap.values()),
      openWindow: async (url) => {
        openedWindows.push(url);
        return { url };
      },
    },
    registration: {
      scope: "https://app.chost.dev/",
      showNotification: async (title, opts) => {
        shownNotifications.push({ title, opts });
      },
    },
    caches: {
      open: async (name) => makeCache(name),
      keys: async () => Array.from(cacheStorage.keys()),
      delete: async (name) => cacheStorage.delete(name),
    },
    fetch: fetchImpl || (async () => new Response("unexpected origin fetch", { status: 404 })),
    Response,
    Request,
    Headers,
    URL,
    Blob,
    ReadableStream,
    DecompressionStream,
    TextEncoder,
    TextDecoder,
    DOMException,
    Uint8Array,
    ArrayBuffer,
    Error,
    Promise,
    Map,
    Set,
    Date,
    console,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    setTimeout,
    clearTimeout,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const swCode = readFileSync(join(WEB_SHELL_DIR, "sw.js"), "utf8");
  vm.runInNewContext(swCode, sandbox, { filename: "sw.js" });

  function createPortPair() {
    let closed = false;
    const port1 = {
      onmessage: null,
      start() {},
      close() {
        closed = true;
      },
      postMessage(msg) {
        if (closed) return;
        queueMicrotask(() => {
          if (!closed) port2.onmessage?.({ data: msg });
        });
      },
    };
    const port2 = {
      onmessage: null,
      start() {},
      close() {
        closed = true;
      },
      postMessage(msg) {
        if (closed) return;
        queueMicrotask(() => {
          if (!closed) port1.onmessage?.({ data: msg });
        });
      },
    };
    return { port1, port2 };
  }

  function addClient(id, { url = "https://app.chost.dev/", onMessage = () => {} } = {}) {
    const messages = [];
    let focused = 0;
    const client = {
      id,
      url,
      messages,
      get focused() {
        return focused;
      },
      async focus() {
        focused += 1;
      },
      postMessage(msg) {
        messages.push(msg);
        onMessage(msg, client);
      },
    };
    clientsMap.set(id, client);
    return client;
  }

  function dispatchMessage(client, data, ports = []) {
    const waited = [];
    const ev = {
      source: client,
      data,
      ports,
      waitUntil(p) {
        waited.push(p);
      },
    };
    for (const fn of listeners.get("message") || []) fn(ev);
    return Promise.all(waited);
  }

  async function dispatchFetch(request, clientId = "") {
    let responded = false;
    let resPromise = null;
    const ev = {
      request,
      clientId,
      resultingClientId: "",
      respondWith(p) {
        responded = true;
        resPromise = Promise.resolve(p);
      },
    };
    for (const fn of listeners.get("fetch") || []) fn(ev);
    return { responded, response: responded ? await resPromise : null };
  }

  async function dispatchEvent(type, payload = {}) {
    const waited = [];
    const ev = {
      ...payload,
      waitUntil(p) {
        waited.push(p);
      },
    };
    for (const fn of listeners.get(type) || []) fn(ev);
    await Promise.all(waited);
  }

  return {
    sandbox,
    clientsMap,
    openedWindows,
    shownNotifications,
    createPortPair,
    addClient,
    dispatchMessage,
    dispatchFetch,
    dispatchEvent,
  };
}

describe("Relay v2 Service Worker per-clientId routing, idle-rebind, Content-Length, and Web Push", () => {
  it("isolates multi-tab tunnels by clientId, survives peer tab unbind, and prunes dead tabs on head timeout", async () => {
    const sw = createSwTestSandbox({ headTimeoutMs: 80 });
    const clientA = sw.addClient("tab-a");
    const clientB = sw.addClient("tab-b");
    const clientDead = sw.addClient("tab-dead");

    const pairA = sw.createPortPair();
    pairA.port1.onmessage = ({ data }) => {
      if (data.type === "HTTP_REQ") {
        pairA.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: { "content-type": "application/json" },
          body: utf8Encode(JSON.stringify({ host: "A", path: data.path })).buffer,
        });
      }
    };
    const pairB = sw.createPortPair();
    pairB.port1.onmessage = ({ data }) => {
      if (data.type === "HTTP_REQ") {
        pairB.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: { "content-type": "application/json" },
          body: utf8Encode(JSON.stringify({ host: "B", path: data.path })).buffer,
        });
      }
    };
    const pairDead = sw.createPortPair();
    // Intentionally never responds to HTTP_REQ to simulate crashed tab / dead MessagePort.

    await sw.dispatchMessage(
      clientA,
      { type: "BIND_TUNNEL", hostId: "host-a", appVersion: "1.0.0" },
      [pairA.port2],
    );
    await sw.dispatchMessage(
      clientB,
      { type: "BIND_TUNNEL", hostId: "host-b", appVersion: "1.0.0" },
      [pairB.port2],
    );
    await sw.dispatchMessage(
      clientDead,
      { type: "BIND_TUNNEL", hostId: "host-dead", appVersion: "1.0.0" },
      [pairDead.port2],
    );

    // 1. Both tabs route strictly to their own host tunnels without cross-talk.
    const resA1 = await sw.dispatchFetch(new Request("https://app.chost.dev/api/whoami"), "tab-a");
    const resB1 = await sw.dispatchFetch(new Request("https://app.chost.dev/api/whoami"), "tab-b");
    assert.deepEqual(await resA1.response.json(), { host: "A", path: "/api/whoami" });
    assert.deepEqual(await resB1.response.json(), { host: "B", path: "/api/whoami" });

    // 2. Closing / unbinding Tab B leaves Tab A completely intact.
    await sw.dispatchMessage(clientB, { type: "UNBIND_TUNNEL" });
    const resA2 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/still-alive"),
      "tab-a",
    );
    assert.deepEqual(await resA2.response.json(), { host: "A", path: "/api/still-alive" });

    // 3. Vanished client whose port stops responding rejects cleanly on head timeout instead of hanging.
    sw.clientsMap.delete("tab-dead");
    const resDead = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/hang"),
      "tab-dead",
    );
    assert.equal(resDead.responded, true);
    assert.equal(resDead.response.status, 503);
    const deadBody = await resDead.response.json();
    assert.match(deadBody.error, /closed|timed out|unavailable/i);
  });

  it("rebinds on SW idle-kill for non-shell static assets, forwards index search, and supports /preview & /codexhost-settings.js CDN+CAS", async () => {
    const cdnHits = [];
    const settingsJs = "globalThis.__settingsLoaded = true;";
    const settingsSri = await computeSha256Sri(utf8Encode(settingsJs));
    const excelWorkerJs = "self.onmessage = () => {};";
    const excelSri = await computeSha256Sri(utf8Encode(excelWorkerJs));

    const sw = createSwTestSandbox({
      fetchImpl: async (url) => {
        cdnHits.push(url);
        if (url.endsWith("/codexhost-settings.js")) {
          return new Response(settingsJs, {
            status: 200,
            headers: { "content-type": "text/javascript" },
          });
        }
        if (url.endsWith("/preview/excel.worker.js")) {
          return new Response(excelWorkerJs, {
            status: 200,
            headers: { "content-type": "text/javascript" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const tunnelPaths = [];
    const tabC = sw.addClient("tab-c", {
      onMessage(msg, client) {
        if (msg.type === "SW_NEED_BIND") {
          const pair = sw.createPortPair();
          pair.port1.onmessage = ({ data }) => {
            if (data.type !== "HTTP_REQ") return;
            tunnelPaths.push(data.path);
            pair.port1.postMessage({
              id: data.id,
              ok: true,
              status: 200,
              headers: { "content-type": "text/plain" },
              body: utf8Encode(`tunnel:${data.path}`).buffer,
            });
          };
          void sw.dispatchMessage(
            client,
            {
              type: "BIND_TUNNEL",
              hostId: "host-c",
              appVersion: "2.0.0",
              cdnBaseUrl: "https://cdn.example.test",
              assetIntegrity: {
                "/codexhost-settings.js": settingsSri,
                "/preview/excel.worker.js": excelSri,
              },
            },
            [pair.port2],
          );
        }
      },
    });

    // 1. Before any BIND_TUNNEL (simulating SW idle-kill), fetching /assets/lazy.js triggers SW_NEED_BIND for tab-c.
    const lazyRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/assets/lazy.js"),
      "tab-c",
    );
    assert.equal(lazyRes.responded, true);
    assert.equal(lazyRes.response.status, 200);
    assert.equal(await lazyRes.response.text(), "tunnel:/assets/lazy.js");
    assert.ok(tabC.messages.some((m) => m.type === "SW_NEED_BIND"));

    // 2. /__codexhost_app_index__?extensions=off forwards query string to /index.html?extensions=off.
    const idxRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/__codexhost_app_index__?extensions=off"),
      "tab-c",
    );
    assert.equal(await idxRes.response.text(), "tunnel:/index.html?extensions=off");

    // 3. /plugins/shell-events is treated as dynamic tunnel endpoint.
    const shellEventsRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/plugins/shell-events"),
      "tab-c",
    );
    assert.equal(await shellEventsRes.response.text(), "tunnel:/plugins/shell-events");

    // 4. /codexhost-settings.js (with SRI) and /preview/excel.worker.js use CDN + CAS.
    const settingsRes1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/codexhost-settings.js"),
      "tab-c",
    );
    assert.equal(settingsRes1.response.headers.get("x-codexhost-asset-source"), "cdn");
    assert.equal(await settingsRes1.response.text(), settingsJs);

    const previewRes1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/preview/excel.worker.js"),
      "tab-c",
    );
    assert.equal(previewRes1.response.headers.get("x-codexhost-asset-source"), "cdn");
    assert.equal(await previewRes1.response.text(), excelWorkerJs);

    // Second fetch hits CAS without hitting CDN again.
    const hitsBefore = cdnHits.length;
    const settingsRes2 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/codexhost-settings.js"),
      "tab-c",
    );
    assert.equal(await settingsRes2.response.text(), settingsJs);
    assert.equal(cdnHits.length, hitsBefore);
  });

  it("preserves Content-Length on 206/HEAD/uncompressed responses and strips it only when decompressing gzip", async () => {
    const sw = createSwTestSandbox();
    const client = sw.addClient("tab-cl");
    const pair = sw.createPortPair();
    const rawText = "hello compressed world ".repeat(40);
    const gzBytes = gzipSync(Buffer.from(rawText, "utf8"));

    pair.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      if (data.path === "/api/range") {
        const body = utf8Encode("part");
        pair.port1.postMessage({
          id: data.id,
          ok: true,
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": "bytes 0-3/100",
            "content-length": "4",
          },
          body: body.buffer,
        });
      } else if (data.method === "HEAD") {
        pair.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": "987654",
          },
          body: new ArrayBuffer(0),
        });
      } else if (data.path === "/api/gzipped") {
        const copy = new Uint8Array(gzBytes);
        pair.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: {
            "content-type": "text/plain",
            "content-encoding": "gzip",
            "content-length": String(copy.byteLength),
          },
          body: copy.buffer,
        });
      }
    };

    await sw.dispatchMessage(client, { type: "BIND_TUNNEL", appVersion: "1.0.0" }, [pair.port2]);

    const rangeRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/range", { headers: { range: "bytes=0-3" } }),
      "tab-cl",
    );
    assert.equal(rangeRes.response.status, 206);
    assert.equal(rangeRes.response.headers.get("content-length"), "4");
    assert.equal(rangeRes.response.headers.get("content-range"), "bytes 0-3/100");
    assert.equal(await rangeRes.response.text(), "part");

    const headRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/file", { method: "HEAD" }),
      "tab-cl",
    );
    assert.equal(headRes.response.status, 200);
    assert.equal(headRes.response.headers.get("content-length"), "987654");

    const gzRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/gzipped"),
      "tab-cl",
    );
    assert.equal(gzRes.response.status, 200);
    assert.equal(gzRes.response.headers.get("content-encoding"), null);
    assert.equal(gzRes.response.headers.get("content-length"), null);
    assert.equal(await gzRes.response.text(), rawText);
  });

  it("displays Web Push notifications and focuses matching host tab or opens URL on notificationclick", async () => {
    const sw = createSwTestSandbox();
    const tabA = sw.addClient("tab-a");
    const tabB = sw.addClient("tab-b");
    const pairA = sw.createPortPair();
    const pairB = sw.createPortPair();
    await sw.dispatchMessage(tabA, { type: "BIND_TUNNEL", hostId: "host-a" }, [pairA.port2]);
    await sw.dispatchMessage(tabB, { type: "BIND_TUNNEL", hostId: "host-b" }, [pairB.port2]);

    await sw.dispatchEvent("push", {
      data: {
        json: () => ({
          title: "Approval needed",
          body: "Run build command?",
          tag: "approval-1",
          kind: "approval",
          sessionId: "sess-9",
          roomId: "room-2",
          hostId: "host-b",
          url: "/#session=sess-9",
        }),
      },
    });
    assert.equal(sw.shownNotifications.length, 1);
    const shown = sw.shownNotifications[0];
    assert.equal(shown.title, "Approval needed");
    assert.equal(shown.opts.requireInteraction, true);
    assert.equal(shown.opts.data.hostId, "host-b");
    assert.equal(shown.opts.data.sessionId, "sess-9");
    assert.equal(shown.opts.data.url, "/?hostId=host-b#session=sess-9");

    let closedCount = 0;
    await sw.dispatchEvent("notificationclick", {
      notification: {
        data: shown.opts.data,
        close: () => {
          closedCount += 1;
        },
      },
    });
    assert.equal(closedCount, 1);
    assert.equal(tabB.focused, 1);
    assert.equal(tabA.focused, 0);
    assert.deepEqual(
      { ...tabB.messages.at(-1) },
      {
        type: "codexhost/open-session",
        sessionId: "sess-9",
        roomId: "room-2",
        hostId: "host-b",
        url: "/?hostId=host-b#session=sess-9",
      },
    );

    // When no window is open, openWindow preserves URL metadata with hostId.
    sw.clientsMap.clear();
    await sw.dispatchEvent("notificationclick", {
      notification: { data: shown.opts.data, close: () => {} },
    });
    assert.deepEqual(sw.openedWindows, ["https://app.chost.dev/?hostId=host-b#session=sess-9"]);
  });

  it("bypasses SW tunnel interception for /v2/* relay endpoints such as /v2/info", async () => {
    const sw = createSwTestSandbox();
    const tabBound = sw.addClient("tab-v2-bound");
    const tabUnbound = sw.addClient("tab-v2-unbound");
    const pair = sw.createPortPair();
    const tunnelPaths = [];
    pair.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      tunnelPaths.push(data.path);
      pair.port1.postMessage({
        id: data.id,
        ok: true,
        status: 200,
        headers: { "content-type": "application/json" },
        body: utf8Encode(JSON.stringify({ proxied: data.path })).buffer,
      });
    };
    await sw.dispatchMessage(
      tabBound,
      { type: "BIND_TUNNEL", hostId: "host-v2", appVersion: "1.0.0" },
      [pair.port2],
    );

    // /v2/info and other /v2/* paths bypass SW interception whether or not a tunnel is bound.
    for (const req of [
      new Request("https://app.chost.dev/v2/info"),
      new Request("https://app.chost.dev/v2/info?probe=1"),
      new Request("https://app.chost.dev/v2/connect/host-v2"),
      new Request("https://app.chost.dev/v2/custom", { method: "POST" }),
      new Request("https://app.chost.dev/v2"),
    ]) {
      const boundRes = await sw.dispatchFetch(req, "tab-v2-bound");
      assert.equal(boundRes.responded, false, `expected ${req.url} to bypass SW on bound tab`);
      assert.equal(boundRes.response, null);

      const unboundRes = await sw.dispatchFetch(req, "tab-v2-unbound");
      assert.equal(unboundRes.responded, false, `expected ${req.url} to bypass SW on unbound tab`);
      assert.equal(unboundRes.response, null);
    }

    assert.deepEqual(tunnelPaths, []);
    assert.equal(
      tabUnbound.messages.some((m) => m.type === "SW_NEED_BIND"),
      false,
    );

    // Normal host API requests on the same bound tab continue routing through the tunnel.
    const apiRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/health"),
      "tab-v2-bound",
    );
    assert.equal(apiRes.responded, true);
    assert.deepEqual(await apiRes.response.json(), { proxied: "/api/health" });
    assert.deepEqual(tunnelPaths, ["/api/health"]);
  });

  it("deduplicates concurrent SW_NEED_BIND bursts on idle-kill and retries GET once across same-host rebinds", async () => {
    const sw = createSwTestSandbox();
    let swNeedBindCount = 0;
    let bindCount = 0;

    const tab = sw.addClient("safari-tab-1", {
      onMessage(msg, client) {
        if (msg.type !== "SW_NEED_BIND") return;
        swNeedBindCount += 1;
        const myBind = ++bindCount;
        setTimeout(() => {
          const pair = sw.createPortPair();
          pair.port1.onmessage = ({ data }) => {
            if (data.type !== "HTTP_REQ") return;
            setTimeout(() => {
              pair.port1.postMessage({
                id: data.id,
                ok: true,
                status: 200,
                headers: { "content-type": "text/javascript; charset=utf-8" },
                body: utf8Encode(`/* ok:${data.path} */`).buffer,
              });
            }, 10);
          };
          void sw.dispatchMessage(
            client,
            { type: "BIND_TUNNEL", hostId: "host-mobile", appVersion: "0.43.0" },
            [pair.port2],
          );
        }, myBind * 2);
      },
    });

    // 1. Simulate 14 parallel lazy-chunk & CSS fetches hitting an idle-killed SW (ConnectDevicesSection).
    const paths = Array.from({ length: 14 }, (_, i) => `/assets/chunk-${i}.js`);
    const burst = await Promise.all(
      paths.map((p) => sw.dispatchFetch(new Request(`https://app.chost.dev${p}`), tab.id)),
    );
    assert.equal(swNeedBindCount, 1, "concurrent fetches must trigger only one SW_NEED_BIND");
    assert.equal(bindCount, 1);
    for (const [i, res] of burst.entries()) {
      assert.equal(res.responded, true);
      assert.equal(res.response.status, 200, `chunk ${i} should succeed instead of 503`);
    }

    // 2. If a legitimate same-host BIND_TUNNEL supersedes an in-flight GET, SW retries once on the new port.
    const pairSlow = sw.createPortPair();
    let slowSeen = false;
    pairSlow.port1.onmessage = ({ data }) => {
      if (data.type === "HTTP_REQ") {
        slowSeen = true;
        // Intentionally stall until a same-host rebind replaces this port.
      }
    };
    await sw.dispatchMessage(
      tab,
      { type: "BIND_TUNNEL", hostId: "host-mobile", appVersion: "0.43.0" },
      [pairSlow.port2],
    );

    const getPromise = sw.dispatchFetch(
      new Request("https://app.chost.dev/assets/ConnectDevicesSection-test.js"),
      tab.id,
    );
    const readOnlyPostPromise = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/session/list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ includeArchived: false }),
      }),
      tab.id,
    );
    const writePostPromise = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/session/prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "do not duplicate" }),
      }),
      tab.id,
    );
    const mutatePostPromise = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/mutate", { method: "POST", body: "{}" }),
      tab.id,
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(slowSeen, true);

    const freshSeenBodies = new Map();
    const pairFresh = sw.createPortPair();
    pairFresh.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      freshSeenBodies.set(data.path, data.body ? utf8Decode(new Uint8Array(data.body)) : "");
      pairFresh.port1.postMessage({
        id: data.id,
        ok: true,
        status: 200,
        headers: {
          "content-type":
            data.path === "/api/session/list"
              ? "application/json; charset=utf-8"
              : "text/javascript; charset=utf-8",
        },
        body: utf8Encode(
          data.path === "/api/session/list" ? JSON.stringify({ retried: true }) : "/* recovered */",
        ).buffer,
      });
    };
    await sw.dispatchMessage(
      tab,
      { type: "BIND_TUNNEL", hostId: "host-mobile", appVersion: "0.43.0" },
      [pairFresh.port2],
    );

    const [getRes, readOnlyPostRes, writePostRes, mutatePostRes] = await Promise.all([
      getPromise,
      readOnlyPostPromise,
      writePostPromise,
      mutatePostPromise,
    ]);
    assert.equal(getRes.response.status, 200);
    assert.equal(await getRes.response.text(), "/* recovered */");
    assert.equal(readOnlyPostRes.response.status, 200);
    assert.deepEqual(await readOnlyPostRes.response.json(), { retried: true });
    assert.equal(
      freshSeenBodies.get("/api/session/list"),
      JSON.stringify({ includeArchived: false }),
      "retried read-only POST must preserve original JSON body",
    );
    assert.equal(
      writePostRes.response.status,
      503,
      "non-idempotent /api/session/prompt POST must not retry on rebind",
    );
    assert.equal(
      mutatePostRes.response.status,
      503,
      "non-idempotent POST must not retry on rebind",
    );
    assert.equal(freshSeenBodies.has("/api/session/prompt"), false);
    assert.equal(freshSeenBodies.has("/api/mutate"), false);

    // 3. Even whitelisted read-only POST retries at most once across back-to-back rebinds.
    const pairStall1 = sw.createPortPair();
    const pairStall2 = sw.createPortPair();
    await sw.dispatchMessage(
      tab,
      { type: "BIND_TUNNEL", hostId: "host-mobile", appVersion: "0.43.0" },
      [pairStall1.port2],
    );
    const doubleRebindPromise = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/session/list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      tab.id,
    );
    await new Promise((r) => setTimeout(r, 10));
    await sw.dispatchMessage(
      tab,
      { type: "BIND_TUNNEL", hostId: "host-mobile", appVersion: "0.43.0" },
      [pairStall2.port2],
    );
    await new Promise((r) => setTimeout(r, 10));
    await sw.dispatchMessage(
      tab,
      { type: "BIND_TUNNEL", hostId: "host-mobile", appVersion: "0.43.0" },
      [sw.createPortPair().port2],
    );
    const doubleRebindRes = await doubleRebindPromise;
    assert.equal(
      doubleRebindRes.response.status,
      503,
      "read-only POST must not retry more than once",
    );
  });

  it("isolates single-request head timeout without cascading SW_NEED_BIND to concurrent POSTs and probes only silent tunnels", async () => {
    const sw = createSwTestSandbox({ headTimeoutMs: 60 });
    const tab = sw.addClient("tab-head-iso");
    const pair = sw.createPortPair();
    const abortedIds = [];
    let siblingReqId = null;

    pair.port1.onmessage = ({ data }) => {
      if (data.type === "HTTP_ABORT") {
        abortedIds.push(data.id);
        return;
      }
      if (data.type !== "HTTP_REQ") return;
      if (data.path === "/api/session/list") {
        // Intentionally never reply to trigger single-request head timeout.
        return;
      }
      if (data.path === "/api/fast-ping") {
        pair.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: { "content-type": "application/json" },
          body: utf8Encode(JSON.stringify({ ok: true })).buffer,
        });
        return;
      }
      if (data.path === "/api/session/prompt") {
        siblingReqId = data.id;
        // Completes 45ms after launch (< 60ms own timeout) but after slowReq times out at t=60ms.
        setTimeout(() => {
          pair.port1.postMessage({
            id: data.id,
            ok: true,
            status: 200,
            headers: { "content-type": "application/json" },
            body: utf8Encode(JSON.stringify({ delivered: true })).buffer,
          });
        }, 45);
      }
    };

    await sw.dispatchMessage(
      tab,
      { type: "BIND_TUNNEL", hostId: "host-iso", appVersion: "0.43.0" },
      [pair.port2],
    );

    // 1. Healthy tunnel with recent activity: slow request times out alone without SW_NEED_BIND or SW_PROBE_TUNNEL.
    const slowReq = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/session/list", { method: "POST", body: "{}" }),
      tab.id,
    );
    await new Promise((r) => setTimeout(r, 25));
    const fastReq = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/fast-ping", { method: "GET" }),
      tab.id,
    );
    const siblingPost = sw.dispatchFetch(
      new Request("https://app.chost.dev/api/session/prompt", {
        method: "POST",
        body: JSON.stringify({ text: "stay alive" }),
      }),
      tab.id,
    );

    const [fastRes, slowRes, siblingRes] = await Promise.all([fastReq, slowReq, siblingPost]);
    assert.equal(fastRes.response.status, 200);
    assert.equal(slowRes.response.status, 503);
    assert.equal(
      siblingRes.response.status,
      200,
      "concurrent in-flight POST must survive a sibling request head timeout",
    );
    assert.deepEqual(await siblingRes.response.json(), { delivered: true });
    assert.equal(
      tab.messages.some((m) => m.type === "SW_NEED_BIND"),
      false,
      "single-request timeout must not trigger SW_NEED_BIND cascade",
    );
    assert.equal(
      tab.messages.some((m) => m.type === "SW_PROBE_TUNNEL"),
      false,
      "recently active tunnel needs no liveness probe",
    );
    assert.ok(abortedIds.length >= 1 && !abortedIds.includes(siblingReqId));

    // 2. Completely silent tunnel: head timeout sends non-destructive SW_PROBE_TUNNEL (still no SW_NEED_BIND).
    await new Promise((r) => setTimeout(r, 70));
    const silentSlowRes = await sw.dispatchFetch(
      new Request("https://app.chost.dev/api/session/list", { method: "POST", body: "{}" }),
      tab.id,
    );
    assert.equal(silentSlowRes.response.status, 503);
    assert.equal(
      tab.messages.some((m) => m.type === "SW_NEED_BIND"),
      false,
      "silent tunnel head timeout must not send destructive SW_NEED_BIND",
    );
    assert.equal(
      tab.messages.some((m) => m.type === "SW_PROBE_TUNNEL"),
      true,
      "silent tunnel head timeout should trigger non-destructive SW_PROBE_TUNNEL",
    );

    // 3. Default rebind timeout is widened to 5000ms for 5GA mobile wakeups.
    const swSrc = readFileSync(new URL("./sw.js", import.meta.url), "utf8");
    assert.match(swSrc, /const DEFAULT_REBIND_TIMEOUT_MS = 5000;/);
  });

  it("routes empty event.clientId unambiguously for single-tab Safari fetches while preserving multi-tab isolation", async () => {
    const sw = createSwTestSandbox();
    const tabA = sw.addClient("tab-solo", {
      onMessage(msg, client) {
        if (msg.type !== "SW_NEED_BIND") return;
        const pair = sw.createPortPair();
        pair.port1.onmessage = ({ data }) => {
          if (data.type !== "HTTP_REQ") return;
          pair.port1.postMessage({
            id: data.id,
            ok: true,
            status: 200,
            headers: { "content-type": "text/css; charset=utf-8" },
            body: utf8Encode(`/* ${data.path} */`).buffer,
          });
        };
        void sw.dispatchMessage(
          client,
          { type: "BIND_TUNNEL", hostId: "host-solo", appVersion: "0.43.0" },
          [pair.port2],
        );
      },
    });

    // 1. Unbound single window + empty clientId triggers rebind via sole window client.
    const cssRes1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/assets/SegmentedTabs-test.css"),
      "",
    );
    assert.equal(cssRes1.response.status, 200);
    assert.equal(await cssRes1.response.text(), "/* /assets/SegmentedTabs-test.css */");

    // 2. Bound single tab + empty clientId routes directly to the sole bound tunnel.
    const cssRes2 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/assets/Checkbox-test.css"),
      "",
    );
    assert.equal(cssRes2.response.status, 200);
    assert.equal(await cssRes2.response.text(), "/* /assets/Checkbox-test.css */");

    // 3. Once a second tab is bound, empty clientId must fail closed (503) to avoid cross-host leakage.
    const tabB = sw.addClient("tab-second");
    const pairB = sw.createPortPair();
    await sw.dispatchMessage(
      tabB,
      { type: "BIND_TUNNEL", hostId: "host-other", appVersion: "0.43.0" },
      [pairB.port2],
    );
    const ambiguous = await sw.dispatchFetch(
      new Request("https://app.chost.dev/assets/Checkbox-test.css"),
      "",
    );
    assert.equal(ambiguous.response.status, 503);
    void tabA;
  });

  it("caches immutable /role-avatars/builtin?v= and host-scoped /role-avatars/custom in CAS without cross-host leakage", async () => {
    const sw = createSwTestSandbox();
    const tabA = sw.addClient("tab-avatar-a");
    const tabB = sw.addClient("tab-avatar-b");
    const pairA = sw.createPortPair();
    const pairB = sw.createPortPair();
    const requestsA = [];
    const requestsB = [];

    pairA.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      requestsA.push(data.path);
      pairA.port1.postMessage({
        id: data.id,
        ok: true,
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control":
            data.path.startsWith("/role-avatars/custom/") ||
            data.path.startsWith("/group-avatars/custom/")
              ? "private, max-age=31536000, immutable"
              : "public, max-age=31536000, immutable",
        },
        body: utf8Encode(`host-a:${data.path}`).buffer,
      });
    };
    pairB.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      requestsB.push(data.path);
      pairB.port1.postMessage({
        id: data.id,
        ok: true,
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control":
            data.path.startsWith("/role-avatars/custom/") ||
            data.path.startsWith("/group-avatars/custom/")
              ? "private, max-age=31536000, immutable"
              : "public, max-age=31536000, immutable",
        },
        body: utf8Encode(`host-b:${data.path}`).buffer,
      });
    };

    await sw.dispatchMessage(tabA, { type: "BIND_TUNNEL", hostId: "host-a", appVersion: "1.0.0" }, [
      pairA.port2,
    ]);
    await sw.dispatchMessage(tabB, { type: "BIND_TUNNEL", hostId: "host-b", appVersion: "1.0.0" }, [
      pairB.port2,
    ]);

    // 1. Immutable builtin avatar with ?v= hits CAS on repeat fetch without a second tunnel fetch.
    const builtin1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/role-avatars/builtin/architect.webp?v=2"),
      tabA.id,
    );
    assert.equal(builtin1.response.status, 200);
    assert.equal(await builtin1.response.text(), "host-a:/role-avatars/builtin/architect.webp?v=2");
    await new Promise((r) => setTimeout(r, 10));

    const builtin2 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/role-avatars/builtin/architect.webp?v=2"),
      tabA.id,
    );
    assert.equal(builtin2.response.status, 200);
    assert.equal(await builtin2.response.text(), "host-a:/role-avatars/builtin/architect.webp?v=2");
    assert.equal(
      requestsA.filter((p) => p === "/role-avatars/builtin/architect.webp?v=2").length,
      1,
      "immutable builtin avatar must serve from CAS on second fetch",
    );

    // 2. Custom avatar hits CAS on repeat fetch for the same host, but isolates across hosts.
    const customA1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/role-avatars/custom/shared-name.png"),
      tabA.id,
    );
    assert.equal(await customA1.response.text(), "host-a:/role-avatars/custom/shared-name.png");
    await new Promise((r) => setTimeout(r, 10));

    const customA2 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/role-avatars/custom/shared-name.png"),
      tabA.id,
    );
    assert.equal(await customA2.response.text(), "host-a:/role-avatars/custom/shared-name.png");
    assert.equal(
      requestsA.filter((p) => p === "/role-avatars/custom/shared-name.png").length,
      1,
      "custom avatar must serve from CAS on repeat fetch for the same host",
    );

    const customB1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/role-avatars/custom/shared-name.png"),
      tabB.id,
    );
    assert.equal(
      await customB1.response.text(),
      "host-b:/role-avatars/custom/shared-name.png",
      "custom avatar cache must be isolated by hostId",
    );
    assert.equal(requestsB.filter((p) => p === "/role-avatars/custom/shared-name.png").length, 1);

    // 3. Custom group avatars are also cached per-host in CAS without cross-host leakage.
    const groupA1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/group-avatars/custom/shared-room.webp"),
      tabA.id,
    );
    assert.equal(await groupA1.response.text(), "host-a:/group-avatars/custom/shared-room.webp");
    await new Promise((r) => setTimeout(r, 10));

    const groupA2 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/group-avatars/custom/shared-room.webp"),
      tabA.id,
    );
    assert.equal(await groupA2.response.text(), "host-a:/group-avatars/custom/shared-room.webp");
    assert.equal(
      requestsA.filter((p) => p === "/group-avatars/custom/shared-room.webp").length,
      1,
      "custom group avatar must serve from CAS on repeat fetch for the same host",
    );

    const groupB1 = await sw.dispatchFetch(
      new Request("https://app.chost.dev/group-avatars/custom/shared-room.webp"),
      tabB.id,
    );
    assert.equal(
      await groupB1.response.text(),
      "host-b:/group-avatars/custom/shared-room.webp",
      "custom group avatar cache must be isolated by hostId",
    );
    assert.equal(requestsB.filter((p) => p === "/group-avatars/custom/shared-room.webp").length, 1);
  });

  it("caches /harness-icons and /role-avatars/catalog|peer per host, skips stale/no-store, coalesces concurrent GETs, and revalidates via SWR", async () => {
    const sw = createSwTestSandbox();
    const tabA = sw.addClient("tab-icon-a");
    const tabB = sw.addClient("tab-icon-b");
    const pairA = sw.createPortPair();
    const pairB = sw.createPortPair();
    const requestsA = [];
    const requestsB = [];
    let swrVersion = 1;

    pairA.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      requestsA.push({ path: data.path, headers: data.headers || {} });
      if (data.path === "/harness-icons/antigravity") {
        setTimeout(() => {
          pairA.port1.postMessage({
            id: data.id,
            ok: true,
            status: 200,
            headers: {
              "content-type": "image/svg+xml",
              "cache-control": "private, max-age=86400, stale-while-revalidate=604800",
              etag: 'W/"ag-v1"',
            },
            body: utf8Encode("<svg>host-a-ag</svg>").buffer,
          });
        }, 15);
        return;
      }
      if (data.path === "/harness-icons/peer/peer-1/codex") {
        pairA.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: {
            "content-type": "image/png",
            "cache-control": "no-store",
            "x-codexhost-icon-stale": "1",
          },
          body: utf8Encode("stale-peer-icon").buffer,
        });
        return;
      }
      if (data.path === "/harness-icons/swr-plugin") {
        if (data.headers?.["if-none-match"] === 'W/"swr-1"') {
          swrVersion = 2;
          pairA.port1.postMessage({
            id: data.id,
            ok: true,
            status: 200,
            headers: {
              "content-type": "image/svg+xml",
              "cache-control": "private, max-age=86400, stale-while-revalidate=604800",
              etag: 'W/"swr-2"',
            },
            body: utf8Encode("<svg>swr-v2</svg>").buffer,
          });
          return;
        }
        pairA.port1.postMessage({
          id: data.id,
          ok: true,
          status: 200,
          headers: {
            "content-type": "image/svg+xml",
            "cache-control": "private, max-age=0, stale-while-revalidate=60",
            etag: 'W/"swr-1"',
          },
          body: utf8Encode(`<svg>swr-v${swrVersion}</svg>`).buffer,
        });
        return;
      }
      pairA.port1.postMessage({
        id: data.id,
        ok: true,
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "private, max-age=86400",
        },
        body: utf8Encode(`host-a:${data.path}`).buffer,
      });
    };

    pairB.port1.onmessage = ({ data }) => {
      if (data.type !== "HTTP_REQ") return;
      requestsB.push({ path: data.path, headers: data.headers || {} });
      pairB.port1.postMessage({
        id: data.id,
        ok: true,
        status: 200,
        headers: {
          "content-type": "image/svg+xml",
          "cache-control": "private, max-age=86400, stale-while-revalidate=604800",
        },
        body: utf8Encode("<svg>host-b-ag</svg>").buffer,
      });
    };

    await sw.dispatchMessage(tabA, { type: "BIND_TUNNEL", hostId: "host-a", appVersion: "1.0.0" }, [
      pairA.port2,
    ]);
    await sw.dispatchMessage(tabB, { type: "BIND_TUNNEL", hostId: "host-b", appVersion: "1.0.0" }, [
      pairB.port2,
    ]);

    // 1. 10 concurrent sidebar requests for /harness-icons/antigravity coalesce to 1 tunnel GET.
    const burst = await Promise.all(
      Array.from({ length: 10 }, () =>
        sw.dispatchFetch(new Request("https://app.chost.dev/harness-icons/antigravity"), tabA.id),
      ),
    );
    for (const item of burst) {
      assert.equal(item.response.status, 200);
      assert.equal(await item.response.text(), "<svg>host-a-ag</svg>");
    }
    assert.equal(
      requestsA.filter((r) => r.path === "/harness-icons/antigravity").length,
      1,
      "10 concurrent cold icon GETs must coalesce into 1 tunnel request",
    );
    await new Promise((r) => setTimeout(r, 15));

    // 2. Subsequent fetch for host-a hits cache directly with 0 tunnel requests.
    const warmA = await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/antigravity"),
      tabA.id,
    );
    assert.equal(await warmA.response.text(), "<svg>host-a-ag</svg>");
    assert.equal(requestsA.filter((r) => r.path === "/harness-icons/antigravity").length, 1);

    // 3. Different host (host-b) does NOT receive host-a's cached icon.
    const iconB = await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/antigravity"),
      tabB.id,
    );
    assert.equal(await iconB.response.text(), "<svg>host-b-ag</svg>");
    assert.equal(requestsB.filter((r) => r.path === "/harness-icons/antigravity").length, 1);

    // 4. Stale / no-store peer icon is never cached.
    await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/peer/peer-1/codex"),
      tabA.id,
    );
    await new Promise((r) => setTimeout(r, 10));
    await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/peer/peer-1/codex"),
      tabA.id,
    );
    assert.equal(
      requestsA.filter((r) => r.path === "/harness-icons/peer/peer-1/codex").length,
      2,
      "responses with x-codexhost-icon-stale: 1 / no-store must skip SW cache",
    );

    // 5. /role-avatars/catalog/* and /role-avatars/peer/* serve from host-scoped SW cache on repeat.
    for (const path of [
      "/role-avatars/catalog/dev.png",
      "/role-avatars/peer/peer-1/custom/a.png",
    ]) {
      const first = await sw.dispatchFetch(new Request(`https://app.chost.dev${path}`), tabA.id);
      assert.equal(await first.response.text(), `host-a:${path}`);
      await new Promise((r) => setTimeout(r, 10));
      const second = await sw.dispatchFetch(new Request(`https://app.chost.dev${path}`), tabA.id);
      assert.equal(await second.response.text(), `host-a:${path}`);
      assert.equal(requestsA.filter((r) => r.path === path).length, 1);
    }

    // 6. Stale-while-revalidate serves cached v1 immediately and refreshes to v2 in background.
    const swrCold = await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/swr-plugin"),
      tabA.id,
    );
    assert.equal(await swrCold.response.text(), "<svg>swr-v1</svg>");
    await new Promise((r) => setTimeout(r, 15));

    const swrStaleHit = await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/swr-plugin"),
      tabA.id,
    );
    assert.equal(await swrStaleHit.response.text(), "<svg>swr-v1</svg>");
    await new Promise((r) => setTimeout(r, 25));

    const swrRevalReqs = requestsA.filter((r) => r.path === "/harness-icons/swr-plugin");
    assert.equal(swrRevalReqs.length, 2);
    assert.equal(swrRevalReqs[1].headers["if-none-match"], 'W/"swr-1"');

    const swrFreshHit = await sw.dispatchFetch(
      new Request("https://app.chost.dev/harness-icons/swr-plugin"),
      tabA.id,
    );
    assert.equal(await swrFreshHit.response.text(), "<svg>swr-v2</svg>");
    assert.equal(requestsA.filter((r) => r.path === "/harness-icons/swr-plugin").length, 2);
  });

  it("coalesces concurrent SW_NEED_BIND and verifyOrRebind calls in registerAndBindServiceWorker", async () => {
    const swListeners = new Map();
    const postedMessages = [];
    const emitSwMessage = (data, source = worker) => {
      for (const fn of [...(swListeners.get("message") || [])]) {
        fn({ data, source });
      }
    };
    const worker = {
      postMessage(msg, ports) {
        postedMessages.push({ msg, ports });
        if (msg.type === "BIND_TUNNEL") {
          setTimeout(() => emitSwMessage({ type: "TUNNEL_BOUND" }, worker), 5);
        } else if (msg.type === "VERIFY_TUNNEL") {
          setTimeout(() => emitSwMessage({ type: "SW_NEED_BIND" }, worker), 2);
        }
      },
    };
    const fakeSw = {
      controller: worker,
      ready: Promise.resolve({ active: worker }),
      register: async () => ({ active: worker }),
      addEventListener(type, fn) {
        if (!swListeners.has(type)) swListeners.set(type, new Set());
        swListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        swListeners.get(type)?.delete(fn);
      },
    };
    let probeCount = 0;
    const fakeSession = {
      hostId: "host-rebind-test",
      openHttpStream: () => () => {},
      probeLiveness: () => {
        probeCount += 1;
        return Promise.resolve(true);
      },
    };

    const bridge = await registerAndBindServiceWorker(fakeSession, {
      appVersion: "0.43.0",
      hostId: "host-rebind-test",
      serviceWorker: fakeSw,
    });
    const bindCount = () =>
      postedMessages.filter((entry) => entry.msg.type === "BIND_TUNNEL").length;
    assert.equal(bindCount(), 1, "initial bind sends exactly one BIND_TUNNEL");

    // Simulate pagehide -> suspend(), followed by concurrent pageshow + visibilitychange + SW_NEED_BIND burst.
    bridge.suspend();
    const verify1 = bridge.verifyOrRebind();
    const verify2 = bridge.verifyOrRebind();
    for (let i = 0; i < 10; i += 1) {
      emitSwMessage({ type: "SW_NEED_BIND" }, worker);
    }
    await Promise.all([verify1, verify2]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      bindCount(),
      2,
      "concurrent resume + SW_NEED_BIND burst must coalesce into one rebind",
    );

    // Simulate VERIFY_TUNNEL replying SW_NEED_BIND (must not double-bind via onWorkerMessage + verifyOrRebind).
    await new Promise((r) => setTimeout(r, 520));
    await bridge.verifyOrRebind();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      bindCount(),
      3,
      "VERIFY_TUNNEL -> SW_NEED_BIND must produce exactly one BIND_TUNNEL",
    );

    // SW_PROBE_TUNNEL probes the underlying mux session without closing or rebinding the active port.
    emitSwMessage({ type: "SW_PROBE_TUNNEL" }, worker);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(probeCount, 1, "SW_PROBE_TUNNEL must call session.probeLiveness()");
    assert.equal(bindCount(), 3, "SW_PROBE_TUNNEL on a bound port must not trigger BIND_TUNNEL");

    bridge.unbind();
  });
});

describe("Relay v2 WS Gzip framing and TunnelWebSocket prototype/bufferedAmount", () => {
  it("negotiates acceptEncoding=gzip, decodes single & multi-part MUX_WS_TEXT_GZIP in FIFO order, and enforces 16 MiB cap", async () => {
    assert.equal(MUX_WS_TEXT_GZIP, 0x27);
    assert.equal(MUX_WS_TEXT_GZIP_PART, 0x28);

    const hostId = "ws-gzip-host-01";
    const psk = "secret-psk-ws-gzip";
    let serverChannel = null;
    let openedPayload = null;
    let activeWs = null;
    let openStreamId = 0;

    class GzipMockWs {
      constructor() {
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        activeWs = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (!serverChannel) {
          void acceptClientHandshake({
            hostId,
            psk,
            clientHello: bytes,
            meta: { protocol: 2, appVersion: "1.0.0", hostId },
          }).then(({ serverHello, channel }) => {
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }
        void serverChannel.decryptFrame(bytes).then(async ({ plaintext }) => {
          const frame = decodeMuxFrame(plaintext);
          if (frame.type === MUX_WS_OPEN) {
            openedPayload = JSON.parse(utf8Decode(frame.payload));
            openStreamId = frame.streamId;
            const ok = await serverChannel.encryptFrame(
              encodeMuxFrame(MUX_WS_OPEN_OK, frame.streamId, { protocol: "mux.v1" }),
            );
            this.onmessage?.({
              data: ok.buffer.slice(ok.byteOffset, ok.byteOffset + ok.byteLength),
            });
          }
        });
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: GzipMockWs,
    });
    session.start();
    await session.waitUntilReady(3000);

    try {
      const received = [];
      let closeEvent = null;
      await new Promise((resolve) => {
        session.openWebSocket({
          path: "/api/remote.mux",
          protocols: ["mux.v1"],
          onOpen: () => resolve(),
          onMessage: (data) => received.push(data),
          onClose: (code, reason) => {
            closeEvent = { code, reason };
          },
        });
      });

      assert.equal(openedPayload.acceptEncoding, "gzip");

      const pushServerMux = async (muxType, payload) => {
        const enc = await serverChannel.encryptFrame(
          encodeMuxFrame(muxType, openStreamId, payload),
        );
        activeWs.onmessage?.({
          data: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength),
        });
      };

      // 1. Single-frame gzip + multi-part gzip + immediate plain MUX_WS_TEXT must arrive in strict FIFO order.
      const msg1 = JSON.stringify({ seq: 1, text: "alpha-".repeat(200) });
      const msg2 = JSON.stringify({ seq: 2, text: "beta-".repeat(5000) });
      const gz1 = new Uint8Array(gzipSync(Buffer.from(msg1, "utf8")));
      const gz2 = new Uint8Array(gzipSync(Buffer.from(msg2, "utf8")));
      const splitA = Math.floor(gz2.byteLength / 3);
      const splitB = Math.floor((gz2.byteLength * 2) / 3);

      await pushServerMux(MUX_WS_TEXT_GZIP, gz1);
      await pushServerMux(MUX_WS_TEXT_GZIP_PART, gz2.subarray(0, splitA));
      await pushServerMux(MUX_WS_TEXT_GZIP_PART, gz2.subarray(splitA, splitB));
      await pushServerMux(MUX_WS_TEXT_GZIP, gz2.subarray(splitB));
      await pushServerMux(MUX_WS_TEXT, "plain-after-gzip");

      const deadline = Date.now() + 2000;
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(received, [msg1, msg2, "plain-after-gzip"]);

      // 2. Decompressed payload exceeding 16 MiB cap closes stream with 1009.
      const oversizedPlain = Buffer.alloc(16 * 1024 * 1024 + 4096, 0x61);
      const oversizedGz = new Uint8Array(gzipSync(oversizedPlain));
      await pushServerMux(MUX_WS_TEXT_GZIP, oversizedGz);

      const capDeadline = Date.now() + 3000;
      while (!closeEvent && Date.now() < capDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(closeEvent, "expected stream close on >16 MiB decompressed gzip message");
      assert.equal(closeEvent.code, 1009);
    } finally {
      session.close();
    }
  });

  it("preserves instanceof WebSocket without breaking native getters and tracks bufferedAmount", async () => {
    const prevLoc = globalThis.location;
    globalThis.location = new URL("https://app.chost.dev/");

    let releaseFirstSend;
    const firstSendGate = new Promise((resolve) => {
      releaseFirstSend = resolve;
    });
    const sentItems = [];
    const fakeSession = {
      openWebSocket({ onOpen }) {
        queueMicrotask(() => onOpen("mux.v1"));
        return {
          sendText(text) {
            sentItems.push({ kind: "text", text });
            return firstSendGate;
          },
          sendBinary(bytes) {
            sentItems.push({ kind: "binary", len: bytes.byteLength });
            return firstSendGate;
          },
          close() {},
        };
      },
    };

    try {
      const ProxiedWS = createProxiedWebSocketClass(() => fakeSession, globalThis.WebSocket);
      const ws = new ProxiedWS("wss://app.chost.dev/api/remote.mux", ["mux.v1"]);

      assert.equal(ws instanceof ProxiedWS, true);
      assert.equal(ws instanceof globalThis.WebSocket, true);
      assert.equal(ws instanceof EventTarget, true);
      assert.equal(ws.url, "wss://app.chost.dev/api/remote.mux");
      assert.equal(ws.readyState, 0);
      assert.equal(ws.bufferedAmount, 0);
      ws.binaryType = "arraybuffer";
      assert.equal(ws.binaryType, "arraybuffer");

      await new Promise((resolve) => {
        ws.onopen = () => resolve();
      });
      assert.equal(ws.readyState, 1);
      assert.equal(ws.protocol, "mux.v1");

      // UTF-8 multi-byte string: "hi界" = 2 + 3 = 5 bytes; binary = 128 bytes -> total 133 bytes buffered.
      ws.send("hi界");
      assert.equal(ws.bufferedAmount, 5);
      ws.send(new Uint8Array(128));
      assert.equal(ws.bufferedAmount, 133);

      releaseFirstSend();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(ws.bufferedAmount, 0);
      assert.equal(sentItems.length, 2);
      ws.close();
    } finally {
      if (prevLoc === undefined) delete globalThis.location;
      else globalThis.location = prevLoc;
    }
  });

  it("serializes concurrent fragmented WebSocket sends and close without interleaving fragments", async () => {
    const hostId = "ws-serial-host-01";
    const psk = "secret-psk-serial-0123456789";
    let serverChannel = null;
    let recvChain = Promise.resolve();
    const wireFrames = [];

    class SerialMockWs {
      constructor() {
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        this.bufferedAmount = 0;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (!serverChannel) {
          recvChain = recvChain.then(async () => {
            const { serverHello, channel } = await acceptClientHandshake({
              hostId,
              psk,
              clientHello: bytes,
              meta: { protocol: 2, appVersion: "1.0.0", hostId },
            });
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }
        recvChain = recvChain.then(async () => {
          const { plaintext } = await serverChannel.decryptFrame(bytes);
          const frame = decodeMuxFrame(plaintext);
          wireFrames.push(frame);
          if (frame.type === MUX_WS_OPEN) {
            const ok = await serverChannel.encryptFrame(
              encodeMuxFrame(MUX_WS_OPEN_OK, frame.streamId, { protocol: "mux.v1" }),
            );
            this.onmessage?.({
              data: ok.buffer.slice(ok.byteOffset, ok.byteOffset + ok.byteLength),
            });
          }
        });
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: SerialMockWs,
    });
    session.start();
    await session.waitUntilReady(3000);

    try {
      let openedResolve;
      const opened = new Promise((resolve) => {
        openedResolve = resolve;
      });
      const wsHandle = session.openWebSocket({
        path: "/api/remote.mux",
        protocols: ["mux.v1"],
        onOpen: () => openedResolve(),
      });
      await opened;

      const bigText = "A".repeat(150_000);
      const bigBin = new Uint8Array(150_000).fill(0x42);

      // Fire fragmented text, fragmented binary, trailing text, and close concurrently.
      const p1 = wsHandle.sendText(bigText);
      const p2 = wsHandle.sendBinary(bigBin);
      const p3 = wsHandle.sendText("tail-json");
      wsHandle.close(1000, "done");
      await Promise.all([p1, p2, p3]);
      await recvChain;
      await new Promise((r) => setTimeout(r, 20));
      await recvChain;

      const streamFrames = wireFrames.filter(
        (f) => f.streamId === wsHandle.streamId && f.type !== MUX_WS_OPEN,
      );
      assert.deepEqual(
        streamFrames.map((f) => f.type),
        [
          MUX_WS_TEXT_PART,
          MUX_WS_TEXT_PART,
          MUX_WS_TEXT,
          MUX_WS_BINARY_PART,
          MUX_WS_BINARY_PART,
          MUX_WS_BINARY,
          MUX_WS_TEXT,
          MUX_WS_CLOSE,
        ],
      );
      const reassembledText = utf8Decode(
        Buffer.concat(streamFrames.slice(0, 3).map((f) => Buffer.from(f.payload))),
      );
      assert.equal(reassembledText, bigText);
      const reassembledBin = Buffer.concat(
        streamFrames.slice(3, 6).map((f) => Buffer.from(f.payload)),
      );
      assert.equal(reassembledBin.byteLength, 150_000);
      assert.equal(reassembledBin[0], 0x42);
      assert.equal(reassembledBin[149_999], 0x42);
      assert.equal(utf8Decode(streamFrames[6].payload), "tail-json");
      assert.deepEqual(JSON.parse(utf8Decode(streamFrames[7].payload)), {
        code: 1000,
        reason: "done",
      });

      // Also verify TunnelWebSocket preserves strict FIFO across async Blob + string + close.
      const prevLoc = globalThis.location;
      globalThis.location = new URL("https://app.chost.dev/");
      const observedOrder = [];
      const fakeSession = {
        openWebSocket({ onOpen }) {
          queueMicrotask(() => onOpen("mux.v1"));
          return {
            sendText(text) {
              observedOrder.push({ kind: "text", text });
              return Promise.resolve();
            },
            sendBinary(bytes) {
              observedOrder.push({ kind: "binary", len: bytes.byteLength, first: bytes[0] });
              return Promise.resolve();
            },
            close(code, reason) {
              observedOrder.push({ kind: "close", code, reason });
            },
          };
        },
      };
      try {
        const ProxiedWS = createProxiedWebSocketClass(() => fakeSession, globalThis.WebSocket);
        const tws = new ProxiedWS("wss://app.chost.dev/api/remote.mux", ["mux.v1"]);
        await new Promise((resolve) => {
          tws.onopen = () => resolve();
        });
        tws.send(new Blob([new Uint8Array(80_000).fill(0x33)]));
        tws.send("after-blob");
        tws.close(1000, "bye");
        await new Promise((resolve) => {
          tws.onclose = () => resolve();
        });
        assert.deepEqual(observedOrder, [
          { kind: "binary", len: 80_000, first: 0x33 },
          { kind: "text", text: "after-blob" },
          { kind: "close", code: 1000, reason: "bye" },
        ]);
      } finally {
        if (prevLoc === undefined) delete globalThis.location;
        else globalThis.location = prevLoc;
      }
    } finally {
      session.close();
    }
  });

  it("rejects skipped inbound sequence numbers in RelayV2MuxSession without ACKing past the gap", async () => {
    const hostId = "seq-gap-host-01";
    const psk = "secret-psk-seq-gap-0123456789";
    let serverChannel = null;
    let mockWs = null;
    let closedCode = null;
    const ackedSeqs = [];

    class GapMockWs {
      constructor() {
        mockWs = this;
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        this.bufferedAmount = 0;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (bytes[0] === PACKET_CLIENT_HELLO) {
          if (serverChannel) return;
          void acceptClientHandshake({
            hostId,
            psk,
            clientHello: bytes,
            meta: {
              protocol: 2,
              appVersion: "1.0.0",
              hostId,
              tunnelSessionId: "seq-gap-session-01",
            },
          }).then(({ serverHello, channel }) => {
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }
        if (bytes[0] !== PACKET_ENCRYPTED_MUX || !serverChannel) return;
        void serverChannel.decryptFrame(bytes).then(({ plaintext }) => {
          const frame = decodeMuxFrame(plaintext);
          if (frame.type === MUX_ACK) {
            ackedSeqs.push(decodeAckPayload(frame.payload));
          }
        });
      }

      close(code = 1000, reason = "") {
        closedCode = code;
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: GapMockWs,
    });
    session.start();
    await session.waitUntilReady(3000);

    try {
      const f1 = await serverChannel.encryptFrame(encodeMuxFrame(MUX_PONG, 0, new Uint8Array([1])));
      // Encrypt f2 (seq=2) and intentionally drop it on the wire, then deliver f3 (seq=3).
      await serverChannel.encryptFrame(encodeMuxFrame(MUX_PONG, 0, new Uint8Array([2])));
      const f3 = await serverChannel.encryptFrame(encodeMuxFrame(MUX_PONG, 0, new Uint8Array([3])));

      mockWs.onmessage({ data: f1.buffer.slice(f1.byteOffset, f1.byteOffset + f1.byteLength) });
      mockWs.onmessage({ data: f3.buffer.slice(f3.byteOffset, f3.byteOffset + f3.byteLength) });

      const deadline = Date.now() + 2000;
      while (closedCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(closedCode, 4400);
      assert.ok(!ackedSeqs.some((seq) => seq > 1n));
    } finally {
      session.close();
    }
  });
});

describe("Relay v2 No-SW HTTP/DOM Parity & Tunnel ES-Module Loader", () => {
  async function createLoopbackSession(onHttpRequest) {
    const hostId = "parity-host-01";
    const psk = "secret-psk-parity-0123456789";
    let serverChannel = null;
    const activeStreams = new Map();
    const rstStreams = [];
    let recvChain = Promise.resolve();

    class LoopWs {
      constructor() {
        this.readyState = 0;
        this.binaryType = "arraybuffer";
        this.bufferedAmount = 0;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
        });
      }

      send(data) {
        const bytes = new Uint8Array(data);
        if (!serverChannel) {
          recvChain = recvChain.then(async () => {
            const { serverHello, channel } = await acceptClientHandshake({
              hostId,
              psk,
              clientHello: bytes,
              meta: { protocol: 2, appVersion: "1.0.0", hostId },
            });
            serverChannel = channel;
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
          return;
        }
        recvChain = recvChain.then(async () => {
          const { plaintext } = await serverChannel.decryptFrame(bytes);
          const frame = decodeMuxFrame(plaintext);
          if (frame.type === MUX_HTTP_REQ_HEAD) {
            activeStreams.set(frame.streamId, {
              head: JSON.parse(utf8Decode(frame.payload)),
              chunks: [],
            });
          } else if (frame.type === MUX_HTTP_REQ_BODY) {
            activeStreams.get(frame.streamId)?.chunks.push(frame.payload.slice());
          } else if (frame.type === MUX_HTTP_REQ_END) {
            const entry = activeStreams.get(frame.streamId);
            activeStreams.delete(frame.streamId);
            if (!entry) return;
            const body = entry.chunks.length
              ? new Uint8Array(Buffer.concat(entry.chunks.map((c) => Buffer.from(c))))
              : new Uint8Array(0);
            const reply = await onHttpRequest({
              streamId: frame.streamId,
              method: entry.head.method,
              path: entry.head.path,
              headers: entry.head.headers,
              body,
            });
            if (!reply) return;
            const outFrames = [
              encodeMuxFrame(MUX_HTTP_RES_HEAD, frame.streamId, {
                status: reply.status ?? 200,
                headers: reply.headers ?? { "content-type": "text/plain" },
              }),
            ];
            if (reply.chunks) {
              for (const c of reply.chunks) {
                outFrames.push(encodeMuxFrame(MUX_HTTP_RES_BODY, frame.streamId, c));
              }
            } else if (reply.body != null) {
              const b =
                reply.body instanceof Uint8Array ? reply.body : utf8Encode(String(reply.body));
              if (b.byteLength > 0) {
                outFrames.push(encodeMuxFrame(MUX_HTTP_RES_BODY, frame.streamId, b));
              }
            }
            outFrames.push(encodeMuxFrame(MUX_HTTP_RES_END, frame.streamId));
            for (const out of outFrames) {
              const enc = await serverChannel.encryptFrame(out);
              this.onmessage?.({
                data: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength),
              });
            }
          } else if (frame.type === MUX_STREAM_RST) {
            activeStreams.delete(frame.streamId);
            rstStreams.push(frame.streamId);
          }
        });
      }

      close(code = 1000, reason = "") {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: "https://relay.example.test",
      hostId,
      key: psk,
      WebSocketImpl: LoopWs,
    });
    session.start();
    await session.waitUntilReady(3000);
    return { session, rstStreams };
  }

  it("handles Content-Length preservation vs gzip, index query forwarding, and bounded 3xx redirects in fetchOverSessionNoSw", async () => {
    const seenRequests = [];
    const gzPayload = new Uint8Array(gzipSync(Buffer.from("decompressed-body-ok", "utf8")));
    const harness = await createLoopbackSession(async (req) => {
      seenRequests.push({ method: req.method, path: req.path, body: utf8Decode(req.body) });
      if (req.path === "/index.html?extensions=off") {
        return { status: 200, headers: { "content-type": "text/html" }, body: "<html>safe</html>" };
      }
      if (req.path === "/api/range") {
        return {
          status: 206,
          headers: { "content-length": "5", "content-range": "bytes 0-4/50" },
          body: "hello",
        };
      }
      if (req.path === "/api/gz") {
        return {
          status: 200,
          headers: {
            "content-type": "text/plain",
            "content-encoding": "gzip",
            "content-length": String(gzPayload.byteLength),
          },
          body: gzPayload,
        };
      }
      if (req.path === "/api/redir-302") {
        return { status: 302, headers: { location: "/api/redir-final" }, body: "" };
      }
      if (req.path === "/api/redir-307") {
        return { status: 307, headers: { location: "/api/redir-final" }, body: "" };
      }
      if (req.path === "/api/redir-final") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: req.method, body: utf8Decode(req.body) }),
        };
      }
      if (req.path.startsWith("/api/loop")) {
        const n = Number(req.path.split("/")[3] || 0);
        return { status: 302, headers: { location: `/api/loop/${n + 1}` }, body: "" };
      }
      return { status: 404, body: "missing" };
    });

    try {
      // 1. Query string forwarded on /__codexhost_app_index__?extensions=off
      const idx = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://app.chost.dev/__codexhost_app_index__?extensions=off"),
        { method: "GET" },
        null,
      );
      assert.equal(await idx.text(), "<html>safe</html>");

      // 2. 206 Partial Content preserves Content-Length; gzipped 200 strips Content-Encoding & Content-Length.
      const range = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://app.chost.dev/api/range"),
        { method: "GET", headers: { range: "bytes=0-4" } },
        null,
      );
      assert.equal(range.headers.get("content-length"), "5");
      assert.equal(await range.text(), "hello");

      const gz = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://app.chost.dev/api/gz"),
        { method: "GET" },
        null,
      );
      assert.equal(gz.headers.get("content-encoding"), null);
      assert.equal(gz.headers.get("content-length"), null);
      assert.equal(await gz.text(), "decompressed-body-ok");

      // 3. 302 POST downgrades to GET with no body; 307 preserves POST + body; redirect:manual stops.
      const r302 = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://app.chost.dev/api/redir-302"),
        { method: "POST", body: "drop-me" },
        null,
      );
      assert.deepEqual(await r302.json(), { method: "GET", body: "" });

      const r307 = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://app.chost.dev/api/redir-307"),
        { method: "POST", body: "keep-me" },
        null,
      );
      assert.deepEqual(await r307.json(), { method: "POST", body: "keep-me" });

      const manual = await fetchOverSessionNoSw(
        harness.session,
        new URL("https://app.chost.dev/api/redir-302"),
        { method: "GET", redirect: "manual" },
        null,
      );
      assert.equal(manual.status, 302);
      assert.equal(manual.headers.get("location"), "/api/redir-final");

      // 4. Redirect loop terminates after 10 hops.
      await assert.rejects(
        () =>
          fetchOverSessionNoSw(
            harness.session,
            new URL("https://app.chost.dev/api/loop/0"),
            { method: "GET" },
            null,
          ),
        /too many redirects/i,
      );
    } finally {
      harness.session.close();
    }
  });

  it("enforces response head timeout in fetchOverSessionNoSw for normal requests while exempting SSE streams and active uploads", async () => {
    const prevTimeout = globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__;
    const prevUploadHook = globalThis.__DSH_FILE_UPLOAD__;
    const prevLocation = globalThis.location;
    globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__ = 50;
    const cancelledPaths = [];
    const fakeSession = {
      openHttpStream({ path, onHead, onUploadProgress }) {
        const timers = [];
        if (path === "/api/events" || path === "/api/sse-stream" || path === "/api/upload-hook") {
          timers.push(
            setTimeout(() => {
              onHead({
                status: 200,
                headers:
                  path === "/api/upload-hook"
                    ? { "content-type": "application/json" }
                    : { "content-type": "text/event-stream" },
              });
            }, 80),
          );
        } else if (path === "/api/upload-progress") {
          timers.push(setTimeout(() => onUploadProgress?.({ loaded: 1, total: 3 }), 25));
          timers.push(setTimeout(() => onUploadProgress?.({ loaded: 2, total: 3 }), 55));
          timers.push(
            setTimeout(() => {
              onHead({
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }, 85),
          );
        }
        return () => {
          cancelledPaths.push(path);
          for (const t of timers) clearTimeout(t);
        };
      },
    };
    try {
      // 1. Hung non-SSE request rejects on head timeout and cancels the mux stream.
      await assert.rejects(
        () =>
          fetchOverSessionNoSw(
            fakeSession,
            new URL("https://app.chost.dev/api/session/list"),
            { method: "POST", body: "{}" },
            null,
          ),
        /head timed out/i,
      );
      assert.deepEqual(cancelledPaths, ["/api/session/list"]);

      // 2. Event-stream requests (by path or Accept header) are exempted from head timeout.
      const sseByPath = await fetchOverSessionNoSw(
        fakeSession,
        new URL("https://app.chost.dev/api/events"),
        { method: "GET" },
        null,
      );
      assert.equal(sseByPath.status, 200);
      assert.deepEqual(cancelledPaths, ["/api/session/list"]);
      await sseByPath.body?.cancel();

      const sseByAccept = await fetchOverSessionNoSw(
        fakeSession,
        new URL("https://app.chost.dev/api/sse-stream"),
        { method: "GET", headers: { accept: "text/event-stream" } },
        null,
      );
      assert.equal(sseByAccept.status, 200);
      assert.deepEqual(cancelledPaths, ["/api/session/list", "/api/events"]);
      await sseByAccept.body?.cancel();

      // 3. Uploads via installFileUploadHook bypass head timeout entirely.
      delete globalThis.__DSH_FILE_UPLOAD__;
      globalThis.location = {
        origin: "https://app.chost.dev",
        href: "https://app.chost.dev/",
      };
      installFileUploadHook(() => fakeSession);
      const hookUpload = await globalThis.__DSH_FILE_UPLOAD__.fetch(
        "https://app.chost.dev/api/upload-hook",
        { method: "POST", body: new Uint8Array([1, 2, 3]) },
      );
      assert.equal(hookUpload.status, 200);
      assert.deepEqual(cancelledPaths, ["/api/session/list", "/api/events", "/api/sse-stream"]);
      await hookUpload.body?.cancel();

      // 4. Direct fetchOverSessionNoSw resets head timeout on active upload progress.
      const progressUpload = await fetchOverSessionNoSw(
        fakeSession,
        new URL("https://app.chost.dev/api/upload-progress"),
        { method: "POST", body: new Uint8Array([1, 2, 3]) },
        null,
      );
      assert.equal(progressUpload.status, 200);
      assert.deepEqual(cancelledPaths, [
        "/api/session/list",
        "/api/events",
        "/api/sse-stream",
        "/api/upload-hook",
      ]);
      await progressUpload.body?.cancel();
    } finally {
      if (prevUploadHook === undefined) {
        delete globalThis.__DSH_FILE_UPLOAD__;
      } else {
        globalThis.__DSH_FILE_UPLOAD__ = prevUploadHook;
      }
      if (prevLocation === undefined) {
        delete globalThis.location;
      } else {
        globalThis.location = prevLocation;
      }
      if (prevTimeout === undefined) {
        delete globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__;
      } else {
        globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__ = prevTimeout;
      }
    }
  });

  it("intercepts <a download>, dynamic <script>, media abort/non-cache/cap, srcset, and SVG <image> in No-SW DOM proxies", async () => {
    assert.equal(shouldProxySameOriginPath("/codexhost-settings.js", "GET"), true);
    assert.equal(shouldProxySameOriginPath("/plugins/foo/client.js", "GET"), true);
    for (const fixedOriginAsset of [
      "/apple-touch-icon.png",
      "/manifest.webmanifest",
      "/icon-192.png",
      "/icon-512.png",
      "/favicon.ico",
    ]) {
      assert.equal(shouldProxySameOriginPath(fixedOriginAsset, "GET", true), false);
    }
    const fakeLink = (rel) => ({
      nodeName: "LINK",
      getAttribute: (name) => (name === "rel" ? rel : null),
    });
    assert.equal(isFixedOriginShellLink(fakeLink("apple-touch-icon")), true);
    assert.equal(isFixedOriginShellLink(fakeLink("apple-touch-icon-precomposed")), true);
    assert.equal(isFixedOriginShellLink(fakeLink("manifest")), true);
    assert.equal(isFixedOriginShellLink(fakeLink("icon")), true);
    assert.equal(isFixedOriginShellLink(fakeLink("shortcut icon")), true);
    assert.equal(isFixedOriginShellLink(fakeLink("stylesheet")), false);
    assert.equal(isFixedOriginShellLink(fakeLink("modulepreload")), false);
    assert.equal(
      extractDownloadFilename(
        null,
        "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20file.txt",
        "/api/dl",
      ),
      "测试 file.txt",
    );
    assert.deepEqual(parseSrcsetCandidates("/role-avatars/a.png 1x, /harness-icons/b.png 2x"), [
      { url: "/role-avatars/a.png", descriptor: "1x" },
      { url: "/harness-icons/b.png", descriptor: "2x" },
    ]);

    const settingsCode = "globalThis.__settingsOk = true;";
    const settingsSri = await computeSha256Sri(utf8Encode(settingsCode));

    const harness = await createLoopbackSession(async (req) => {
      if (req.path === "/codexhost-settings.js") {
        return {
          status: 200,
          headers: { "content-type": "text/javascript" },
          body: settingsCode,
        };
      }
      if (req.path === "/plugins/demo/client.js?rev=1") {
        return {
          status: 200,
          headers: { "content-type": "text/javascript" },
          body: "console.log('plugin');",
        };
      }
      if (req.path === "/api/workspace-file/download?id=1") {
        return {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="ignored.pdf"',
          },
          body: "PDF-DATA",
        };
      }
      if (req.path === "/api/workspace-file/download?id=2") {
        return {
          status: 200,
          headers: {
            "content-type": "text/plain",
            "content-disposition": "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95.txt",
          },
          body: "HELLO-CN",
        };
      }
      if (req.path === "/api/workspace-file/video?id=hang") {
        return null; // Hangs until client aborts via MUX_STREAM_RST.
      }
      if (req.path === "/api/workspace-file/video?id=huge") {
        return {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "2048" },
          body: new Uint8Array(2048),
        };
      }
      if (req.path === "/api/workspace-file/video?id=small") {
        return {
          status: 200,
          headers: { "content-type": "video/mp4" },
          body: new Uint8Array([1, 2, 3, 4]),
        };
      }
      if (req.path === "/api/workspace-file/media?id=1") {
        return {
          status: 200,
          headers: { "content-type": "image/png" },
          body: new Uint8Array([137, 80, 78, 71]),
        };
      }
      if (req.path.startsWith("/role-avatars/") || req.path.startsWith("/harness-icons/")) {
        return {
          status: 200,
          headers: { "content-type": "image/png" },
          body: new Uint8Array([9, 8, 7, 6]),
        };
      }
      return { status: 404, body: "not found" };
    });

    // Build an isolated lightweight mock DOM environment.
    let blobSeq = 0;
    const createdBlobs = new Map();
    const revokedBlobs = [];
    const MockURL = {
      createObjectURL(blob) {
        const url = `blob:https://app.chost.dev/test-${++blobSeq}`;
        createdBlobs.set(url, blob);
        return url;
      },
      revokeObjectURL(url) {
        revokedBlobs.push(url);
      },
    };

    class MockNode extends EventTarget {
      constructor(tagName = "", ns = "http://www.w3.org/1999/xhtml") {
        super();
        this.nodeType = 1;
        this.tagName = tagName;
        this.namespaceURI = ns;
        this.children = [];
        this.parentNode = null;
        this.isConnected = true;
      }
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      insertBefore(node, ref) {
        node.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        return node;
      }
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }
      remove() {
        this.parentNode?.removeChild(this);
      }
    }

    class MockElement extends MockNode {
      constructor(tagName, ns) {
        super(tagName, ns);
        this._attrs = new Map();
        this.style = {};
      }
      setAttribute(name, value) {
        this._attrs.set(String(name), String(value));
      }
      setAttributeNS(_ns, name, value) {
        this._attrs.set(String(name), String(value));
      }
      getAttribute(name) {
        return this._attrs.has(name) ? this._attrs.get(name) : null;
      }
      hasAttribute(name) {
        return this._attrs.has(name);
      }
      removeAttribute(name) {
        this._attrs.delete(name);
      }
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      }
      prepend(...nodes) {
        for (const n of nodes.reverse()) this.insertBefore(n, this.children[0] || null);
      }
      closest(selector) {
        if (
          selector === "a[download]" &&
          this instanceof MockAnchor &&
          this.hasAttribute("download")
        ) {
          return this;
        }
        return null;
      }
    }

    class MockScript extends MockElement {
      constructor() {
        super("SCRIPT");
      }
      get src() {
        return this.getAttribute("src") || "";
      }
      set src(v) {
        this.setAttribute("src", v);
      }
    }

    const nativeClicks = [];
    class MockAnchor extends MockElement {
      constructor() {
        super("A");
      }
      get href() {
        return this.getAttribute("href") || "";
      }
      set href(v) {
        this.setAttribute("href", v);
      }
      get download() {
        return this.getAttribute("download") || "";
      }
      set download(v) {
        this.setAttribute("download", v);
      }
      click() {
        nativeClicks.push({ href: this.href, download: this.download });
      }
    }

    class MockImage extends MockElement {
      constructor() {
        super("IMG");
      }
      get src() {
        return this.getAttribute("src") || "";
      }
      set src(v) {
        this._attrs.set("src", String(v));
      }
      get srcset() {
        return this.getAttribute("srcset") || "";
      }
      set srcset(v) {
        this._attrs.set("srcset", String(v));
      }
    }

    class MockMedia extends MockElement {
      constructor(tag = "VIDEO") {
        super(tag);
      }
      get src() {
        return this.getAttribute("src") || "";
      }
      set src(v) {
        this._attrs.set("src", String(v));
      }
    }

    class MockSvgImage extends MockElement {
      constructor() {
        super("image", "http://www.w3.org/2000/svg");
      }
    }

    const docTarget = new EventTarget();
    const headEl = new MockElement("HEAD");
    const bodyEl = new MockElement("BODY");
    const doc = {
      baseURI: "https://app.chost.dev/",
      documentElement: new MockElement("HTML"),
      head: headEl,
      body: bodyEl,
      createElement(tag) {
        if (tag === "a") return new MockAnchor();
        if (tag === "script") return new MockScript();
        return new MockElement(tag.toUpperCase());
      },
      addEventListener: docTarget.addEventListener.bind(docTarget),
      dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    };

    const config = {
      assetCdnPrefix: "",
      assetIntegrity: { "/codexhost-settings.js": settingsSri },
      tunnelOnly: false,
      moduleLoader: null,
    };
    const env = {
      window: { location: new URL("https://app.chost.dev/") },
      location: new URL("https://app.chost.dev/"),
      document: doc,
      URL: MockURL,
      Node: MockNode,
      Element: MockElement,
      HTMLScriptElement: MockScript,
      HTMLAnchorElement: MockAnchor,
      HTMLImageElement: MockImage,
      HTMLMediaElement: MockMedia,
      SVGImageElement: MockSvgImage,
      __CODEXHOST_DOWNLOAD_REVOKE_DELAY_MS__: 15,
      __CODEXHOST_MAX_AV_MEDIA_BYTES__: 1024,
    };

    const domProxies = installNoSwDomProxies(() => harness.session, config, env);

    try {
      // 1. Dynamic <script src="codexhost-settings.js"> WITHOUT CDN -> fetched via E2EE Blob & revoked on load.
      const s1 = new MockScript();
      s1.src = "codexhost-settings.js";
      headEl.append(s1);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(s1.src.startsWith("blob:https://app.chost.dev/test-"));
      assert.equal(await createdBlobs.get(s1.src).text(), settingsCode);
      const blobToRevoke = s1.src;
      s1.dispatchEvent(new Event("load"));
      assert.ok(revokedBlobs.includes(blobToRevoke));

      // 2. Dynamic <script src="codexhost-settings.js"> WITH CDN + SRI -> rewritten directly to CDN with integrity.
      config.assetCdnPrefix = "https://cdn.example.test/1.0.0";
      const s2 = new MockScript();
      s2.src = "codexhost-settings.js";
      headEl.appendChild(s2);
      assert.equal(s2.src, "https://cdn.example.test/1.0.0/codexhost-settings.js");
      assert.equal(s2.getAttribute("crossorigin"), "anonymous");
      assert.equal(s2.getAttribute("integrity"), settingsSri);

      // 3. Dynamic <script src="/plugins/demo/client.js?rev=1"> -> always over E2EE tunnel Blob.
      const s3 = new MockScript();
      s3.src = "/plugins/demo/client.js?rev=1";
      headEl.appendChild(s3);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(s3.src.startsWith("blob:https://app.chost.dev/test-"));
      assert.equal(await createdBlobs.get(s3.src).text(), "console.log('plugin');");

      // 4. Document capture-phase click on attached <a download="report.pdf"> AND detached a.click() with Content-Disposition.
      const attachedA = new MockAnchor();
      attachedA.href = "/api/workspace-file/download?id=1";
      attachedA.download = "report.pdf";
      const clickEv = new Event("click", { cancelable: true });
      Object.defineProperty(clickEv, "target", { value: attachedA });
      doc.dispatchEvent(clickEv);
      assert.equal(clickEv.defaultPrevented, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(nativeClicks.length, 1);
      assert.equal(nativeClicks[0].download, "report.pdf");
      assert.ok(nativeClicks[0].href.startsWith("blob:"));
      assert.equal(await createdBlobs.get(nativeClicks[0].href).text(), "PDF-DATA");

      const detachedA = new MockAnchor();
      detachedA.href = "/api/workspace-file/download?id=2";
      detachedA.setAttribute("download", "");
      detachedA.click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(nativeClicks.length, 2);
      assert.equal(nativeClicks[1].download, "测试.txt");
      assert.equal(await createdBlobs.get(nativeClicks[1].href).text(), "HELLO-CN");
      assert.ok(revokedBlobs.includes(nativeClicks[0].href));

      // 5. Video/media NEVER cached in mediaBlobCache, aborts on src change / removeAttribute, enforces cap, revokes one-shot URLs.
      const vid = new MockMedia("VIDEO");
      vid.src = "/api/workspace-file/video?id=hang";
      await new Promise((r) => setTimeout(r, 25));
      vid.src = "/api/workspace-file/video?id=small";
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(harness.rstStreams.length >= 1, "expected MUX_STREAM_RST when video src changed");
      assert.ok(vid.src.startsWith("blob:"));
      const smallVidBlob = vid.src;
      assert.equal(domProxies.mediaBlobCache.size, 0, "video must never enter mediaBlobCache");

      // removeAttribute("src") revokes the one-shot video Blob URL.
      vid.removeAttribute("src");
      assert.ok(revokedBlobs.includes(smallVidBlob));

      // Huge video exceeding cap (1024 B in test env) aborts cleanly without setting a Blob URL.
      const hugeVid = new MockMedia("VIDEO");
      hugeVid.src = "/api/workspace-file/video?id=huge";
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(hugeVid.src, "");

      // /api/workspace-file/media on <img> never caches, whereas /role-avatars/* DOES cache.
      const mediaImg = new MockImage();
      mediaImg.src = "/api/workspace-file/media?id=1";
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(mediaImg.src.startsWith("blob:"));
      assert.equal(domProxies.mediaBlobCache.size, 0);

      const avatarImg = new MockImage();
      avatarImg.src = "/role-avatars/alice.png";
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(avatarImg.src.startsWith("blob:"));
      assert.equal(domProxies.mediaBlobCache.size, 1);

      // 6. srcset on <img> & href / xlink:href on SVG <image>.
      const respImg = new MockImage();
      respImg.srcset = "/role-avatars/alice.png 1x, /harness-icons/codex.png 2x";
      await new Promise((r) => setTimeout(r, 40));
      assert.match(respImg.srcset, /^blob:[^\s]+ 1x, blob:[^\s]+ 2x$/);

      const svgImg1 = new MockSvgImage();
      svgImg1.setAttribute("href", "/harness-icons/codex.png");
      const svgImg2 = new MockSvgImage();
      svgImg2.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "/role-avatars/svg.png");
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(svgImg1.getAttribute("href").startsWith("blob:"));
      assert.ok(svgImg2.getAttribute("xlink:href").startsWith("blob:"));
    } finally {
      harness.session.close();
    }
  });

  it("loads and executes multi-file ES module graphs (static, re-export, diamond, relative ../, import.meta.url, dynamic import, SRI, cycles) in Tunnel-Only No-SW Mode", async () => {
    const files = {
      "/shared/state.js": `
        export let count = 0;
        export function bump(n = 1) { count += n; return count; }
      `,
      "/assets/leaf.js": `
        export const LEAF_TAG = "leaf-ok";
      `,
      "/assets/reexport.js": `
        export * from "./leaf.js";
        export { bump as bumpShared } from "../shared/state.js";
      `,
      "/assets/chunk.js": `
        import { bump } from "../shared/state.js";
        // Fake string must not be rewritten by naive regex:
        export const fakeLiteral = "import x from './does-not-exist.js'";
        export function runChunk() { return bump(10); }
      `,
      "/assets/lazy.js": `
        import { bump } from "../shared/state.js";
        export const lazyValue = "lazy:" + bump(100);
      `,
      "/assets/entry.js": `
        import { runChunk, fakeLiteral } from "./chunk.js";
        import { LEAF_TAG, bumpShared } from "./reexport.js";
        export const workerUrl = new URL("./pdf.worker.js", import.meta.url).href;
        export async function runAll() {
          const a = runChunk();
          const b = bumpShared(5);
          const lazy = await import("./lazy.js");
          return { a, b, leaf: LEAF_TAG, lazy: lazy.lazyValue, fakeLiteral, workerUrl };
        }
      `,
    };

    const sriMap = {};
    for (const [p, src] of Object.entries(files)) {
      sriMap[p] = await computeSha256Sri(utf8Encode(src));
    }

    const harness = await createLoopbackSession(async (req) => {
      if (files[req.path]) {
        return {
          status: 200,
          headers: { "content-type": "text/javascript" },
          body: files[req.path],
        };
      }
      return { status: 404, body: "not found" };
    });

    const prevTunnelImport = globalThis.__CODEXHOST_TUNNEL_IMPORT__;
    try {
      const loader = createTunnelModuleLoader({
        origin: "https://app.chost.dev",
        getIntegrity: (p) => sriMap[p] || null,
        fetchModuleText: async (modPath) => {
          const res = await fetchOverSessionNoSw(
            harness.session,
            new URL(modPath, "https://app.chost.dev"),
            { method: "GET" },
            null,
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.text();
        },
        // Use data: ESM URLs so Node's native `import()` executes the rewritten graph end-to-end!
        createBlobUrl: (code) =>
          `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`,
      });

      const entryUrl = await loader.loadModule("/assets/entry.js");
      const mod = await import(entryUrl);
      const result = await mod.runAll();

      assert.deepEqual(result, {
        a: 10,
        b: 15,
        leaf: "leaf-ok",
        lazy: "lazy:115",
        fakeLiteral: "import x from './does-not-exist.js'",
        workerUrl: "https://app.chost.dev/assets/pdf.worker.js",
      });

      // Tampered SRI must fail module loading cleanly.
      const badLoader = createTunnelModuleLoader({
        origin: "https://app.chost.dev",
        getIntegrity: () => sriMap["/assets/leaf.js"],
        fetchModuleText: async () => "export const tampered = true;",
        createBlobUrl: (code) => `blob:test/${code.length}`,
      });
      await assert.rejects(
        () => badLoader.loadModule("/assets/tampered.js"),
        /SRI verification failed/,
      );

      // Circular static imports emit an importmap during initial boot without deadlocking.
      const cycleFiles = {
        "/assets/a.js": `import { b } from "./b.js"; export const a = () => b;`,
        "/assets/b.js": `import { a } from "./a.js"; export const b = () => a;`,
      };
      let injectedMap = null;
      const cycleLoader = createTunnelModuleLoader({
        origin: "https://app.chost.dev",
        fetchModuleText: async (p) => cycleFiles[p],
        createBlobUrl: (_code, p) => `blob:https://app.chost.dev${p}`,
        canUseImportMap: () => true,
        injectImportMap: (map) => {
          injectedMap = map;
        },
      });
      const cycleEntry = await cycleLoader.loadModule("/assets/a.js", { allowImportMap: true });
      assert.equal(cycleEntry, "blob:https://app.chost.dev/assets/a.js");
      assert.deepEqual(injectedMap, {
        imports: {
          "https://app.chost.dev/assets/b.js": "blob:https://app.chost.dev/assets/b.js",
          "https://app.chost.dev/assets/a.js": "blob:https://app.chost.dev/assets/a.js",
        },
      });

      // Proxied Worker intercepts same-origin /assets/* module workers & /preview/* classic workers.
      const prevLoc = globalThis.location;
      globalThis.location = new URL("https://app.chost.dev/");
      const spawnedWorkers = [];
      class FakeBaseWorker extends EventTarget {
        constructor(url, opts) {
          super();
          this.url = url;
          this.opts = opts;
          this.posted = [];
          spawnedWorkers.push(this);
        }
        postMessage(msg) {
          this.posted.push(msg);
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent("message", { data: `ack:${msg}` }));
          });
        }
        terminate() {
          this.terminated = true;
        }
      }
      try {
        const ProxiedWorker = createProxiedWorkerClass(() => harness.session, {
          getModuleLoader: () => loader,
          BaseWorker: FakeBaseWorker,
        });
        const modWorker = new ProxiedWorker("/assets/leaf.js", { type: "module" });
        const workerReply = await new Promise((resolve) => {
          modWorker.onmessage = (ev) => resolve(ev.data);
          modWorker.postMessage("ping-mod");
        });
        assert.equal(workerReply, "ack:ping-mod");
        assert.equal(spawnedWorkers.length, 1);
        assert.ok(spawnedWorkers[0].url.startsWith("data:text/javascript;base64,"));
        modWorker.terminate();
        assert.equal(spawnedWorkers[0].terminated, true);
      } finally {
        if (prevLoc === undefined) delete globalThis.location;
        else globalThis.location = prevLoc;
      }
    } finally {
      if (prevTunnelImport === undefined) delete globalThis.__CODEXHOST_TUNNEL_IMPORT__;
      else globalThis.__CODEXHOST_TUNNEL_IMPORT__ = prevTunnelImport;
      harness.session.close();
    }
  });

  it("intercepts runtime Vite <link> stylesheets and modulepreload/preload tags in tunnel-nosw mode", async () => {
    const cssText = [
      '.dock { background: url("./dock-bg.svg"); }',
      '@font-face { src: url("/assets/mono.woff2") format("woff2"); }',
      '.ext { mask: url("https://cdn.external.example/mask.svg"); }',
      '.inline { background: url("data:image/png;base64,AA=="); }',
    ].join("\n");
    const extCssText = '.widget { background: url("./widget-icon.png"); }';
    const cssSri = await computeSha256Sri(utf8Encode(cssText));
    const chunkCode = 'export const DOCK = "ready";';
    const preloadChunkCode = 'export const PRELOAD = "ready";';

    const requestedPaths = [];
    const harness = await createLoopbackSession(async (req) => {
      requestedPaths.push(req.path);
      if (req.path === "/assets/DockSurface-test.css") {
        return { status: 200, headers: { "content-type": "text/css" }, body: cssText };
      }
      if (req.path === "/assets/concurrent.css") {
        return {
          status: 200,
          headers: { "content-type": "text/css" },
          body: ".c { display: grid; }",
        };
      }
      if (req.path === "/assets/tampered.css") {
        return {
          status: 200,
          headers: { "content-type": "text/css" },
          body: ".bad { color: red; }",
        };
      }
      if (req.path === "/assets/dock-bg.svg") {
        return { status: 200, headers: { "content-type": "image/svg+xml" }, body: "<svg/>" };
      }
      if (req.path === "/assets/mono.woff2") {
        return {
          status: 200,
          headers: { "content-type": "font/woff2" },
          body: new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
        };
      }
      if (req.path === "/api/extensions/assets/demo/panel.css") {
        return { status: 200, headers: { "content-type": "text/css" }, body: extCssText };
      }
      if (req.path === "/api/extensions/assets/demo/widget-icon.png") {
        return {
          status: 200,
          headers: { "content-type": "image/png" },
          body: new Uint8Array([137, 80, 78, 71]),
        };
      }
      if (req.path === "/assets/chunk-test.js") {
        return { status: 200, headers: { "content-type": "text/javascript" }, body: chunkCode };
      }
      if (req.path === "/assets/chunk-preload.js") {
        return {
          status: 200,
          headers: { "content-type": "text/javascript" },
          body: preloadChunkCode,
        };
      }
      return { status: 404, body: "not found" };
    });

    let blobSeq = 0;
    const createdBlobs = new Map();
    const MockURL = {
      createObjectURL(blob) {
        const url = `blob:https://192.168.1.5:8443/link-${++blobSeq}`;
        createdBlobs.set(url, blob);
        return url;
      },
      revokeObjectURL() {},
    };

    const rawOriginInsertions = [];

    class MockNode extends EventTarget {
      constructor(tagName = "") {
        super();
        this.nodeType = 1;
        this.tagName = tagName;
        this.children = [];
        this.parentNode = null;
        this.isConnected = true;
      }
      get firstChild() {
        return this.children[0] || null;
      }
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (child.tagName === "LINK") {
          const href = child.getAttribute?.("href") || "";
          if (href && !href.startsWith("blob:") && !href.startsWith("data:")) {
            rawOriginInsertions.push(href);
          } else if (href.startsWith("blob:") && child.rel === "stylesheet") {
            // Simulate browser asynchronous CSSOM load + native `load` event for blob stylesheets.
            queueMicrotask(() => {
              const ev = new Event("load");
              if (typeof child.onload === "function") child.onload(ev);
              child.dispatchEvent(ev);
            });
          }
        }
        return child;
      }
      insertBefore(node, ref) {
        node.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        if (node.tagName === "LINK") {
          const href = node.getAttribute?.("href") || "";
          if (href && !href.startsWith("blob:") && !href.startsWith("data:")) {
            rawOriginInsertions.push(href);
          } else if (href.startsWith("blob:") && node.rel === "stylesheet") {
            queueMicrotask(() => {
              const ev = new Event("load");
              if (typeof node.onload === "function") node.onload(ev);
              node.dispatchEvent(ev);
            });
          }
        }
        return node;
      }
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }
      remove() {
        this.parentNode?.removeChild(this);
      }
    }

    class MockElement extends MockNode {
      constructor(tagName) {
        super(tagName);
        this._attrs = new Map();
      }
      setAttribute(name, value) {
        this._attrs.set(String(name), String(value));
      }
      getAttribute(name) {
        return this._attrs.has(name) ? this._attrs.get(name) : null;
      }
      hasAttribute(name) {
        return this._attrs.has(name);
      }
      removeAttribute(name) {
        this._attrs.delete(name);
      }
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      }
      prepend(...nodes) {
        for (const n of nodes.reverse()) this.insertBefore(n, this.firstChild);
      }
    }

    class MockLink extends MockElement {
      constructor() {
        super("LINK");
        this.onload = null;
        this.onerror = null;
      }
      get rel() {
        return this.getAttribute("rel") || "";
      }
      set rel(v) {
        this.setAttribute("rel", v);
      }
      get as() {
        return this.getAttribute("as") || "";
      }
      set as(v) {
        this.setAttribute("as", v);
      }
      get href() {
        return this.getAttribute("href") || "";
      }
      set href(v) {
        this.setAttribute("href", v);
      }
      get type() {
        return this.getAttribute("type") || "";
      }
      set type(v) {
        this.setAttribute("type", v);
      }
    }

    const headEl = new MockElement("HEAD");
    const doc = {
      baseURI: "https://192.168.1.5:8443/",
      documentElement: new MockElement("HTML"),
      head: headEl,
      body: new MockElement("BODY"),
      createElement(tag) {
        if (tag === "link") return new MockLink();
        return new MockElement(tag.toUpperCase());
      },
    };

    const prevTunnelImport = globalThis.__CODEXHOST_TUNNEL_IMPORT__;
    const moduleLoader = createTunnelModuleLoader({
      origin: "https://192.168.1.5:8443",
      fetchModuleText: async (modPath) => {
        const res = await fetchOverSessionNoSw(
          harness.session,
          new URL(modPath, "https://192.168.1.5:8443"),
          { method: "GET" },
          null,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      },
      createBlobUrl: (code) =>
        MockURL.createObjectURL(new Blob([code], { type: "text/javascript" })),
    });

    const config = {
      assetCdnPrefix: "",
      assetIntegrity: {
        "/assets/DockSurface-test.css": cssSri,
        "/assets/tampered.css": cssSri,
      },
      tunnelOnly: true,
      moduleLoader,
    };

    const env = {
      window: { location: new URL("https://192.168.1.5:8443/") },
      location: new URL("https://192.168.1.5:8443/"),
      document: doc,
      URL: MockURL,
      Node: MockNode,
      Element: MockElement,
      HTMLLinkElement: MockLink,
    };

    const domProxies = installNoSwDomProxies(() => harness.session, config, env);

    try {
      // 1. Dynamic <link rel="stylesheet" href="/assets/DockSurface-test.css"> (Vite __vitePreload order:
      //    appendChild FIRST, addEventListener("load"/"error") immediately AFTER).
      const cssLink = new MockLink();
      cssLink.rel = "stylesheet";
      cssLink.href = "/assets/DockSurface-test.css";
      cssLink.setAttribute("integrity", cssSri);
      let cssOnloadFired = 0;
      let cssErrorFired = 0;
      cssLink.onload = () => {
        cssOnloadFired += 1;
      };
      cssLink.onerror = () => {
        cssErrorFired += 1;
      };
      headEl.appendChild(cssLink);

      await new Promise((resolve, reject) => {
        cssLink.addEventListener("load", () => resolve());
        cssLink.addEventListener("error", () => reject(new Error("unexpected css error")));
      });

      assert.equal(rawOriginInsertions.length, 0, "must never insert unproxied /assets CSS link");
      assert.equal(cssOnloadFired, 1);
      assert.equal(cssErrorFired, 0);
      assert.ok(cssLink.href.startsWith("blob:https://192.168.1.5:8443/link-"));
      assert.equal(cssLink.type, "text/css");
      assert.equal(cssLink.getAttribute("integrity"), null);
      assert.equal(
        cssLink.getAttribute("data-codexhost-tunnel-href"),
        "/assets/DockSurface-test.css",
      );

      const cssBlob = createdBlobs.get(cssLink.href);
      assert.equal(cssBlob.type, "text/css");
      const rewrittenCss = await cssBlob.text();
      assert.match(
        rewrittenCss,
        /\.dock \{ background: url\("blob:https:\/\/192\.168\.1\.5:8443\/link-\d+"\); \}/,
      );
      assert.match(
        rewrittenCss,
        /@font-face \{ src: url\("blob:https:\/\/192\.168\.1\.5:8443\/link-\d+"\) format\("woff2"\); \}/,
      );
      assert.match(rewrittenCss, /https:\/\/cdn\.external\.example\/mask\.svg/);
      assert.match(rewrittenCss, /data:image\/png;base64,AA==/);

      // 2. Duplicate preload reuses cached CSS Blob URL with zero extra tunnel fetches or Blob allocations.
      const fetchCountAfterFirst = requestedPaths.filter(
        (p) => p === "/assets/DockSurface-test.css",
      ).length;
      const blobCountAfterFirst = createdBlobs.size;
      assert.equal(fetchCountAfterFirst, 1);

      const dupCssLink = new MockLink();
      dupCssLink.rel = "stylesheet";
      dupCssLink.href = "/assets/DockSurface-test.css";
      headEl.append(dupCssLink);
      await new Promise((resolve, reject) => {
        dupCssLink.addEventListener("load", () => resolve());
        dupCssLink.addEventListener("error", () => reject(new Error("unexpected dup css error")));
      });
      assert.equal(dupCssLink.href, cssLink.href);
      assert.equal(
        requestedPaths.filter((p) => p === "/assets/DockSurface-test.css").length,
        1,
        "cached CSS must not refetch over tunnel",
      );
      assert.equal(
        createdBlobs.size,
        blobCountAfterFirst,
        "cached CSS must not allocate extra Blobs",
      );
      assert.equal(domProxies.cssBlobCache.get("/assets/DockSurface-test.css"), cssLink.href);

      // 2b. Concurrent duplicate preloads share one in-flight tunnel fetch and identical Blob URL.
      const concA = new MockLink();
      concA.rel = "stylesheet";
      concA.href = "/assets/concurrent.css";
      const concB = new MockLink();
      concB.rel = "stylesheet";
      concB.href = "/assets/concurrent.css";
      headEl.appendChild(concA);
      headEl.appendChild(concB);
      await Promise.all([
        new Promise((resolve, reject) => {
          concA.addEventListener("load", () => resolve());
          concA.addEventListener("error", () => reject(new Error("concA failed")));
        }),
        new Promise((resolve, reject) => {
          concB.addEventListener("load", () => resolve());
          concB.addEventListener("error", () => reject(new Error("concB failed")));
        }),
      ]);
      assert.equal(concA.href, concB.href);
      assert.equal(
        requestedPaths.filter((p) => p === "/assets/concurrent.css").length,
        1,
        "concurrent preloads must coalesce into a single tunnel fetch",
      );

      // 3. Extension stylesheet under /api/extensions/assets/* via prepend() also proxies cleanly.
      const extLink = new MockLink();
      extLink.rel = "stylesheet";
      extLink.href = "/api/extensions/assets/demo/panel.css";
      headEl.prepend(extLink);
      await new Promise((resolve, reject) => {
        extLink.addEventListener("load", () => resolve());
        extLink.addEventListener("error", () => reject(new Error("unexpected ext css error")));
      });
      assert.ok(extLink.href.startsWith("blob:"));
      const rewrittenExtCss = await createdBlobs.get(extLink.href).text();
      assert.match(rewrittenExtCss, /url\("blob:https:\/\/192\.168\.1\.5:8443\/link-\d+"\)/);

      // 4. Tampered SRI stylesheet fires `error`, does NOT attach to DOM, and does NOT cache.
      const badLink = new MockLink();
      badLink.rel = "stylesheet";
      badLink.href = "/assets/tampered.css";
      let badOnerrorFired = 0;
      badLink.onerror = () => {
        badOnerrorFired += 1;
      };
      headEl.appendChild(badLink);
      await new Promise((resolve, reject) => {
        badLink.addEventListener("error", () => resolve());
        badLink.addEventListener("load", () => reject(new Error("tampered CSS must not load")));
      });
      assert.equal(badOnerrorFired, 1);
      assert.equal(badLink.parentNode, null);
      assert.equal(domProxies.cssBlobCache.has("/assets/tampered.css"), false);

      // 5. Dynamic <link rel="modulepreload" href="/assets/chunk-test.js"> warms tunnelModuleLoader
      //    without hitting raw origin and dispatches `load` cleanly (both onload & addEventListener).
      const modPreload = new MockLink();
      modPreload.rel = "modulepreload";
      modPreload.href = "/assets/chunk-test.js";
      let modOnloadFired = 0;
      modPreload.onload = () => {
        modOnloadFired += 1;
      };
      headEl.appendChild(modPreload);
      await new Promise((resolve, reject) => {
        modPreload.addEventListener("load", () => resolve());
        modPreload.addEventListener("error", () =>
          reject(new Error("unexpected modulepreload error")),
        );
      });
      assert.equal(modOnloadFired, 1);
      assert.equal(
        modPreload.parentNode,
        null,
        "modulepreload must not append unproxied link to DOM",
      );
      assert.ok(moduleLoader.cache.has("/assets/chunk-test.js"));
      assert.ok(moduleLoader.cache.get("/assets/chunk-test.js").startsWith("blob:"));

      // 6. Dynamic <link rel="preload" as="script" href="/assets/chunk-preload.js"> via insertBefore.
      const scriptPreload = new MockLink();
      scriptPreload.rel = "preload";
      scriptPreload.as = "script";
      scriptPreload.href = "/assets/chunk-preload.js";
      headEl.insertBefore(scriptPreload, headEl.firstChild);
      await new Promise((resolve, reject) => {
        scriptPreload.addEventListener("load", () => resolve());
        scriptPreload.addEventListener("error", () =>
          reject(new Error("unexpected script preload error")),
        );
      });
      assert.equal(scriptPreload.parentNode, null);
      assert.ok(moduleLoader.cache.has("/assets/chunk-preload.js"));

      // 7. Missing modulepreload target dispatches `error` cleanly without raw origin insertion.
      const missingPreload = new MockLink();
      missingPreload.rel = "modulepreload";
      missingPreload.href = "/assets/missing-chunk.js";
      headEl.appendChild(missingPreload);
      await new Promise((resolve, reject) => {
        missingPreload.addEventListener("error", () => resolve());
        missingPreload.addEventListener("load", () =>
          reject(new Error("missing chunk must error")),
        );
      });
      assert.equal(rawOriginInsertions.length, 0);
    } finally {
      if (prevTunnelImport === undefined) delete globalThis.__CODEXHOST_TUNNEL_IMPORT__;
      else globalThis.__CODEXHOST_TUNNEL_IMPORT__ = prevTunnelImport;
      harness.session.close();
    }
  });

  it("caches SecurityError on serviceWorker.register so self-signed certs only register once", async () => {
    // 1. Immediate SecurityError during kickOffEarly caches permanent block across subsequent calls.
    let registerCalls = 0;
    const secErr = new DOMException(
      "Failed to register a ServiceWorker: An SSL certificate error occurred when fetching the script.",
      "SecurityError",
    );
    const controller = createSwRegistrationController(() => ({
      register() {
        registerCalls += 1;
        return Promise.reject(secErr);
      },
    }));

    assert.equal(controller.isPermanentlyBlocked(), false);
    const earlyRes = await controller.kickOffEarly();
    assert.equal(earlyRes, null);
    assert.equal(registerCalls, 1);
    assert.equal(controller.isPermanentlyBlocked(), true);

    await assert.rejects(
      () => controller.register(),
      (err) => err === secErr,
    );
    assert.equal(controller.kickOffEarly(), null);
    assert.equal(registerCalls, 1, "must not re-invoke serviceWorker.register after SecurityError");

    // 2. Concurrent in-flight kickOffEarly + register shares the single pending registration attempt.
    let inflightCalls = 0;
    let rejectInflight;
    const inflightController = createSwRegistrationController(() => ({
      register() {
        inflightCalls += 1;
        return new Promise((_resolve, reject) => {
          rejectInflight = reject;
        });
      },
    }));

    const earlyPending = inflightController.kickOffEarly();
    const secondPending = inflightController.register();
    assert.equal(inflightCalls, 1);
    rejectInflight(secErr);

    assert.equal(await earlyPending, null);
    await assert.rejects(
      () => secondPending,
      (err) => err === secErr,
    );
    assert.equal(inflightController.isPermanentlyBlocked(), true);
    await assert.rejects(
      () => inflightController.register(),
      (err) => err === secErr,
    );
    assert.equal(inflightCalls, 1);

    // 3. Transient non-SecurityError does not permanently block future retries.
    let transientCalls = 0;
    const fakeReg = { active: { state: "activated" } };
    const transientController = createSwRegistrationController(() => ({
      register() {
        transientCalls += 1;
        if (transientCalls === 1) {
          return Promise.reject(new TypeError("Failed to fetch /sw.js"));
        }
        return Promise.resolve(fakeReg);
      },
    }));

    assert.equal(await transientController.kickOffEarly(), null);
    assert.equal(transientController.isPermanentlyBlocked(), false);
    assert.equal(await transientController.register(), fakeReg);
    assert.equal(transientCalls, 2);
  });
});

describe("Relay v2 __CODEXHOST_RELAY_V2__ global bridge contract", () => {
  it("exposes hostId, noSw, updateCurrentHostKey, and signOut cleanly", async () => {
    const store = new Map();
    const prevStorage = globalThis.localStorage;
    const prevGlobal = globalThis.__CODEXHOST_RELAY_V2__;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };

    class InertWs {
      constructor() {
        this.readyState = 0;
        this.closed = false;
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }

    try {
      const app = new ShellApp({ WebSocketImpl: InertWs });
      const bridge = globalThis.__CODEXHOST_RELAY_V2__;
      assert.equal(bridge.hostId, "");
      assert.equal(bridge.noSw, false);
      assert.equal(bridge.getState().noSw, false);

      // Connect sets hostId BEFORE SPA mounts.
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: "host-track-c-01",
        key: "initial-psk-111",
        label: "Studio Mac",
      });
      assert.equal(bridge.hostId, "host-track-c-01");
      assert.equal(bridge.getState().hostId, "host-track-c-01");
      assert.equal(bridge.getCurrentHostName(), "Studio Mac");
      assert.equal(app.session.key, "initial-psk-111");

      // updateCurrentHostKey validates input, updates localStorage & session key without closing session.
      assert.equal(bridge.updateCurrentHostKey(""), false);
      assert.equal(bridge.updateCurrentHostKey("   "), false);
      assert.equal(bridge.updateCurrentHostKey(null), false);
      assert.equal(bridge.updateCurrentHostKey("rotated-psk-999"), true);
      assert.equal(app.session.key, "rotated-psk-999");
      assert.equal(app.session._closedByUser, false);
      const savedAfterRotate = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(savedAfterRotate[0].key, "rotated-psk-999");

      // noSw getter & getState().noSw stay in sync.
      app.noSw = true;
      assert.equal(bridge.noSw, true);
      assert.equal(bridge.getState().noSw, true);

      // signOut disconnects session, unbinds SW bridge, clears active host + saved PSK.
      let swUnbound = 0;
      app.swBridge = {
        unbind() {
          swUnbound += 1;
        },
      };
      const prevSession = app.session;
      await bridge.signOut();
      assert.equal(prevSession._closedByUser, true);
      assert.equal(swUnbound, 1);
      assert.equal(bridge.hostId, "");
      assert.equal(bridge.noSw, false);
      assert.equal(store.get("codexhost.relayV2.activeHost.v1"), undefined);
      assert.deepEqual(JSON.parse(store.get("codexhost.relayV2.hosts.v1")), []);
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevGlobal === undefined) delete globalThis.__CODEXHOST_RELAY_V2__;
      else globalThis.__CODEXHOST_RELAY_V2__ = prevGlobal;
    }
  });
});

describe("Relay v2 pure-JS QR decoder fallback (qr.js)", () => {
  function rasterizeQrRgba(text, options = {}) {
    const {
      ecc = "M",
      border = 2,
      scale = 5,
      padX = 0,
      padY = 0,
      invert = false,
      tilt = 0,
      corruptModules = 0,
      outerBg = 255,
    } = options;
    const qr = encodeQr(text, { ecc, border });
    const n = qr.size;
    const grid = qr.data.map((row) => row.slice());
    for (let i = 0; i < corruptModules; i += 1) {
      const ry = border + 10 + i;
      const rx = border + 10 + ((i * 3) % Math.max(1, n - 2 * border - 12));
      if (ry < n - border && rx < n - border) grid[ry][rx] = !grid[ry][rx];
    }

    if (tilt > 0) {
      const w = 520;
      const h = 520;
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const nx = (x - w / 2) / 160;
          const ny = (y - h / 2) / 160;
          const z = 1 + tilt * nx + tilt * ny;
          const mx = Math.floor((nx / z + 1) * 0.5 * n);
          const my = Math.floor((ny / z + 1) * 0.5 * n);
          let lum = outerBg;
          if (mx >= 0 && mx < n && my >= 0 && my < n) {
            lum = grid[my][mx] ? 16 : 246;
          }
          const idx = (y * w + x) * 4;
          rgba[idx] = rgba[idx + 1] = rgba[idx + 2] = lum;
          rgba[idx + 3] = 255;
        }
      }
      return { rgba, width: w, height: h, qr };
    }

    const width = n * scale + padX * 2;
    const height = n * scale + padY * 2;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const mx = Math.floor((x - padX) / scale);
        const my = Math.floor((y - padY) / scale);
        let lum = outerBg;
        if (mx >= 0 && mx < n && my >= 0 && my < n) {
          lum = grid[my][mx] ? 0 : 255;
          if (invert) lum = 255 - lum;
        }
        const idx = (y * width + x) * 4;
        rgba[idx] = rgba[idx + 1] = rgba[idx + 2] = lum;
        rgba[idx + 3] = 255;
      }
    }
    return { rgba, width, height, qr };
  }

  it("decodes real generated CodexHost official and self-hosted pairing QR codes", () => {
    const officialUrl =
      "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=a7f9c2e1b4d806319542ab3c4d&key=k_9f8e7d6c5b4a3210fedcba9876543210abcdef123456";
    const selfHostedUrl =
      "https://app.chost.dev/#v=2&relay=https%3A%2F%2F198.51.100.42%3A8443&host=f4e3d2c1b0a987654321fe&key=k_selfhosted_secret_9876543210&pin=47DEQpj8HBSa%2B%2FTImW%2B5JCeuQeRkm5NMpJWZG3hSuFU%3D&name=%E5%8A%9E%E5%85%AC%E5%AE%A4%20Mac%20Studio";

    // Direct matrix decode (borderless)
    const rawQr = encodeQr(officialUrl, { ecc: "M", border: 0 });
    const flatMatrix = new Uint8Array(rawQr.size * rawQr.size);
    for (let r = 0; r < rawQr.size; r += 1) {
      for (let c = 0; c < rawQr.size; c += 1) {
        flatMatrix[r * rawQr.size + c] = rawQr.data[r][c] ? 1 : 0;
      }
    }
    assert.equal(decodeQrMatrix(flatMatrix, rawQr.size), officialUrl);

    // Real RGBA decoding across official, dark screenshot plate, inverted, RS-corrupted, and keystone tilt
    const officialImg = rasterizeQrRgba(officialUrl, { ecc: "M", border: 2, scale: 5 });
    const decodedOfficial = decodeQrFromRgba(
      officialImg.rgba,
      officialImg.width,
      officialImg.height,
    );
    assert.equal(decodedOfficial, officialUrl);
    const parsedOfficial = parseFragmentProfile(decodedOfficial);
    assert.deepEqual(parsedOfficial, {
      relayUrl: "https://ws.chost.dev",
      hostId: "a7f9c2e1b4d806319542ab3c4d",
      key: "k_9f8e7d6c5b4a3210fedcba9876543210abcdef123456",
      pin: "",
      label: "",
    });

    const selfImg = rasterizeQrRgba(selfHostedUrl, {
      ecc: "M",
      border: 2,
      scale: 5,
      padX: 120,
      padY: 80,
      outerBg: 21,
    });
    const decodedSelf = decodeQrFromRgba(selfImg.rgba, selfImg.width, selfImg.height);
    assert.equal(decodedSelf, selfHostedUrl);
    const parsedSelf = parseFragmentProfile(decodedSelf);
    assert.equal(parsedSelf.relayUrl, "https://198.51.100.42:8443");
    assert.equal(parsedSelf.pin, "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
    assert.equal(parsedSelf.label, "办公室 Mac Studio");

    // Perspective keystone tilt + Reed-Solomon error correction + inverted polarity
    const tilted = rasterizeQrRgba(officialUrl, { tilt: 0.14, outerBg: 230 });
    assert.equal(decodeQrFromRgba(tilted.rgba, tilted.width, tilted.height), officialUrl);

    const corrupted = rasterizeQrRgba(officialUrl, { corruptModules: 6, scale: 5 });
    assert.equal(decodeQrFromRgba(corrupted.rgba, corrupted.width, corrupted.height), officialUrl);

    const inverted = rasterizeQrRgba(officialUrl, { invert: true, scale: 5 });
    assert.equal(decodeQrFromRgba(inverted.rgba, inverted.width, inverted.height), officialUrl);
  });
});

describe("Relay v2 Add Computer minimal UI state machine", () => {
  it("starts with manual credentials collapsed, expands cleanly, and shows parsed confirmation card", async () => {
    const store = new Map();
    const prevStorage = globalThis.localStorage;
    const prevGlobal = globalThis.__CODEXHOST_RELAY_V2__;
    const prevDoc = globalThis.document;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };

    const fakeRoot = {
      innerHTML: "",
      onclick: null,
      querySelector() {
        return null;
      },
      contains() {
        return true;
      },
    };
    globalThis.document = {
      documentElement: { lang: "en" },
      getElementById(id) {
        return id === "shell-root" ? fakeRoot : null;
      },
    };

    class InertWs {
      close() {}
    }

    try {
      const app = new ShellApp({ WebSocketImpl: InertWs });
      app.showManualForm = true;
      app.render();

      // Default view: paste input + QR actions + COLLAPSED manual disclosure (no hostId/key fields).
      assert.equal(app.manualExpanded, false);
      assert.match(fakeRoot.innerHTML, /name="paste"/);
      assert.match(fakeRoot.innerHTML, /data-action="open-qr-scanner"/);
      assert.match(fakeRoot.innerHTML, /data-action="pick-qr-image"/);
      assert.match(
        fakeRoot.innerHTML,
        /data-action="toggle-manual-fields"[^>]*aria-expanded="false"/,
      );
      assert.doesNotMatch(fakeRoot.innerHTML, /name="hostId"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /name="key"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /relay\.chost\.dev/);

      // Expanding manual credentials reveals official relay label (never raw ws.chost.dev) and credential inputs.
      app.manualExpanded = true;
      app.render();
      assert.match(
        fakeRoot.innerHTML,
        /data-action="toggle-manual-fields"[^>]*aria-expanded="true"/,
      );
      assert.doesNotMatch(fakeRoot.innerHTML, /ws\.chost\.dev/);
      assert.match(fakeRoot.innerHTML, /Default official relay/);
      assert.match(fakeRoot.innerHTML, /Official Relay/);
      assert.match(fakeRoot.innerHTML, /name="hostId"/);
      assert.match(fakeRoot.innerHTML, /name="key"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /name="pin"/);

      // Switching to self-hosted + IP literal auto-reveals SPKI pin input.
      app.relayMode = "self-hosted";
      app.formState.relayUrl = "https://198.51.100.42:8443";
      app.render();
      assert.match(fakeRoot.innerHTML, /name="relayUrl"/);
      assert.match(fakeRoot.innerHTML, /name="pin"/);

      // Applying a parsed pairing link transitions immediately to the Parsed Confirmation Card
      // with editable label, localized official relay badge (never raw ws.chost.dev), and edit/repaste escape hatches.
      const applied = app._applyParsedLink(
        "https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=a7f9c2e1b4d806319542ab&key=k_secret_9876543210&name=Studio%20Mac",
      );
      assert.equal(applied, true);
      assert.equal(app.parsedFromLink, true);
      assert.equal(app.manualExpanded, false);
      assert.match(fakeRoot.innerHTML, /id="ch-parsed-label"[^>]*value="Studio Mac"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /ws\.chost\.dev/);
      assert.match(fakeRoot.innerHTML, /Official Relay/);
      assert.match(fakeRoot.innerHTML, /data-action="edit-parsed"/);
      assert.match(fakeRoot.innerHTML, /data-action="repaste-link"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /name="paste"/);

      // QR scanner without mediaDevices falls back gracefully with Choose QR image action.
      await app._startQrScanner();
      assert.equal(app.qrScannerOpen, true);
      assert.equal(app.qrStatus, "error");
      assert.match(fakeRoot.innerHTML, /data-action="pick-qr-image"/);
      assert.match(fakeRoot.innerHTML, /data-action="close-qr-scanner"/);
      app._stopQrScanner();
      assert.equal(app.qrScannerOpen, false);
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevGlobal === undefined) delete globalThis.__CODEXHOST_RELAY_V2__;
      else globalThis.__CODEXHOST_RELAY_V2__ = prevGlobal;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });

  it("supports inline rename, auto hostname adoption without overwriting customLabel, delete, clear all, and ephemeral sessions", async () => {
    const store = new Map();
    const prevStorage = globalThis.localStorage;
    const prevGlobal = globalThis.__CODEXHOST_RELAY_V2__;
    const prevDoc = globalThis.document;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };

    const fakeRoot = {
      innerHTML: "",
      onclick: null,
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      contains() {
        return true;
      },
    };
    globalThis.document = {
      documentElement: { lang: "en" },
      title: "",
      getElementById(id) {
        return id === "shell-root" ? fakeRoot : null;
      },
    };

    class InertWs {
      constructor() {
        this.readyState = 0;
        this.closed = false;
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }

    try {
      assert.equal(sanitizeRemoteHostName("  MacBook-Pro.local "), "MacBook-Pro");
      assert.equal(sanitizeRemoteHostName("lab-server.LAN"), "lab-server");
      assert.equal(
        shouldAdoptAutoHostName({ hostId: "3vgt64az999999", label: "Host 3vgt64az" }),
        true,
      );
      assert.equal(
        shouldAdoptAutoHostName({
          hostId: "3vgt64az999999",
          label: "Host 3vgt64az",
          customLabel: true,
        }),
        false,
      );
      assert.equal(
        shouldAdoptAutoHostName({
          hostId: "3vgt64az999999",
          label: "Studio Mac",
          customLabel: false,
        }),
        false,
      );

      const app = new ShellApp({ WebSocketImpl: InertWs });
      const bridge = globalThis.__CODEXHOST_RELAY_V2__;

      // 1) Empty state (0 hosts, unsigned-in) lands on iOS-aligned onboarding gate without back link.
      app.render();
      assert.match(fakeRoot.innerHTML, /\/cove-otter-day\.webp/);
      assert.match(fakeRoot.innerHTML, /\/cove-otter-night\.webp/);
      assert.doesNotMatch(fakeRoot.innerHTML, /class="back-row"/);
      assert.match(fakeRoot.innerHTML, /data-action="acct-start-login"/);
      assert.match(fakeRoot.innerHTML, /data-action="continue-without-account"/);
      assert.match(fakeRoot.innerHTML, /id="sync-hub"/);

      // 2) Ephemeral session leaves ZERO localStorage writes across connect, ready (auto-hostname), updateCurrentHostKey, and signOut.
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: "3vgt64az1234567890",
        key: "ephemeral-secret-key",
        label: "Host 3vgt64az",
        customLabel: false,
        ephemeral: true,
      });
      assert.equal(store.has("codexhost.relayV2.hosts.v1"), false);
      assert.equal(store.has("codexhost.relayV2.activeHost.v1"), false);
      assert.equal(bridge.getState().ephemeral, true);

      // Simulate ready with ServerHello hostName while appMounted=true so SW/DOM mount is skipped.
      app.appMounted = true;
      await app._onSessionState(app.session, {
        state: "ready",
        resumed: true,
        meta: { appVersion: "1.9.0", hostName: "Shared-MacBook-Pro.local" },
      });
      assert.equal(bridge.getCurrentHostName(), "Shared-MacBook-Pro");
      assert.equal(store.has("codexhost.relayV2.hosts.v1"), false);
      assert.equal(store.has("codexhost.relayV2.activeHost.v1"), false);

      // updateCurrentHostKey on ephemeral session updates memory only, zero localStorage writes.
      assert.equal(bridge.updateCurrentHostKey("ephemeral-rotated-key"), true);
      assert.equal(app.session.key, "ephemeral-rotated-key");
      assert.equal(store.has("codexhost.relayV2.hosts.v1"), false);

      app.appMounted = false;
      await bridge.signOut();
      assert.equal(store.has("codexhost.relayV2.hosts.v1"), false);
      assert.equal(store.has("codexhost.relayV2.activeHost.v1"), false);

      // 3) Saved host: auto-hostname adopts real hostname on ready, then inline rename sets customLabel=true
      //    and subsequent ready events with another hostName NEVER overwrite the user's custom label.
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: "3vgt64az1234567890",
        key: "saved-secret-01",
        label: "Host 3vgt64az",
        customLabel: false,
      });
      app.appMounted = true;
      await app._onSessionState(app.session, {
        state: "ready",
        resumed: true,
        meta: { appVersion: "2.0.0", hostName: "Mac-Studio.local", platform: "darwin" },
      });
      assert.equal(bridge.getCurrentHostName(), "Mac-Studio");
      let savedHosts = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(savedHosts.length, 1);
      assert.equal(savedHosts[0].label, "Mac-Studio");
      assert.equal(savedHosts[0].customLabel, false);
      assert.equal(savedHosts[0].platform, "mac");

      // Inline rename persists customLabel: true and updates getCurrentHostName() immediately.
      const renamed = app.renameSavedHost(
        "3vgt64az1234567890",
        "https://ws.chost.dev",
        "Office Mac Studio",
      );
      assert.equal(renamed.label, "Office Mac Studio");
      assert.equal(renamed.customLabel, true);
      assert.equal(renamed.platform, "mac");
      assert.equal(bridge.getCurrentHostName(), "Office Mac Studio");
      savedHosts = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(savedHosts[0].label, "Office Mac Studio");
      assert.equal(savedHosts[0].customLabel, true);

      // Even if a future ServerHello reports another hostName and updated platform, customLabel is never overwritten
      // while platform persists cleanly.
      await app._onSessionState(app.session, {
        state: "ready",
        resumed: true,
        meta: { appVersion: "2.0.1", hostName: "Different-Name", platform: "win32" },
      });
      assert.equal(bridge.getCurrentHostName(), "Office Mac Studio");
      savedHosts = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(savedHosts[0].label, "Office Mac Studio");
      assert.equal(savedHosts[0].customLabel, true);
      assert.equal(savedHosts[0].platform, "windows");

      // Restore mac platform for subsequent assertions.
      await app._onSessionState(app.session, {
        state: "ready",
        resumed: true,
        meta: { appVersion: "2.0.2", platform: "darwin" },
      });
      savedHosts = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(savedHosts[0].platform, "mac");
      assert.equal(savedHosts[0].customLabel, true);

      // switchHost preserves saved hosts while clearing active ref.
      app.appMounted = false;
      bridge.switchHost();
      assert.equal(store.get("codexhost.relayV2.activeHost.v1"), undefined);
      assert.equal(JSON.parse(store.get("codexhost.relayV2.hosts.v1")).length, 1);

      // listSavedHosts never exposes access keys; connectSavedHost switches directly without host chooser.
      const listedBefore = bridge.listSavedHosts();
      assert.equal(listedBefore.length, 1);
      assert.equal(listedBefore[0].name, "Office Mac Studio");
      assert.equal("key" in listedBefore[0], false);
      const replaced = [];
      const origWindow = globalThis.window;
      globalThis.window = { location: { replace: (href) => replaced.push(href) } };
      app.appMounted = true;
      try {
        assert.equal(bridge.connectSavedHost("3vgt64az1234567890", "https://ws.chost.dev"), true);
        assert.equal(
          JSON.parse(store.get("codexhost.relayV2.activeHost.v1")).hostId,
          "3vgt64az1234567890",
        );
        assert.deepEqual(replaced, ["/"]);
        assert.equal(bridge.connectSavedHost("nonexistent-host", "https://ws.chost.dev"), false);
      } finally {
        globalThis.window = origWindow;
        app.appMounted = false;
      }
      bridge.switchHost();

      // Ephemeral signOut for same hostId must NOT delete the previously saved host entry.
      app.connect({
        relayUrl: "https://ws.chost.dev",
        hostId: "3vgt64az1234567890",
        key: "ephemeral-temp-key",
        label: "Temp",
        ephemeral: true,
      });
      await bridge.signOut();
      assert.equal(JSON.parse(store.get("codexhost.relayV2.hosts.v1")).length, 1);

      // Add a second saved host -> hosts list renders adaptive 2-host grid + "clear all" button,
      // hiding raw ws.chost.dev on official host cards while showing custom relay host on self-hosted cards.
      store.set(
        "codexhost.relayV2.hosts.v1",
        JSON.stringify([
          ...JSON.parse(store.get("codexhost.relayV2.hosts.v1")),
          {
            hostId: "9zxy1234567890abcd",
            relayUrl: "https://relay.lab.internal",
            key: "secret-02",
            pin: "",
            label: "Lab Server",
            customLabel: false,
            lastConnectedAt: Date.now() - 60_000,
            lastAppVersion: "2.0.0",
          },
        ]),
      );
      app.render();
      assert.match(fakeRoot.innerHTML, /data-count="2"/);
      assert.match(fakeRoot.innerHTML, /data-action="prompt-clear-all"/);
      assert.match(fakeRoot.innerHTML, /data-action="start-rename"/);
      assert.match(fakeRoot.innerHTML, /data-action="prompt-delete"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /ws\.chost\.dev/);
      assert.match(fakeRoot.innerHTML, /relay\.lab\.internal/);
      assert.match(fakeRoot.innerHTML, /data-os="mac"/);
      assert.match(fakeRoot.innerHTML, /data-os="linux"/);

      // Direct renameHost helper validates non-empty input and updates persisted entry.
      assert.equal(renameHost("9zxy1234567890abcd", "https://relay.lab.internal", "   "), null);
      assert.equal(
        renameHost("9zxy1234567890abcd", "https://relay.lab.internal", "Home Lab")?.customLabel,
        true,
      );

      // Clear all saved hosts wipes localStorage and transitions directly back to Empty State (onboarding).
      app.clearAllSavedHosts();
      app.render();
      assert.deepEqual(JSON.parse(store.get("codexhost.relayV2.hosts.v1")), []);
      assert.equal(store.get("codexhost.relayV2.activeHost.v1"), undefined);
      assert.match(fakeRoot.innerHTML, /data-action="acct-start-login"/);
      assert.match(fakeRoot.innerHTML, /data-action="continue-without-account"/);
      assert.doesNotMatch(fakeRoot.innerHTML, /class="back-row"/);

      // clearAllHosts export works cleanly too.
      clearAllHosts();
      assert.deepEqual(JSON.parse(store.get("codexhost.relayV2.hosts.v1")), []);
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevGlobal === undefined) delete globalThis.__CODEXHOST_RELAY_V2__;
      else globalThis.__CODEXHOST_RELAY_V2__ = prevGlobal;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });

  it("normalizes ServerHello OS platforms and infers mac/windows/linux/unknown fallbacks for legacy hosts", () => {
    assert.equal(normalizeRemotePlatform("darwin"), "mac");
    assert.equal(normalizeRemotePlatform("win32"), "windows");
    assert.equal(normalizeRemotePlatform("linux"), "linux");
    assert.equal(normalizeRemotePlatform("mac"), "mac");
    assert.equal(normalizeRemotePlatform("windows"), "windows");
    assert.equal(normalizeRemotePlatform("freebsd"), "");
    assert.equal(normalizeRemotePlatform(undefined), "");

    // Explicit platform always wins over label text.
    assert.equal(inferHostPlatform({ platform: "windows", label: "Ubuntu Server" }), "windows");
    assert.equal(inferHostPlatform({ platform: "darwin", label: "DESKTOP-WIN11" }), "mac");
    assert.equal(inferHostPlatform({ platform: "linux", label: "MacBook Pro" }), "linux");

    // Heuristic fallbacks when platform is absent (e.g. hosts <= 0.43.1).
    assert.equal(inferHostPlatform({ label: "Office Mac Studio" }), "mac");
    assert.equal(inferHostPlatform({ label: "AlexdeMacBook-Pro" }), "mac");
    assert.equal(inferHostPlatform({ label: "iMac 24" }), "mac");
    assert.equal(inferHostPlatform({ label: "Windows Workstation" }), "windows");
    assert.equal(inferHostPlatform({ label: "DESKTOP-9K2L8M" }), "windows");
    assert.equal(inferHostPlatform({ label: "ThinkPad X1" }), "windows");
    assert.equal(inferHostPlatform({ label: "Ubuntu Production Server" }), "linux");
    assert.equal(inferHostPlatform({ label: "Self-hosted Edge Node" }), "linux");
    assert.equal(inferHostPlatform({ label: "vm-build-01" }), "linux");
    assert.equal(inferHostPlatform({ label: "Home Desk" }), "unknown");
    assert.equal(inferHostPlatform({}), "unknown");
  });

  it("decodes compact #2.<64c> links, bare 2.<64c> codes, self-hosted &r/&p/&n, and legacy #v=2 links", () => {
    // Valid canonical 26-char RFC 4648 Base32 hostId (16 bytes) and 43-char unpadded Base64url key (32 bytes).
    const hostId = "a".repeat(26);
    const key = Buffer.from(Array.from({ length: 32 }, (_, idx) => (idx * 7 + 13) & 0xff)).toString(
      "base64url",
    );
    const pin = Buffer.from(
      Array.from({ length: 32 }, (_, idx) => (255 - idx * 5) & 0xff),
    ).toString("base64url");

    // 1) Official compact URL (89 chars total, no ws.chost.dev)
    const officialFrag = encodeCompactRelayV2Fragment({
      hostId,
      key,
      relayUrl: "https://ws.chost.dev",
      webEntryUrl: "https://app.chost.dev",
    });
    assert.ok(officialFrag);
    assert.match(officialFrag, /^2\.[A-Za-z0-9_-]{64}$/);
    const officialUrl = `https://app.chost.dev/#${officialFrag}`;
    assert.equal(officialUrl.length, 89);
    assert.deepEqual(parseFragmentProfile(officialUrl), {
      relayUrl: "https://ws.chost.dev",
      hostId,
      key,
      pin: "",
      label: "",
    });

    // 2) Bare 2.<64c> code pasted directly into input
    assert.deepEqual(parsePasteInput(officialFrag), {
      relayUrl: "https://ws.chost.dev",
      hostId,
      key,
      pin: "",
      label: "",
    });

    // 3) Self-hosted same-origin omits &r= and resolves to entry origin + path
    const selfSameFrag = encodeCompactRelayV2Fragment({
      hostId,
      key,
      relayUrl: "https://relay.example.com:8443/edge",
      webEntryUrl: "https://relay.example.com:8443/edge",
    });
    assert.match(selfSameFrag, /^2\.[A-Za-z0-9_-]{64}$/);
    assert.deepEqual(parseFragmentProfile(`https://relay.example.com:8443/edge/#${selfSameFrag}`), {
      relayUrl: "https://relay.example.com:8443/edge",
      hostId,
      key,
      pin: "",
      label: "",
    });

    // 4) Self-hosted IP + SPKI pin + optional name via official entry
    const selfIpFrag = encodeCompactRelayV2Fragment({
      hostId,
      key,
      relayUrl: "https://198.51.100.42:8443",
      webEntryUrl: "https://app.chost.dev",
      pin,
      name: "Studio Mac",
    });
    assert.ok(selfIpFrag.includes("&r=198.51.100.42:8443"));
    assert.ok(selfIpFrag.includes(`&p=${pin}`));
    assert.ok(selfIpFrag.includes("&n=Studio%20Mac"));
    assert.deepEqual(parsePasteInput(`https://app.chost.dev/#${selfIpFrag}`), {
      relayUrl: "https://198.51.100.42:8443",
      hostId,
      key,
      pin,
      label: "Studio Mac",
    });

    // 5) Self-hosted HTTP keeps explicit http://
    const selfHttpFrag = encodeCompactRelayV2Fragment({
      hostId,
      key,
      relayUrl: "http://198.51.100.42:8080",
      webEntryUrl: "https://app.chost.dev",
    });
    assert.ok(selfHttpFrag.includes("&r=http://198.51.100.42:8080"));
    assert.deepEqual(parsePasteInput(selfHttpFrag), {
      relayUrl: "http://198.51.100.42:8080",
      hostId,
      key,
      pin: "",
      label: "",
    });

    // 6) Non-canonical key returns null for compact encoding; invalid 2. returns null on decode
    assert.equal(encodeCompactRelayV2Fragment({ hostId, key: "short-key" }), null);
    assert.equal(decodeCompactRelayV2Fragment("2.bad-blob"), null);

    // 7) Legacy #v=2 with omitted relay defaults to official on app.chost.dev and current origin on self-hosted
    assert.deepEqual(parseFragmentProfile(`https://app.chost.dev/#v=2&host=${hostId}&key=${key}`), {
      relayUrl: "https://ws.chost.dev",
      hostId,
      key,
      pin: "",
      label: "",
    });
    assert.deepEqual(
      parseFragmentProfile(`https://relay.example.com/#v=2&host=${hostId}&key=${key}`),
      {
        relayUrl: "https://relay.example.com",
        hostId,
        key,
        pin: "",
        label: "",
      },
    );
  });

  it("enforces official-only HTTPS catalog, retired nodes, close-reason failover, and atomic card migration on ready", async () => {
    const {
      parseNodesCatalog,
      resolveFailoverCandidateUrls,
      probeHostOnCandidateNodes,
      migrateSavedHostRelayUrl,
      resetNodesCatalogCacheForTests,
    } = await import("./boot.js");
    const { CLOSE_CODE_FORBIDDEN, CLOSE_CODE_TOO_MANY } = await import("./mux.js");

    resetNodesCatalogCacheForTests();
    const catalog = parseNodesCatalog({
      version: 1,
      nodes: [
        { id: "us-1", url: "https://ws.chost.dev/", region: "us-west", tier: "official" },
        { id: "hk-1", url: "https://hk-1.n.chost.dev", region: "hk", tier: "official" },
        { id: "comm-1", url: "https://c1.n.chost.dev", region: "jp", tier: "community" },
        { id: "unknown-1", url: "https://u1.n.chost.dev", region: "jp", tier: "partner" },
        { id: "plain-1", url: "http://plain.n.chost.dev", region: "jp", tier: "official" },
        { id: "retired-1", url: "https://old-sg.n.chost.dev", region: "sg", healthy: false },
      ],
    });
    assert.deepEqual(
      catalog.map((n) => n.id),
      ["us-1", "hk-1", "retired-1"],
    );

    // Official node only probes healthy official siblings.
    assert.deepEqual(resolveFailoverCandidateUrls("https://ws.chost.dev", catalog), [
      "https://hk-1.n.chost.dev",
    ]);
    // Retired non-default official URL is recognized without re-selecting retired-1.
    assert.deepEqual(resolveFailoverCandidateUrls("https://old-sg.n.chost.dev", catalog), [
      "https://ws.chost.dev",
      "https://hk-1.n.chost.dev",
    ]);
    // Explicitly unhealthy default ws.chost.dev is NEVER unconditionally re-injected.
    const unhealthyDefaultCatalog = parseNodesCatalog({
      nodes: [
        { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
        { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
        { id: "retired-1", url: "https://old-sg.n.chost.dev", tier: "official", healthy: false },
      ],
    });
    assert.deepEqual(
      resolveFailoverCandidateUrls("https://old-sg.n.chost.dev", unhealthyDefaultCatalog),
      ["https://hk-1.n.chost.dev"],
    );
    // Pinned or unknown private relay never probes public nodes.
    assert.deepEqual(
      resolveFailoverCandidateUrls("https://ws.chost.dev", catalog, { pin: "abc" }),
      [],
    );
    assert.deepEqual(resolveFailoverCandidateUrls("https://private.example.com", catalog), []);

    // Compact encoding omits `&r=` ONLY for default ws.chost.dev; non-default official node keeps `&r=`.
    const testHostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const testKey = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const defaultFrag = encodeCompactRelayV2Fragment({
      hostId: testHostId,
      key: testKey,
      relayUrl: "https://ws.chost.dev",
      webEntryUrl: "https://app.chost.dev",
    });
    assert.ok(defaultFrag && !defaultFrag.includes("&r="));
    const hkFrag = encodeCompactRelayV2Fragment({
      hostId: testHostId,
      key: testKey,
      relayUrl: "https://hk-1.n.chost.dev",
      webEntryUrl: "https://app.chost.dev",
    });
    assert.ok(hkFrag && hkFrag.includes("&r=hk-1.n.chost.dev"));

    // Mux preserves 4429 close reasons & 4403 disabled without triggering failover on daily/too-many/4403.
    const muxEvents = [];
    for (const tc of [
      { code: CLOSE_CODE_TOO_MANY, reason: "monthly_quota_draining", wantEligible: true },
      { code: CLOSE_CODE_TOO_MANY, reason: "monthly_quota_exceeded", wantEligible: true },
      { code: CLOSE_CODE_TOO_MANY, reason: "daily_quota_exceeded", wantEligible: false },
      { code: CLOSE_CODE_TOO_MANY, reason: "too_many", wantEligible: false },
      { code: CLOSE_CODE_FORBIDDEN, reason: "disabled", wantEligible: false },
    ]) {
      const seen = [];
      class CloseWs {
        constructor() {
          this.readyState = 1;
          queueMicrotask(() => {
            this.readyState = 3;
            this.onclose?.({ code: tc.code, reason: tc.reason });
          });
        }
        close() {}
      }
      const s = new RelayV2MuxSession({
        relayUrl: "https://ws.chost.dev",
        hostId: testHostId,
        key: testKey,
        WebSocketImpl: CloseWs,
        onStateChange: (ev) => seen.push(ev),
      });
      s.start();
      await new Promise((r) => setTimeout(r, 20));
      const errEv = seen.find((e) => e.state === "error");
      assert.ok(errEv, `expected error event for ${tc.code} ${tc.reason}`);
      assert.equal(errEv.closeReason, tc.reason);
      assert.equal(errEv.nodeFailoverEligible, tc.wantEligible);
      if (tc.reason === "daily_quota_exceeded") {
        assert.equal(errEv.retryInMs, 0);
        assert.equal(s._reconnectTimer, null);
      }
      muxEvents.push(errEv);
      s.close();
    }
    assert.equal(muxEvents.length, 5);

    // Probe with keepWinnerSocket reuses the winning WebSocket directly without closing it.
    let closedUrls = [];
    class FakeProbeWs {
      constructor(url) {
        this.url = url;
        queueMicrotask(() => {
          if (url.includes("hk-1.n.chost.dev")) {
            this.onmessage?.({
              data: JSON.stringify({ type: "paired", cdnBaseUrl: "https://cdn.example.test" }),
            });
          } else {
            this.onclose?.({ code: 4404 });
          }
        });
      }
      close() {
        closedUrls.push(this.url);
      }
    }
    const kept = await probeHostOnCandidateNodes({
      candidateUrls: ["https://ws.chost.dev", "https://hk-1.n.chost.dev"],
      hostId: testHostId,
      WebSocketImpl: FakeProbeWs,
      timeoutMs: 500,
      keepWinnerSocket: true,
    });
    assert.equal(kept?.url, "https://hk-1.n.chost.dev");
    assert.equal(kept?.pairedCdnBaseUrl, "https://cdn.example.test");
    assert.ok(kept?.ws instanceof FakeProbeWs);
    assert.ok(!closedUrls.some((u) => u.includes("hk-1.n.chost.dev")));

    // In-place migration preserves label & avoids duplicate saved cards.
    const store = new Map();
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    try {
      store.set(
        "codexhost.relayV2.hosts.v1",
        JSON.stringify([
          {
            hostId: testHostId,
            relayUrl: "https://ws.chost.dev",
            key: "k1",
            label: "Office Mac",
            customLabel: true,
          },
        ]),
      );
      store.set(
        "codexhost.relayV2.activeHost.v1",
        JSON.stringify({ hostId: testHostId, relayUrl: "https://ws.chost.dev" }),
      );
      const migrated = migrateSavedHostRelayUrl(
        testHostId,
        "https://ws.chost.dev",
        "https://hk-1.n.chost.dev",
      );
      assert.equal(migrated?.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(migrated?.label, "Office Mac");
      const saved = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(saved.length, 1);
      assert.equal(saved[0].relayUrl, "https://hk-1.n.chost.dev");
      const active = JSON.parse(store.get("codexhost.relayV2.activeHost.v1"));
      assert.equal(active.relayUrl, "https://hk-1.n.chost.dev");
    } finally {
      globalThis.localStorage = prevStorage;
    }

    // ShellApp failover: card must NOT be overwritten on `paired` alone; only updated after E2EE `ready`.
    resetNodesCatalogCacheForTests();
    const storage2 = new Map();
    const prevStorage2 = globalThis.localStorage;
    const prevFetch = globalThis.fetch;
    globalThis.localStorage = {
      getItem: (k) => (storage2.has(k) ? storage2.get(k) : null),
      setItem: (k, v) => storage2.set(k, String(v)),
      removeItem: (k) => storage2.delete(k),
    };
    let catalogFetches = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes("/v2/nodes.json")) {
        catalogFetches += 1;
        return {
          ok: true,
          json: async () => ({
            version: 1,
            nodes: [
              { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: true },
              { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
            ],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    try {
      const initialCard = {
        hostId: testHostId,
        relayUrl: "https://ws.chost.dev",
        key: testKey,
        label: "Studio Mac",
        customLabel: true,
        trustDomain: "official",
      };
      storage2.set("codexhost.relayV2.hosts.v1", JSON.stringify([initialCard]));
      storage2.set(
        "codexhost.relayV2.activeHost.v1",
        JSON.stringify({ hostId: testHostId, relayUrl: "https://ws.chost.dev" }),
      );

      let hkShouldAuthFail = true;
      let hkSocketCount = 0;
      class FailoverWs {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          this.binaryType = "arraybuffer";
          queueMicrotask(() => {
            if (url.includes("ws.chost.dev")) {
              this.readyState = 3;
              this.onclose?.({ code: CLOSE_CODE_TOO_MANY, reason: "monthly_quota_draining" });
              return;
            }
            if (url.includes("hk-1.n.chost.dev")) {
              hkSocketCount += 1;
              this.onopen?.({});
              this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
            }
          });
        }
        send(data) {
          if (hkShouldAuthFail) {
            queueMicrotask(() => {
              this.readyState = 3;
              this.onclose?.({ code: CLOSE_CODE_UNAUTHORIZED, reason: "bad psk" });
            });
            return;
          }
          void acceptClientHandshake({
            hostId: testHostId,
            psk: testKey,
            clientHello: new Uint8Array(data),
            meta: { protocol: 2, appVersion: "0.49.0", hostId: testHostId },
          }).then(({ serverHello }) => {
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
        }
        close(code = 1000, reason = "") {
          this.readyState = 3;
          this.onclose?.({ code, reason });
        }
      }

      const app = new ShellApp({ root: null, WebSocketImpl: FailoverWs });
      app.render = () => {};
      // 1) Candidate pairs but fails E2EE auth -> original card on ws.chost.dev MUST remain untouched!
      app.connect({ ...initialCard });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(catalogFetches, 1);
      assert.equal(hkSocketCount, 1, "expected winning probe socket to be reused directly");
      const afterFailedHs = JSON.parse(storage2.get("codexhost.relayV2.hosts.v1"));
      assert.equal(afterFailedHs[0].relayUrl, "https://ws.chost.dev");
      assert.equal(app.activeProfile.relayUrl, "https://ws.chost.dev");
      app.session?.close();

      // 2) Candidate pairs AND completes E2EE handshake -> card atomically updates to hk-1!
      hkShouldAuthFail = false;
      hkSocketCount = 0;
      app.connect({ ...initialCard });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        hkSocketCount,
        1,
        "expected winning probe socket to be reused without redialing",
      );
      const afterSuccess = JSON.parse(storage2.get("codexhost.relayV2.hosts.v1"));
      assert.equal(afterSuccess[0].relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(app.activeProfile.relayUrl, "https://hk-1.n.chost.dev");
      app.session?.close();
    } finally {
      globalThis.localStorage = prevStorage2;
      globalThis.fetch = prevFetch;
    }
  });

  it("normalizes official cards by hostId, merges duplicates losslessly, persists catalog fallback, skips unhealthy nodes, and notifies native hint", async () => {
    const {
      fetchNodesCatalog,
      migrateSavedHostRelayUrl,
      probeHostOnCandidateNodes,
      resetNodesCatalogCacheForTests,
    } = await import("./boot.js");

    const store = new Map();
    const prevStorage = globalThis.localStorage;
    const prevFetch = globalThis.fetch;
    const prevDoc = globalThis.document;
    const prevMobileSwitcher = globalThis.__codexhostMobileHostSwitcher;
    const prevGlobal = globalThis.__CODEXHOST_RELAY_V2__;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const fakeRoot = {
      innerHTML: "",
      onclick: null,
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      contains() {
        return true;
      },
    };
    globalThis.document = {
      documentElement: { lang: "en" },
      title: "",
      getElementById(id) {
        return id === "shell-root" ? fakeRoot : null;
      },
    };

    const hinted = [];
    globalThis.__codexhostMobileHostSwitcher = {
      notifyOfficialRelayHint(hostId, nextRelayUrl) {
        hinted.push({ hostId, nextRelayUrl });
      },
    };

    class InertWs {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
      }
      close() {
        this.readyState = 3;
      }
    }

    const officialHostId = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const keyBytes = Buffer.from(Array.from({ length: 32 }, (_, i) => (i + 1) & 0xff)).toString(
      "base64url",
    );

    try {
      resetNodesCatalogCacheForTests();
      globalThis.fetch = async () => ({ ok: false });

      // 1) Duplicate official cards for same hostId merge losslessly while self-hosted & pinned stay isolated.
      store.set(
        "codexhost.relayV2.hosts.v1",
        JSON.stringify([
          {
            hostId: officialHostId,
            relayUrl: "https://ws.chost.dev",
            key: "old-key-1",
            pin: "",
            label: "Studio Custom",
            customLabel: true,
            lastConnectedAt: 1000,
            legacyExtra: "keep-me",
          },
          {
            hostId: officialHostId,
            relayUrl: "https://hk-1.n.chost.dev",
            key: keyBytes,
            pin: "",
            label: `Host ${officialHostId.slice(0, 8)}`,
            customLabel: false,
            lastConnectedAt: 2000,
            platform: "mac",
          },
          {
            hostId: officialHostId,
            relayUrl: "https://relay.selfhosted.example",
            key: "self-key",
            pin: "",
            label: "Self Hosted Same HostId",
            customLabel: true,
            trustDomain: "self-hosted",
          },
          {
            hostId: officialHostId,
            relayUrl: "https://ws.chost.dev",
            key: "pinned-key",
            pin: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_",
            label: "Pinned Same HostId",
            customLabel: true,
          },
        ]),
      );
      store.set(
        "codexhost.relayV2.activeHost.v1",
        JSON.stringify({ hostId: officialHostId, relayUrl: "https://ws.chost.dev" }),
      );

      const app = new ShellApp({ WebSocketImpl: InertWs });
      const listed = app.listSavedHostsForBridge();
      // Official duplicates merged into 1; self-hosted and pinned remain separate (total 3).
      assert.equal(listed.length, 3);
      const persisted = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(persisted.length, 3);
      const mergedOfficial = persisted.find((h) => h.trustDomain === "official");
      assert.ok(mergedOfficial);
      assert.equal(mergedOfficial.relayUrl, "https://hk-1.n.chost.dev");
      assert.equal(mergedOfficial.key, keyBytes);
      assert.deepEqual(mergedOfficial.fallbackKeys, ["old-key-1"]);
      assert.equal(mergedOfficial.label, "Studio Custom");
      assert.equal(mergedOfficial.customLabel, true);
      assert.equal(mergedOfficial.lastConnectedAt, 2000);
      assert.equal(mergedOfficial.platform, "mac");
      assert.equal(mergedOfficial.legacyExtra, "keep-me");

      // Rename by old ws.chost.dev ref updates the merged official card without creating duplicates.
      const renamed = renameHost(officialHostId, "https://ws.chost.dev", "Renamed Studio");
      assert.equal(renamed?.label, "Renamed Studio");
      assert.equal(JSON.parse(store.get("codexhost.relayV2.hosts.v1")).length, 3);

      // migrateSavedHostRelayUrl updates official card in place and fires native hint callback.
      const migrated = migrateSavedHostRelayUrl(
        officialHostId,
        "https://ws.chost.dev",
        "https://sg-1.n.chost.dev",
      );
      assert.equal(migrated?.relayUrl, "https://sg-1.n.chost.dev");
      assert.deepEqual(hinted, [
        { hostId: officialHostId, nextRelayUrl: "https://sg-1.n.chost.dev" },
      ]);
      // Active host ref also migrated; init() matches across official nodes.
      assert.equal(
        JSON.parse(store.get("codexhost.relayV2.activeHost.v1")).relayUrl,
        "https://sg-1.n.chost.dev",
      );

      // Self-hosted migration never triggers official native hint.
      hinted.length = 0;
      const selfMigrated = migrateSavedHostRelayUrl(
        officialHostId,
        "https://relay.selfhosted.example",
        "https://relay2.selfhosted.example",
      );
      assert.equal(selfMigrated?.relayUrl, "https://relay2.selfhosted.example");
      assert.equal(hinted.length, 0);

      // Pinned ws.chost.dev profile keeps pin metadata across active ref, rename, bridge listing, and switch.
      const pinnedPin = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
      const renamedPinned = renameHost(officialHostId, "https://ws.chost.dev", "Renamed Pinned", {
        pin: pinnedPin,
      });
      assert.equal(renamedPinned?.label, "Renamed Pinned");
      assert.equal(renamedPinned?.pin, pinnedPin);
      assert.equal(
        renameHost(officialHostId, "https://ws.chost.dev", "Renamed Pinned 2")?.label,
        "Renamed Pinned 2",
      );
      const pinnedApp = new ShellApp({ WebSocketImpl: InertWs });
      const pinnedProfile = {
        hostId: officialHostId,
        relayUrl: "https://ws.chost.dev",
        key: "pinned-key",
        pin: pinnedPin,
        label: "Renamed Pinned 2",
        customLabel: true,
      };
      pinnedApp.activeProfile = pinnedProfile;
      const pinnedListed = pinnedApp.listSavedHostsForBridge();
      assert.equal(pinnedListed.length, 3);
      assert.equal(pinnedListed.filter((item) => item.active).length, 1);
      const origWinForPinned = globalThis.window;
      globalThis.window = { location: { replace: () => {} } };
      pinnedApp.appMounted = true;
      try {
        pinnedApp.activeProfile = mergedOfficial;
        assert.equal(pinnedApp.connectSavedHost(officialHostId, "https://ws.chost.dev"), true);
        const activeAfterPinnedConnect = JSON.parse(store.get("codexhost.relayV2.activeHost.v1"));
        assert.equal(activeAfterPinnedConnect.pin, pinnedPin);
        assert.equal(activeAfterPinnedConnect.relayUrl, "https://ws.chost.dev");
      } finally {
        globalThis.window = origWinForPinned;
      }

      // 2) Catalog persistence fallback: successful fetch persists to localStorage, and cold-cache
      //    offline fetch falls back to persisted catalog instead of returning [].
      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
          version: 1,
          nodes: [
            { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
            { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
          ],
          pinnedNodes: [
            {
              id: "cn-1",
              url: "https://8.8.8.10:28443",
              pin: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_",
              tier: "official",
              healthy: true,
            },
          ],
        }),
      });
      const onlineCatalog = await fetchNodesCatalog({ force: true, includePinned: true });
      assert.equal(onlineCatalog.nodes.length, 2);
      assert.deepEqual(onlineCatalog.pinnedNodes, [], "pure browser never returns pinnedNodes");
      assert.ok(store.has("codexhost.relayV2.nodesCatalog.v1"));

      // Simulate fresh page reload (in-memory cache cleared, storage kept) while offline/failing.
      resetNodesCatalogCacheForTests({ clearStorage: false });
      globalThis.fetch = async () => {
        throw new Error("network down");
      };
      const offlineFallback = await fetchNodesCatalog({ force: true });
      assert.equal(offlineFallback.length, 2);
      assert.equal(offlineFallback[0].url, "https://ws.chost.dev");
      assert.equal(offlineFallback[0].healthy, false);

      // 3) Connecting official host whose saved relayUrl is marked healthy:false skips dialing the dead node!
      const dialedUrls = [];
      class TrackingProbeWs {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          this.binaryType = "arraybuffer";
          dialedUrls.push(url);
          queueMicrotask(() => {
            if (url.includes("hk-1.n.chost.dev")) {
              this.onopen?.({});
              this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
            } else {
              this.onclose?.({ code: 4404 });
            }
          });
        }
        send() {}
        close() {
          this.readyState = 3;
        }
      }
      const skipApp = new ShellApp({ WebSocketImpl: TrackingProbeWs });
      skipApp.connect({
        hostId: officialHostId,
        relayUrl: "https://ws.chost.dev",
        key: keyBytes,
        pin: "",
        trustDomain: "official",
        ephemeral: true,
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        dialedUrls.every((u) => !u.includes("ws.chost.dev")),
        `must skip unhealthy ws.chost.dev, got: ${JSON.stringify(dialedUrls)}`,
      );
      assert.ok(dialedUrls.some((u) => u.includes("hk-1.n.chost.dev")));
      skipApp.session?.close();

      // 4) Staggered probe races past a hung node in batch 1 to reach node 5 within stagger budget.
      const hungUrl = "https://hung-1.n.chost.dev";
      const slowWinnerUrl = "https://win-5.n.chost.dev";
      class StaggerWs {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          if (url.includes("win-5.n.chost.dev")) {
            queueMicrotask(() => {
              this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
            });
          }
        }
        close() {
          this.readyState = 3;
        }
      }
      const staggeredWinner = await probeHostOnCandidateNodes({
        candidateUrls: [
          hungUrl,
          "https://hung-2.n.chost.dev",
          "https://hung-3.n.chost.dev",
          "https://hung-4.n.chost.dev",
          slowWinnerUrl,
        ],
        hostId: officialHostId,
        WebSocketImpl: StaggerWs,
        concurrency: 4,
        staggerMs: 25,
        timeoutMs: 4_000,
        totalBudgetMs: 4_000,
      });
      assert.equal(staggeredWinner, slowWinnerUrl);
    } finally {
      resetNodesCatalogCacheForTests();
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = prevFetch;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevMobileSwitcher === undefined) delete globalThis.__codexhostMobileHostSwitcher;
      else globalThis.__codexhostMobileHostSwitcher = prevMobileSwitcher;
      if (prevGlobal === undefined) delete globalThis.__CODEXHOST_RELAY_V2__;
      else globalThis.__CODEXHOST_RELAY_V2__ = prevGlobal;
    }
  });

  it("stages different-key links until E2EE ready (P0-4), preserves distinct-key fallbacks (P0-5), isolates self-hosted pins (P0-6), and falls back to legacy ws.chost.dev (P1-5)", async () => {
    const {
      matchesHostIdentity,
      prepareIncomingLinkProfile,
      renameHost,
      resolveFailoverCandidateUrls,
      resolveLegacyFallbackCandidateUrls,
      resetNodesCatalogCacheForTests,
    } = await import("./boot.js");

    const store = new Map();
    const prevStorage = globalThis.localStorage;
    const prevFetch = globalThis.fetch;
    const prevDoc = globalThis.document;
    const prevMobileSwitcher = globalThis.__codexhostMobileHostSwitcher;
    const prevGlobal = globalThis.__CODEXHOST_RELAY_V2__;

    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const fakeRoot = {
      innerHTML: "",
      onclick: null,
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      contains() {
        return true;
      },
    };
    globalThis.document = {
      documentElement: { lang: "en" },
      title: "",
      getElementById(id) {
        return id === "shell-root" ? fakeRoot : null;
      },
    };

    const readyEvents = [];
    const clearedAttemptIds = [];
    let currentNativeStagedAttemptId = "";
    globalThis.__codexhostMobileHostSwitcher = {
      getStagedAttemptId() {
        return currentNativeStagedAttemptId;
      },
      clearStagedAttempt(attemptId) {
        clearedAttemptIds.push(attemptId);
        if (currentNativeStagedAttemptId === attemptId) {
          currentNativeStagedAttemptId = "";
        }
      },
      notifyOfficialRelayHint() {},
      notifySessionReady(...args) {
        readyEvents.push({
          hostId: args[0],
          relayUrl: args[1],
          attemptId: args[2],
          argCount: args.length,
        });
      },
    };

    const hostId = "cccccccccccccccccccccccccc";
    const goodKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i + 11) & 0xff)).toString(
      "base64url",
    );
    const staleKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i + 22) & 0xff)).toString(
      "base64url",
    );
    const rotatedKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i + 33) & 0xff)).toString(
      "base64url",
    );

    try {
      resetNodesCatalogCacheForTests();
      globalThis.fetch = async () => ({ ok: false });

      // --- P0-6: Self-hosted identity includes normalized relayUrl + pin ---
      const pinA = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
      const pinB = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
      const selfNoPin = {
        hostId,
        relayUrl: "https://relay.example.com/",
        key: "k1",
        pin: "",
        label: "Self Unpinned",
        customLabel: true,
      };
      const selfPinA = {
        hostId,
        relayUrl: "https://relay.example.com",
        key: "k2",
        pin: pinA,
        label: "Self Pin A",
        customLabel: true,
      };
      const selfPinB = {
        hostId,
        relayUrl: "https://relay.example.com",
        key: "k3",
        pin: pinB,
        label: "Self Pin B",
        customLabel: true,
      };
      assert.equal(matchesHostIdentity(selfNoPin, selfPinA), false);
      assert.equal(matchesHostIdentity(selfPinA, selfPinB), false);
      assert.equal(
        matchesHostIdentity(selfNoPin, { hostId, relayUrl: "https://RELAY.EXAMPLE.COM", pin: "" }),
        true,
      );
      assert.equal(
        matchesHostIdentity(selfPinA, {
          hostId,
          relayUrl: "https://relay.example.com/",
          pin: pinA,
        }),
        true,
      );
      // --- P1-E: Reverse-proxy pathname case sensitivity is preserved while scheme/host normalize ---
      const selfPathUpper = {
        hostId,
        relayUrl: "HTTPS://Relay.Example.COM/TeamA/Relay/",
        key: "kp1",
        pin: "",
      };
      assert.equal(
        matchesHostIdentity(selfPathUpper, {
          hostId,
          relayUrl: "https://relay.example.com/TeamA/Relay",
          pin: "",
        }),
        true,
      );
      assert.equal(
        matchesHostIdentity(selfPathUpper, {
          hostId,
          relayUrl: "https://relay.example.com/teama/relay",
          pin: "",
        }),
        false,
      );
      prepareIncomingLinkProfile(selfNoPin);
      prepareIncomingLinkProfile(selfPinA);
      prepareIncomingLinkProfile(selfPinB);
      assert.equal(JSON.parse(store.get("codexhost.relayV2.hosts.v1")).length, 3);
      renameHost(hostId, "https://relay.example.com", "Renamed Pin A", { pin: pinA });
      const afterPinRename = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(afterPinRename.find((h) => h.pin === pinA)?.label, "Renamed Pin A");
      assert.equal(afterPinRename.find((h) => h.pin === pinB)?.label, "Self Pin B");
      assert.equal(afterPinRename.find((h) => !h.pin)?.label, "Self Unpinned");

      // --- P0-4: Stale different-key link does NOT overwrite saved card before E2EE ready ---
      store.clear();
      store.set(
        "codexhost.relayV2.hosts.v1",
        JSON.stringify([
          {
            hostId,
            relayUrl: "https://hk-1.n.chost.dev",
            key: goodKey,
            pin: "",
            label: "My Studio Mac",
            customLabel: true,
            lastConnectedAt: 5000,
            trustDomain: "official",
          },
        ]),
      );

      // Same-key incoming link merges safely without clobbering customLabel.
      const sameKeyMerged = prepareIncomingLinkProfile({
        hostId,
        relayUrl: "https://sg-1.n.chost.dev",
        key: goodKey,
        pin: "",
        label: "Default-Hostname",
      });
      assert.equal(Boolean(sameKeyMerged._stagedCredential), false);
      assert.equal(sameKeyMerged.label, "My Studio Mac");
      assert.equal(sameKeyMerged.customLabel, true);
      assert.equal(sameKeyMerged.lastConnectedAt, 5000);

      // Different-key stale link stages in memory with bound attemptId and leaves localStorage untouched.
      currentNativeStagedAttemptId = "attempt-stale-001";
      clearedAttemptIds.length = 0;
      readyEvents.length = 0;
      const stagedStale = prepareIncomingLinkProfile(
        {
          hostId,
          relayUrl: "https://ws.chost.dev",
          key: staleKey,
          pin: "",
          label: "Old Link Name",
        },
        { nativeStagedAttemptId: currentNativeStagedAttemptId },
      );
      assert.equal(stagedStale._stagedCredential, true);
      assert.equal(stagedStale._nativeStagedAttemptId, "attempt-stale-001");
      assert.equal(stagedStale.label, "My Studio Mac");
      const beforeHandshake = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(beforeHandshake[0].key, goodKey);
      assert.equal(beforeHandshake[0].label, "My Studio Mac");

      let acceptedPsk = goodKey;
      class HandshakeWs {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          this.binaryType = "arraybuffer";
          queueMicrotask(() => {
            this.onopen?.({});
            this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
          });
        }
        send(data) {
          void acceptClientHandshake({
            hostId,
            psk: acceptedPsk,
            clientHello: new Uint8Array(data),
            meta: { protocol: 2, appVersion: "0.60.0", hostId, hostName: "Remote-Host" },
          }).then(
            ({ serverHello }) => {
              this.onmessage?.({
                data: serverHello.buffer.slice(
                  serverHello.byteOffset,
                  serverHello.byteOffset + serverHello.byteLength,
                ),
              });
            },
            () => {
              this.readyState = 3;
              this.onclose?.({ code: CLOSE_CODE_UNAUTHORIZED, reason: "bad psk" });
            },
          );
        }
        close(code = 1000, reason = "") {
          this.readyState = 3;
          this.onclose?.({ code, reason });
        }
      }

      const app = new ShellApp({ WebSocketImpl: HandshakeWs });
      app.connect(stagedStale);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(app.view.kind, "auth-error");
      assert.ok(fakeRoot.innerHTML.includes("previously saved computer"));
      assert.deepEqual(clearedAttemptIds, ["attempt-stale-001"]);
      const afterStaleFail = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(afterStaleFail[0].key, goodKey, "existing valid key must remain intact");
      assert.equal(afterStaleFail[0].label, "My Studio Mac", "customLabel must remain intact");

      // Switching back to the previously saved valid card in the same WebView must NOT emit any attemptId.
      readyEvents.length = 0;
      assert.equal(app.connectSavedHost(hostId, "https://hk-1.n.chost.dev"), true);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(readyEvents.length, 1);
      assert.equal(readyEvents[0].hostId, hostId);
      assert.equal(readyEvents[0].argCount, 2);
      assert.equal(readyEvents[0].attemptId, undefined);
      app.session?.close();

      // Valid rotated link commits atomically ONLY after E2EE ready with its exact bound attemptId, keeping customLabel.
      acceptedPsk = rotatedKey;
      currentNativeStagedAttemptId = "attempt-rotated-002";
      const stagedRotated = prepareIncomingLinkProfile(
        {
          hostId,
          relayUrl: "https://hk-1.n.chost.dev",
          key: rotatedKey,
          pin: "",
          label: "Ignored Auto Name",
        },
        { nativeStagedAttemptId: currentNativeStagedAttemptId },
      );
      assert.equal(stagedRotated._stagedCredential, true);
      assert.equal(stagedRotated._nativeStagedAttemptId, "attempt-rotated-002");
      readyEvents.length = 0;
      app.connect(stagedRotated);
      await new Promise((r) => setTimeout(r, 100));
      const afterRotatedReady = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(afterRotatedReady[0].key, rotatedKey);
      assert.equal(afterRotatedReady[0].label, "My Studio Mac");
      assert.equal(afterRotatedReady[0].customLabel, true);
      assert.equal(readyEvents.length, 1);
      assert.equal(readyEvents[0].hostId, hostId);
      assert.equal(readyEvents[0].argCount, 3);
      assert.equal(readyEvents[0].attemptId, "attempt-rotated-002");
      app.session?.close();
      app.session = null;

      // --- P0-5: Distinct-key official duplicates auto-fallback and promote winning key on ready ---
      store.clear();
      store.set(
        "codexhost.relayV2.hosts.v1",
        JSON.stringify([
          {
            hostId,
            relayUrl: "https://ws.chost.dev",
            key: goodKey,
            pin: "",
            label: "Desk Mac",
            customLabel: true,
            lastConnectedAt: 1000,
          },
          {
            hostId,
            relayUrl: "https://hk-1.n.chost.dev",
            key: staleKey,
            pin: "",
            label: `Host ${hostId.slice(0, 8)}`,
            customLabel: false,
            lastConnectedAt: 9000, // newer timestamp, but stale key!
          },
        ]),
      );
      acceptedPsk = goodKey;
      const fallbackApp = new ShellApp({ WebSocketImpl: HandshakeWs });
      const loadedCards = JSON.parse(store.get("codexhost.relayV2.hosts.v1"));
      assert.equal(loadedCards.length, 2); // before loadSavedHosts runs
      const listed = fallbackApp.listSavedHostsForBridge();
      assert.equal(listed.length, 1);
      const mergedCard = JSON.parse(store.get("codexhost.relayV2.hosts.v1"))[0];
      assert.equal(mergedCard.key, staleKey);
      assert.deepEqual(mergedCard.fallbackKeys, [goodKey]);

      fallbackApp.connect(mergedCard);
      await new Promise((r) => setTimeout(r, 150));
      const promotedCard = JSON.parse(store.get("codexhost.relayV2.hosts.v1"))[0];
      assert.equal(
        promotedCard.key,
        goodKey,
        "valid fallbackKey must be promoted after E2EE ready",
      );
      assert.equal(promotedCard.fallbackKeys, undefined, "fallbackKeys cleared once verified");
      assert.equal(promotedCard.label, "Desk Mac");
      fallbackApp.session?.close();
      fallbackApp.session = null;

      // --- P1-5: New client on HK falls back to unhealthy legacy ws.chost.dev in final round ---
      const legacyCatalog = [
        { id: "us-1", url: "https://ws.chost.dev", tier: "official", healthy: false },
        { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true },
        { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true },
        {
          id: "dead-1",
          url: "https://dead-1.n.chost.dev",
          tier: "official",
          healthy: false,
          legacyConnect: false,
        },
      ];
      assert.deepEqual(resolveFailoverCandidateUrls("https://hk-1.n.chost.dev", legacyCatalog), [
        "https://jp-1.n.chost.dev",
      ]);
      assert.deepEqual(
        resolveLegacyFallbackCandidateUrls("https://hk-1.n.chost.dev", legacyCatalog),
        ["https://ws.chost.dev"],
      );

      globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ version: 1, nodes: legacyCatalog }),
      });
      resetNodesCatalogCacheForTests();
      const probedOrder = [];
      class LegacyWsOnlyHost {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          this.binaryType = "arraybuffer";
          probedOrder.push(url);
          queueMicrotask(() => {
            if (url.includes("ws.chost.dev")) {
              this.onopen?.({});
              this.onmessage?.({ data: JSON.stringify({ type: "paired" }) });
            } else {
              this.readyState = 3;
              this.onclose?.({ code: 4404, reason: "host_offline" });
            }
          });
        }
        send(data) {
          void acceptClientHandshake({
            hostId,
            psk: goodKey,
            clientHello: new Uint8Array(data),
            meta: { protocol: 2, appVersion: "0.49.0", hostId },
          }).then(({ serverHello }) => {
            this.onmessage?.({
              data: serverHello.buffer.slice(
                serverHello.byteOffset,
                serverHello.byteOffset + serverHello.byteLength,
              ),
            });
          });
        }
        close() {
          this.readyState = 3;
        }
      }

      const legacyApp = new ShellApp({ WebSocketImpl: LegacyWsOnlyHost });
      legacyApp.render = () => {};
      legacyApp.connect({
        hostId,
        relayUrl: "https://hk-1.n.chost.dev",
        key: goodKey,
        pin: "",
        trustDomain: "official",
        ephemeral: true,
      });
      await new Promise((r) => setTimeout(r, 140));
      assert.ok(
        probedOrder.some((u) => u.includes("jp-1.n.chost.dev")),
        "expected healthy sibling jp-1 to be tried first",
      );
      assert.ok(
        probedOrder.some((u) => u.includes("ws.chost.dev")),
        "expected legacy ws.chost.dev fallback to be tried after healthy siblings failed",
      );
      assert.ok(
        probedOrder.every((u) => !u.includes("dead-1.n.chost.dev")),
        "nodes with legacyConnect:false must never be probed",
      );
      assert.equal(legacyApp.activeProfile.relayUrl, "https://ws.chost.dev");
      legacyApp.session?.close();
      legacyApp.session = null;
    } finally {
      resetNodesCatalogCacheForTests();
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = prevFetch;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevMobileSwitcher === undefined) delete globalThis.__codexhostMobileHostSwitcher;
      else globalThis.__codexhostMobileHostSwitcher = prevMobileSwitcher;
      if (prevGlobal === undefined) delete globalThis.__CODEXHOST_RELAY_V2__;
      else globalThis.__CODEXHOST_RELAY_V2__ = prevGlobal;
    }
  });

  it("renders gentle bilingual daily quota prompt on 4429 daily_quota_exceeded without numeric limits", async () => {
    const { ShellApp } = await import("./boot.js");
    const { CLOSE_CODE_TOO_MANY } = await import("./mux.js");
    const store = new Map();
    const prevStorage = globalThis.localStorage;
    const prevDoc = globalThis.document;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const quotaRoot = {
      onclick: null,
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: () => true,
    };
    let renderedHtml = "";
    Object.defineProperty(quotaRoot, "innerHTML", {
      get: () => renderedHtml,
      set: (v) => {
        renderedHtml = String(v);
      },
    });
    globalThis.document = {
      documentElement: { lang: "en" },
      title: "",
      getElementById(id) {
        return id === "shell-root" ? quotaRoot : null;
      },
    };
    try {
      const hostId = "abcdefghijklmnopqrstuvwxyz";
      const goodKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
      for (const tc of [
        {
          lang: "zh",
          title: "今日中转额度已达上限",
          desc: "今天通过官方中转传输的数据已达上限，明天会自动恢复。你可以登录账号获取更高额度，或切换局域网 / 自建中转继续使用。",
        },
        {
          lang: "en",
          title: "Daily relay limit reached",
          desc: "Today's official relay usage has reached its limit and will reset tomorrow. Sign in for a higher allowance, or switch to LAN / a self-hosted relay to continue.",
        },
      ]) {
        renderedHtml = "";
        class DailyQuotaWs {
          constructor() {
            this.readyState = 1;
            queueMicrotask(() => {
              this.readyState = 3;
              this.onclose?.({ code: CLOSE_CODE_TOO_MANY, reason: "daily_quota_exceeded" });
            });
          }
          close() {}
        }
        const quotaApp = new ShellApp({ root: quotaRoot, WebSocketImpl: DailyQuotaWs });
        quotaApp.connect({
          hostId,
          relayUrl: "https://ws.chost.dev",
          key: goodKey,
          pin: "",
          trustDomain: "official",
          ephemeral: true,
        });
        await new Promise((r) => setTimeout(r, 40));
        quotaRoot.onclick?.({
          target: {
            closest: (sel) =>
              sel === "[data-action]"
                ? {
                    getAttribute: (name) =>
                      name === "data-action" ? "set-lang" : name === "data-lang" ? tc.lang : null,
                  }
                : null,
          },
        });
        assert.ok(renderedHtml.includes(tc.title), `missing ${tc.lang} quota title`);
        assert.ok(renderedHtml.includes(tc.desc), `missing ${tc.lang} quota desc`);
        assert.ok(
          !/\b\d+\s*(?:GB|MB|GiB|MiB)\b/i.test(renderedHtml),
          "must not show numeric quota",
        );
        quotaApp.session?.close();
        quotaApp.session = null;
      }
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });
});

describe("ShellApp runtime reconnect banner grace period", () => {
  function createBannerDomHarness() {
    const bodyChildren = [];
    const docListeners = new Map();
    const winListeners = new Map();
    const makeEl = (tag) => {
      const el = {
        tagName: tag.toUpperCase(),
        shadowRoot: null,
        removed: false,
        attachShadow() {
          const shadowListeners = new Map();
          el.shadowRoot = {
            innerHTML: "",
            getElementById(id) {
              return {
                addEventListener(type, fn) {
                  shadowListeners.set(`${id}:${type}`, fn);
                },
              };
            },
            trigger(id, type) {
              shadowListeners.get(`${id}:${type}`)?.();
            },
          };
          return el.shadowRoot;
        },
        remove() {
          el.removed = true;
          const idx = bodyChildren.indexOf(el);
          if (idx >= 0) bodyChildren.splice(idx, 1);
        },
      };
      return el;
    };
    const fakeDocument = {
      visibilityState: "visible",
      body: {
        appendChild(child) {
          bodyChildren.push(child);
        },
      },
      createElement: makeEl,
      getElementById: () => null,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
      emit(type) {
        for (const fn of [...(docListeners.get(type) || [])]) fn({});
      },
    };
    const fakeWindow = {
      location: {
        hash: "",
        origin: "https://app.chost.dev",
        pathname: "/",
        search: "",
        replace() {},
      },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      emit(type, ev = {}) {
        for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
      },
    };
    return { fakeDocument, fakeWindow, bodyChildren };
  }

  it("delays reconnecting banner, cancels on quick recovery, keeps immediate error states, and clears timers", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const { fakeDocument, fakeWindow, bodyChildren } = createBannerDomHarness();
    globalThis.document = fakeDocument;
    globalThis.window = fakeWindow;
    try {
      const app = new ShellApp();
      app.appMounted = true;
      app.init();

      // 1. Brief connecting/reconnecting within grace window never flashes a banner.
      app._updateRuntimeBanner("reconnecting");
      assert.equal(bodyChildren.length, 0);
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS - 100);
      assert.equal(bodyChildren.length, 0);
      app._updateRuntimeBanner(null);
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS);
      assert.equal(bodyChildren.length, 0);

      // 2. Repeated reconnecting ticks during one outage do not reset the original grace timer.
      app._updateRuntimeBanner("reconnecting");
      t.mock.timers.tick(1500);
      app._updateRuntimeBanner("reconnecting");
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS - 1500);
      assert.equal(bodyChildren.length, 1);
      assert.ok(
        app.bannerHost.shadowRoot.innerHTML.includes("Reconnecting") ||
          app.bannerHost.shadowRoot.innerHTML.includes("重连") ||
          app.bannerHost.shadowRoot.innerHTML.includes("reconnecting"),
      );

      // 3. Clearing removes banner immediately.
      app._updateRuntimeBanner(null);
      assert.equal(bodyChildren.length, 0);

      // 4. Immediate states (offline, auth-error, daily-quota) bypass the grace window.
      for (const mode of ["offline", "auth-error", "daily-quota"]) {
        app._updateRuntimeBanner(mode);
        assert.equal(bodyChildren.length, 1, `expected ${mode} banner to show immediately`);
        app._updateRuntimeBanner(null);
        assert.equal(bodyChildren.length, 0);
      }

      // 5. Non-retrying session error shows immediately while retrying error waits the grace period.
      const fakeSession = { relayUrl: "https://ws.chost.dev", close() {}, probeLiveness() {} };
      app.session = fakeSession;
      await app._onSessionState(fakeSession, { state: "error", reason: "disabled", retryInMs: 0 });
      assert.equal(bodyChildren.length, 1, "expected terminal error to show immediately");
      app._updateRuntimeBanner(null);
      await app._onSessionState(fakeSession, {
        state: "error",
        reason: "transient",
        retryInMs: 2000,
      });
      assert.equal(bodyChildren.length, 0, "expected retrying error to wait grace period");
      app._updateRuntimeBanner(null);

      // 6. Hiding the tab pauses the pending timer and returning visible grants a fresh grace period.
      app._updateRuntimeBanner("reconnecting");
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS - 500);
      fakeDocument.visibilityState = "hidden";
      fakeDocument.emit("visibilitychange");
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS);
      assert.equal(bodyChildren.length, 0, "hidden tab must not pop banner");
      fakeDocument.visibilityState = "visible";
      fakeDocument.emit("visibilitychange");
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS - 1);
      assert.equal(bodyChildren.length, 0, "foreground return must restart fresh grace period");
      t.mock.timers.tick(1);
      assert.equal(bodyChildren.length, 1);
      app._updateRuntimeBanner(null);

      // 7. pagehide cancels pending timer without leaking.
      app._updateRuntimeBanner("reconnecting");
      fakeWindow.emit("pagehide");
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS * 2);
      assert.equal(bodyChildren.length, 0);

      // 8. switchHost cancels pending timer cleanly.
      app._updateRuntimeBanner("reconnecting");
      app.switchHost();
      t.mock.timers.tick(RECONNECT_BANNER_GRACE_MS * 2);
      assert.equal(bodyChildren.length, 0);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });
});

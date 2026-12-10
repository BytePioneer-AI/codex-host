import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { describe, it } from "node:test";
import {
  MUX_ACK,
  MUX_HTTP_REQ_BODY,
  MUX_HTTP_REQ_END,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  MUX_PING,
  MUX_PONG,
  MUX_WS_BINARY,
  MUX_WS_CLOSE,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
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

    // Tampered frame2 fails AEAD and does NOT advance watermark
    const tampered2 = frame2.slice();
    tampered2[tampered2.byteLength - 1] ^= 0x01;
    await assert.rejects(() => serverChannel.decryptFrame(tampered2));
    assert.equal(serverChannel.lastRecvSeq, 0n);

    // Genuine frame2 succeeds (seq = 2)
    const dec2 = await serverChannel.decryptFrame(frame2);
    assert.equal(utf8Decode(dec2.plaintext), "msg-2");
    assert.equal(serverChannel.lastRecvSeq, 2n);

    // Replaying frame2 (seq = 2) is rejected
    await assert.rejects(() => serverChannel.decryptFrame(frame2), /Replay|out-of-order/);

    // Out-of-order older frame1 (seq = 1 < 2) is rejected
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
      buildRelayConnectWsUrl("https://relay.chost.dev", "host123"),
      "wss://relay.chost.dev/v2/connect/host123",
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

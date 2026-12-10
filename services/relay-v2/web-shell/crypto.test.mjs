import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { describe, it } from "node:test";
import {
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
  PACKET_SERVER_HELLO,
  acceptClientHandshake,
  createClientHandshake,
  decodeMuxFrame,
  encodeMuxFrame,
  utf8Decode,
  utf8Encode,
} from "./crypto.js";
import {
  CLOSE_CODE_OFFLINE,
  CLOSE_CODE_UNAUTHORIZED,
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
});

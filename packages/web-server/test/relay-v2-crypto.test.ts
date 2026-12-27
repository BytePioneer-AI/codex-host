import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  completeClientHandshake,
  completeServerHandshake,
  createClientHello,
  createResumeHello,
  createResumeOk,
  createResumeReject,
  decodeMuxFrame,
  decodePingAckPayload,
  decodePongAckPayload,
  encodeMuxFrame,
  encodePingAckPayload,
  encodePongAckPayload,
  MUX_ACK,
  MUX_HTTP_REQ_BODY,
  MUX_HTTP_REQ_END,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  MUX_MAX_CHUNK_BYTES,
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
  parseAndVerifyResumeOk,
  parseClientHello,
  parseResumeHello,
  parseResumeReject,
  parseServerHello,
  RelayV2CryptoError,
  RelayV2ReplayRing,
  sanitizeRelayHostName,
  sanitizeRelayPlatform,
  splitMuxChunks,
  verifyResumeHelloProof,
  type MuxFrame,
} from "../src/remote-relay-v2/crypto.ts";
import {
  acceptsGzipEncoding,
  encodeWsMuxFrames,
  splitUtf8SafeChunks,
  WsFragmentAssembler,
} from "../src/remote-relay-v2/ws-fragments.ts";
import {
  createClientHandshake as webCreateClientHandshake,
  createResumeHello as webCreateResumeHello,
  parseAndVerifyResumeOk as webParseAndVerifyResumeOk,
} from "../../../services/relay-v2/web-shell/crypto.js";

const HOST_ID = "abcdefghijklmnopqrstuvwxyz";
const VALID_PSK = "ch_secret_token_0123456789abcdef";

it("completes 1-RTT E2EE handshake and encrypts/decrypts bidirectionally", () => {
  const clientHello = createClientHello({ hostId: HOST_ID, psk: VALID_PSK });
  assert.equal(clientHello.frame[0], PACKET_CLIENT_HELLO);
  assert.equal(clientHello.frame.length, 114);

  const parsedClientHello = parseClientHello(clientHello.frame);
  assert.deepEqual(parsedClientHello.clientPub, clientHello.clientPub);
  assert.deepEqual(parsedClientHello.clientNonce, clientHello.clientNonce);

  const server = completeServerHandshake({
    clientHelloFrame: clientHello.frame,
    hostId: HOST_ID,
    pskCandidates: ["other_old_token", VALID_PSK],
    appVersion: "1.2.3",
    hostName: "Office-Mac-Studio.local",
    peerId: "node-alpha",
  });
  assert.equal(server.matchedPsk, VALID_PSK);
  assert.equal(server.serverHelloFrame[0], PACKET_SERVER_HELLO);
  assert.equal(server.meta.protocol, 2);
  assert.equal(server.meta.appVersion, "1.2.3");
  assert.equal(server.meta.hostId, HOST_ID);
  assert.equal(server.meta.hostName, "Office-Mac-Studio");
  assert.equal(server.meta.peerId, "node-alpha");

  const parsedServerHello = parseServerHello(server.serverHelloFrame);
  assert.equal(parsedServerHello.serverPub.length, 65);
  assert.equal(parsedServerHello.serverNonce.length, 16);

  const client = completeClientHandshake({
    serverHelloFrame: server.serverHelloFrame,
    hostId: HOST_ID,
    psk: VALID_PSK,
    ecdh: clientHello.ecdh,
    clientPub: clientHello.clientPub,
    clientNonce: clientHello.clientNonce,
  });
  assert.deepEqual(client.meta, server.meta);

  // Client -> Host
  const c2hPacket = client.cipher.encrypt(Buffer.from("hello host", "utf8"));
  assert.equal(c2hPacket[0], PACKET_ENCRYPTED_MUX);
  assert.equal(c2hPacket.readBigUInt64BE(1), 1n);
  assert.equal(server.cipher.decrypt(c2hPacket).toString("utf8"), "hello host");

  // Host -> Client
  const h2cPacket = server.cipher.encrypt(Buffer.from("hello client", "utf8"));
  assert.equal(h2cPacket[0], PACKET_ENCRYPTED_MUX);
  assert.equal(h2cPacket.readBigUInt64BE(1), 1n);
  assert.equal(client.cipher.decrypt(h2cPacket).toString("utf8"), "hello client");

  // Direction keys are distinct: a C2H ciphertext cannot decrypt with the H2C key.
  const c2hSecond = client.cipher.encrypt(Buffer.from("dir check", "utf8"));
  assert.throws(
    () => client.cipher.decrypt(c2hSecond),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "decrypt",
  );
});

it("rejects wrong PSK in ClientHello and tampered ServerHello proof", () => {
  const wrongClient = createClientHello({ hostId: HOST_ID, psk: "wrong_secret_token" });
  assert.throws(
    () =>
      completeServerHandshake({
        clientHelloFrame: wrongClient.frame,
        hostId: HOST_ID,
        pskCandidates: [VALID_PSK],
        appVersion: "1.2.3",
      }),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "auth",
  );

  // Wrong hostId also fails proof verification.
  assert.throws(
    () =>
      completeServerHandshake({
        clientHelloFrame: wrongClient.frame,
        hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
        pskCandidates: ["wrong_secret_token"],
        appVersion: "1.2.3",
      }),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "auth",
  );

  // Tampered ServerHello proof is rejected by the client before trusting metadata.
  const goodClient = createClientHello({ hostId: HOST_ID, psk: VALID_PSK });
  const server = completeServerHandshake({
    clientHelloFrame: goodClient.frame,
    hostId: HOST_ID,
    pskCandidates: [VALID_PSK],
    appVersion: "1.2.3",
  });
  const tamperedServerHello = Buffer.from(server.serverHelloFrame);
  tamperedServerHello[1 + 65 + 16] ^= 0x01;
  assert.throws(
    () =>
      completeClientHandshake({
        serverHelloFrame: tamperedServerHello,
        hostId: HOST_ID,
        psk: VALID_PSK,
        ecdh: goodClient.ecdh,
        clientPub: goodClient.clientPub,
        clientNonce: goodClient.clientNonce,
      }),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "auth",
  );
});

it("blocks replay attacks, out-of-order sequences, seq=0, and ciphertext tampering", () => {
  const clientHello = createClientHello({ hostId: HOST_ID, psk: VALID_PSK });
  const server = completeServerHandshake({
    clientHelloFrame: clientHello.frame,
    hostId: HOST_ID,
    pskCandidates: [VALID_PSK],
    appVersion: "1.2.3",
  });
  const client = completeClientHandshake({
    serverHelloFrame: server.serverHelloFrame,
    hostId: HOST_ID,
    psk: VALID_PSK,
    ecdh: clientHello.ecdh,
    clientPub: clientHello.clientPub,
    clientNonce: clientHello.clientNonce,
  });

  const frame1 = client.cipher.encrypt(Buffer.from("first", "utf8"));
  const frame2 = client.cipher.encrypt(Buffer.from("second", "utf8"));
  const frame3 = client.cipher.encrypt(Buffer.from("third", "utf8"));

  // seq = 0 must be rejected.
  const seqZero = Buffer.from(frame1);
  seqZero.writeBigUInt64BE(0n, 1);
  assert.throws(
    () => server.cipher.decrypt(seqZero),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "replay",
  );

  // Out-of-order (frame2 before frame1) must be rejected without advancing expected seq.
  assert.throws(
    () => server.cipher.decrypt(frame2),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "replay",
  );

  // Frame1 still decrypts cleanly.
  assert.equal(server.cipher.decrypt(frame1).toString("utf8"), "first");

  // Replaying frame1 must be rejected.
  assert.throws(
    () => server.cipher.decrypt(frame1),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "replay",
  );

  // Tampered ciphertext on frame2 must fail GCM auth without advancing seq.
  const tampered2 = Buffer.from(frame2);
  tampered2[tampered2.length - 1] ^= 0xff;
  assert.throws(
    () => server.cipher.decrypt(tampered2),
    (err: unknown) => err instanceof RelayV2CryptoError && err.code === "decrypt",
  );

  // Valid frame2 then frame3 succeed in strict monotonic order.
  assert.equal(server.cipher.decrypt(frame2).toString("utf8"), "second");
  assert.equal(server.cipher.decrypt(frame3).toString("utf8"), "third");
});

it("encodes and decodes all Mux frame types and splits payloads into <= 64 KiB chunks", () => {
  const frames: MuxFrame[] = [
    {
      type: MUX_HTTP_REQ_HEAD,
      streamId: 1,
      head: {
        method: "POST",
        path: "/api/test?a=1",
        headers: { "content-type": "application/json", "x-multi": ["a", "b"] },
        hasBody: true,
      },
    },
    { type: MUX_HTTP_REQ_BODY, streamId: 1, chunk: Buffer.from("req-body") },
    { type: MUX_HTTP_REQ_END, streamId: 1 },
    {
      type: MUX_HTTP_RES_HEAD,
      streamId: 1,
      head: { status: 200, headers: { "content-type": "text/plain" } },
    },
    { type: MUX_HTTP_RES_BODY, streamId: 1, chunk: Buffer.from("res-body") },
    { type: MUX_HTTP_RES_END, streamId: 1 },
    { type: MUX_STREAM_RST, streamId: 2, message: "cancelled" },
    { type: MUX_WS_OPEN, streamId: 3, open: { path: "/api/remote.mux", protocols: ["v1"] } },
    {
      type: MUX_WS_OPEN,
      streamId: 4,
      open: { path: "/api/remote.mux", protocols: ["v1"], acceptEncoding: "gzip" },
    },
    { type: MUX_WS_OPEN_OK, streamId: 3, protocol: "v1" },
    { type: MUX_WS_TEXT, streamId: 3, text: "hello ws" },
    { type: MUX_WS_TEXT_PART, streamId: 3, text: "hello part" },
    { type: MUX_WS_BINARY, streamId: 3, data: Buffer.from([1, 2, 3, 4]) },
    { type: MUX_WS_BINARY_PART, streamId: 3, data: Buffer.from([5, 6, 7, 8]) },
    { type: MUX_WS_TEXT_GZIP_PART, streamId: 3, data: Buffer.from([0x1f, 0x8b, 0x08]) },
    { type: MUX_WS_TEXT_GZIP, streamId: 3, data: gzipSync(Buffer.from("compressed-ws", "utf8")) },
    { type: MUX_WS_CLOSE, streamId: 3, code: 1000, reason: "bye" },
    { type: MUX_PING, streamId: 0, payload: Buffer.from([0, 0, 0, 0, 1, 2, 3, 4]) },
    { type: MUX_PONG, streamId: 0, payload: Buffer.from([0, 0, 0, 0, 1, 2, 3, 4]) },
    { type: MUX_ACK, streamId: 0, lastRecvSeq: 123456789n },
  ];

  for (const frame of frames) {
    const encoded = encodeMuxFrame(frame);
    const decoded = decodeMuxFrame(encoded);
    assert.deepEqual(decoded, frame);
  }

  // Also accepts tuple-array headers from browser clients.
  const tupleHeadPayload = Buffer.from(
    JSON.stringify({
      method: "GET",
      path: "/api/ping",
      headers: [
        ["Accept", "application/json"],
        ["X-Tag", "one"],
        ["X-Tag", "two"],
      ],
      hasBody: false,
    }),
    "utf8",
  );
  const tupleFrame = Buffer.concat([
    Buffer.from([MUX_HTTP_REQ_HEAD, 0, 0, 0, 9]),
    tupleHeadPayload,
  ]);
  assert.deepEqual(decodeMuxFrame(tupleFrame), {
    type: MUX_HTTP_REQ_HEAD,
    streamId: 9,
    head: {
      method: "GET",
      path: "/api/ping",
      headers: { accept: "application/json", "x-tag": ["one", "two"] },
      hasBody: false,
    },
  });

  // Chunk splitting respects 64 KiB boundary.
  const large = randomBytes(MUX_MAX_CHUNK_BYTES * 3 + 123);
  const chunks = splitMuxChunks(large);
  assert.equal(chunks.length, 4);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= MUX_MAX_CHUNK_BYTES);
  }
  assert.deepEqual(Buffer.concat(chunks), large);

  // Reject out-of-range HTTP response status codes before they reach ServerResponse.writeHead.
  for (const badStatus of [-1, 0, 99, 1000, 9999]) {
    const raw = encodeMuxFrame({
      type: MUX_HTTP_RES_HEAD,
      streamId: 10,
      head: { status: badStatus, headers: {} },
    });
    assert.throws(
      () => decodeMuxFrame(raw),
      (err: unknown) => err instanceof RelayV2CryptoError && err.code === "format",
    );
  }
});

it("verifies ResumeHello/ResumeOk HMACs cross-language between Node and WebCrypto and enforces replay ring bounds", async () => {
  // 1) Cross-language WebCrypto client <-> Node server full handshake + ResumeHello/ResumeOk HMACs.
  const webClient = await webCreateClientHandshake({ hostId: HOST_ID, psk: VALID_PSK });
  const nodeServer = completeServerHandshake({
    clientHelloFrame: Buffer.from(webClient.clientHello),
    hostId: HOST_ID,
    pskCandidates: [VALID_PSK],
    appVersion: "1.5.0",
  });
  assert.ok(nodeServer.tunnelSessionId.length >= 20);
  assert.equal(nodeServer.meta.tunnelSessionId, nodeServer.tunnelSessionId);

  const webFinished = await webClient.finish(nodeServer.serverHelloFrame);
  assert.equal(webFinished.meta.tunnelSessionId, nodeServer.tunnelSessionId);

  const webResume = await webCreateResumeHello({
    resumeKey: webFinished.resumeKey,
    tunnelSessionId: nodeServer.tunnelSessionId,
    lastRecvSeq: 9n,
  });
  assert.equal(webResume.frame[0], PACKET_RESUME_HELLO);

  const parsedOnNode = parseResumeHello(Buffer.from(webResume.frame));
  assert.equal(parsedOnNode.tunnelSessionId, nodeServer.tunnelSessionId);
  assert.equal(parsedOnNode.lastRecvSeq, 9n);
  assert.equal(
    verifyResumeHelloProof({
      resumeKey: nodeServer.resumeKey,
      tunnelSessionId: parsedOnNode.tunnelSessionId,
      lastRecvSeq: parsedOnNode.lastRecvSeq,
      clientNonce: parsedOnNode.clientNonce,
      proof: parsedOnNode.proof,
    }),
    true,
  );

  // Tampered proof fails constant-time HMAC verification.
  const badProof = Buffer.from(parsedOnNode.proof);
  badProof[0]! ^= 0x80;
  assert.equal(
    verifyResumeHelloProof({
      resumeKey: nodeServer.resumeKey,
      tunnelSessionId: parsedOnNode.tunnelSessionId,
      lastRecvSeq: parsedOnNode.lastRecvSeq,
      clientNonce: parsedOnNode.clientNonce,
      proof: badProof,
    }),
    false,
  );

  // Node ResumeOk verifies under Browser WebCrypto.
  const nodeResumeOk = createResumeOk({
    resumeKey: nodeServer.resumeKey,
    tunnelSessionId: nodeServer.tunnelSessionId,
    clientLastRecvSeq: 9n,
    hostLastRecvSeq: 5n,
    clientNonce: parsedOnNode.clientNonce,
  });
  assert.equal(nodeResumeOk[0], PACKET_RESUME_OK);
  const webVerifiedOk = await webParseAndVerifyResumeOk({
    frame: nodeResumeOk,
    resumeKey: webFinished.resumeKey,
    tunnelSessionId: nodeServer.tunnelSessionId,
    clientLastRecvSeq: 9n,
    clientNonce: webResume.clientNonce,
  });
  assert.equal(webVerifiedOk.hostLastRecvSeq, 5n);

  // Node symmetric createResumeHello / parseAndVerifyResumeOk / createResumeReject round-trip.
  const nodeResume = createResumeHello({
    resumeKey: nodeServer.resumeKey,
    tunnelSessionId: nodeServer.tunnelSessionId,
    lastRecvSeq: 3n,
  });
  const nodeOk2 = createResumeOk({
    resumeKey: nodeServer.resumeKey,
    tunnelSessionId: nodeServer.tunnelSessionId,
    clientLastRecvSeq: 3n,
    hostLastRecvSeq: 7n,
    clientNonce: nodeResume.clientNonce,
  });
  assert.deepEqual(
    parseAndVerifyResumeOk({
      frame: nodeOk2,
      resumeKey: nodeServer.resumeKey,
      tunnelSessionId: nodeServer.tunnelSessionId,
      clientLastRecvSeq: 3n,
      clientNonce: nodeResume.clientNonce,
    }),
    { hostLastRecvSeq: 7n },
  );
  const rejectFrame = createResumeReject("overflow");
  assert.equal(rejectFrame[0], PACKET_RESUME_REJECT);
  assert.deepEqual(parseResumeReject(rejectFrame), { reason: "overflow" });

  // 2) Piggybacked PING/PONG ACK codec preserves distinct PGAK/POAK tags.
  const token = randomBytes(8);
  const pingPayload = encodePingAckPayload(11n, token);
  assert.deepEqual(decodePingAckPayload(pingPayload), { lastRecvSeq: 11n, token });
  assert.equal(decodePongAckPayload(pingPayload), undefined);
  const pongPayload = encodePongAckPayload(22n, token);
  assert.deepEqual(decodePongAckPayload(pongPayload), { lastRecvSeq: 22n, token });
  assert.equal(decodePingAckPayload(pongPayload), undefined);

  // 3) Bounded replay ring buffer ack pruning & overflow detection.
  const ring = new RelayV2ReplayRing(100);
  ring.push(1n, Buffer.alloc(40, 1));
  ring.push(2n, Buffer.alloc(40, 2));
  assert.equal(ring.bufferedBytes, 80);
  const replayFrom1 = ring.getReplayFrames(1n);
  assert.equal(replayFrom1.ok, true);
  assert.equal(replayFrom1.frames.length, 1);

  // Overflow: push 3rd & 4th packets without acking seq 2 -> evicts seq 2.
  ring.push(3n, Buffer.alloc(40, 3));
  ring.push(4n, Buffer.alloc(40, 4));
  assert.equal(ring.evictedUpToSequence, 2n);
  assert.deepEqual(ring.getReplayFrames(1n), { ok: false, reason: "overflow" });
  const replayFrom2 = ring.getReplayFrames(2n);
  assert.equal(replayFrom2.ok, true);
  assert.equal(replayFrom2.frames.length, 2);
});

it("negotiates gzip WS compression, fragments multi-part UTF-8/gzip frames, and blocks zip bombs", () => {
  // Accept-Encoding token matching
  assert.equal(acceptsGzipEncoding("gzip"), true);
  assert.equal(acceptsGzipEncoding("br, GZIP;q=0.8"), true);
  assert.equal(acceptsGzipEncoding("gzip;q=0"), false);
  assert.equal(acceptsGzipEncoding("notgzip"), false);
  assert.equal(acceptsGzipEncoding(undefined), false);

  // Small text (<= 4096 B) stays uncompressed even when gzip is enabled.
  const smallFrames = encodeWsMuxFrames(7, Buffer.from("a".repeat(4096), "utf8"), false, {
    compressText: true,
  });
  assert.equal(smallFrames.length, 1);
  assert.equal(smallFrames[0]!.type, MUX_WS_TEXT);

  // Incompressible > 4096 B text (uniform 7-bit ASCII has 87.5% entropy > 85% threshold) falls back to MUX_WS_TEXT.
  const highEntropyAscii = Buffer.from(randomBytes(6000).map((b) => b & 0x7f));
  const incompressibleFrames = encodeWsMuxFrames(7, highEntropyAscii, false, {
    compressText: true,
  });
  assert.equal(incompressibleFrames.length, 1);
  assert.equal(incompressibleFrames[0]!.type, MUX_WS_TEXT);

  // Compressible > 4096 B text emits a single MUX_WS_TEXT_GZIP frame and round-trips cleanly.
  const repeatedJson = JSON.stringify({ items: Array.from({ length: 600 }, (_, i) => `msg-${i}`) });
  assert.ok(Buffer.byteLength(repeatedJson, "utf8") > 4096);
  const singleGzipFrames = encodeWsMuxFrames(7, Buffer.from(repeatedJson, "utf8"), false, {
    compressText: true,
  });
  assert.equal(singleGzipFrames.length, 1);
  assert.equal(singleGzipFrames[0]!.type, MUX_WS_TEXT_GZIP);
  assert.equal(gunzipSync(singleGzipFrames[0]!.data).toString("utf8"), repeatedJson);
  const assembler = new WsFragmentAssembler();
  assert.deepEqual(assembler.push(singleGzipFrames[0]!), {
    status: "message",
    kind: "text",
    text: repeatedJson,
  });

  // Multi-part gzipped text (> 64 KiB compressed) splits into MUX_WS_TEXT_GZIP_PART + MUX_WS_TEXT_GZIP.
  const semiCompressible = Array.from({ length: 2200 }, (_, i) =>
    `条目-${String(i)}-${randomBytes(24).toString("hex")}-重复段`.repeat(2),
  ).join("\n");
  const multiGzipFrames = encodeWsMuxFrames(7, Buffer.from(semiCompressible, "utf8"), false, {
    compressText: true,
  });
  assert.ok(multiGzipFrames.length >= 2);
  for (let i = 0; i < multiGzipFrames.length - 1; i += 1) {
    assert.equal(multiGzipFrames[i]!.type, MUX_WS_TEXT_GZIP_PART);
    assert.ok(multiGzipFrames[i]!.data.length <= MUX_MAX_CHUNK_BYTES);
    assert.deepEqual(assembler.push(multiGzipFrames[i]!), { status: "incomplete" });
  }
  const finalGzipFrame = multiGzipFrames.at(-1)!;
  assert.equal(finalGzipFrame.type, MUX_WS_TEXT_GZIP);
  assert.deepEqual(assembler.push(finalGzipFrame), {
    status: "message",
    kind: "text",
    text: semiCompressible,
  });

  // Multi-byte UTF-8 splitting never cuts inside code points.
  const utf8Buf = Buffer.from("中文🚀测试".repeat(20_000), "utf8");
  const utf8Parts = splitUtf8SafeChunks(utf8Buf, 1024);
  assert.ok(utf8Parts.length > 100);
  for (const part of utf8Parts) {
    assert.ok(part.length <= 1024);
    assert.equal(Buffer.from(part.toString("utf8"), "utf8").equals(part), true);
  }
  assert.equal(Buffer.concat(utf8Parts).equals(utf8Buf), true);

  // Zip-bomb cap: small compressed payload expanding past maxMessageBytes is rejected with 1009.
  const cappedAssembler = new WsFragmentAssembler(64 * 1024);
  const bomb = gzipSync(Buffer.alloc(256 * 1024, 0x41));
  assert.ok(bomb.length < 4096);
  assert.deepEqual(cappedAssembler.push({ type: MUX_WS_TEXT_GZIP, streamId: 7, data: bomb }), {
    status: "error",
    closeCode: 1009,
    reason: "message too large",
  });

  // Compressed wire byte cap enforced before gunzip.
  const part1 = Buffer.alloc(40 * 1024, 1);
  const part2 = Buffer.alloc(40 * 1024, 2);
  assert.deepEqual(
    cappedAssembler.push({ type: MUX_WS_TEXT_GZIP_PART, streamId: 7, data: part1 }),
    {
      status: "incomplete",
    },
  );
  assert.deepEqual(cappedAssembler.push({ type: MUX_WS_TEXT_GZIP, streamId: 7, data: part2 }), {
    status: "error",
    closeCode: 1009,
    reason: "message too large",
  });

  // Corrupt gzip rejected with 1002.
  assert.deepEqual(
    cappedAssembler.push({
      type: MUX_WS_TEXT_GZIP,
      streamId: 7,
      data: Buffer.from("not-valid-gzip", "utf8"),
    }),
    { status: "error", closeCode: 1002, reason: "invalid gzip websocket payload" },
  );
});

it("round-trips optional hostName in ServerHello across Node and WebCrypto and remains backward-compatible when absent", async () => {
  assert.equal(sanitizeRelayHostName("  Work-MacBook.LOCAL  "), "Work-MacBook");
  assert.equal(sanitizeRelayHostName("lab-box.lan"), "lab-box");
  assert.equal(sanitizeRelayHostName("   "), undefined);
  assert.equal(sanitizeRelayHostName("a".repeat(80))?.length, 64);

  // Present hostName: sanitized and decrypted by both Node and WebCrypto clients.
  const webClient = await webCreateClientHandshake({ hostId: HOST_ID, psk: VALID_PSK });
  const serverWithHost = completeServerHandshake({
    clientHelloFrame: Buffer.from(webClient.clientHello),
    hostId: HOST_ID,
    pskCandidates: [VALID_PSK],
    appVersion: "2.0.0",
    hostName: "Studio-Mac.lan",
  });
  assert.equal(serverWithHost.meta.hostName, "Studio-Mac");
  const webRes = await webClient.finish(serverWithHost.serverHelloFrame);
  assert.equal(webRes.meta.hostName, "Studio-Mac");

  // Absent hostName: omitted cleanly from ServerHelloMeta (backward compatibility).
  const nodeClient = createClientHello({ hostId: HOST_ID, psk: VALID_PSK });
  const serverWithoutHost = completeServerHandshake({
    clientHelloFrame: nodeClient.frame,
    hostId: HOST_ID,
    pskCandidates: [VALID_PSK],
    appVersion: "2.0.0",
  });
  assert.equal("hostName" in serverWithoutHost.meta, false);
  const nodeRes = completeClientHandshake({
    serverHelloFrame: serverWithoutHost.serverHelloFrame,
    hostId: HOST_ID,
    psk: VALID_PSK,
    ecdh: nodeClient.ecdh,
    clientPub: nodeClient.clientPub,
    clientNonce: nodeClient.clientNonce,
  });
  assert.equal("hostName" in nodeRes.meta, false);
});

it("round-trips optional OS platform in ServerHello across Node and WebCrypto and sanitizes unknown values", async () => {
  assert.equal(sanitizeRelayPlatform("darwin"), "darwin");
  assert.equal(sanitizeRelayPlatform("win32"), "win32");
  assert.equal(sanitizeRelayPlatform("linux"), "linux");
  assert.equal(sanitizeRelayPlatform("freebsd"), undefined);
  assert.equal(sanitizeRelayPlatform(""), undefined);
  assert.equal(sanitizeRelayPlatform(undefined), undefined);

  for (const platform of ["darwin", "win32", "linux"] as const) {
    const webClient = await webCreateClientHandshake({ hostId: HOST_ID, psk: VALID_PSK });
    const server = completeServerHandshake({
      clientHelloFrame: Buffer.from(webClient.clientHello),
      hostId: HOST_ID,
      pskCandidates: [VALID_PSK],
      appVersion: "2.1.0",
      platform,
    });
    assert.equal(server.meta.platform, platform);
    const webRes = await webClient.finish(server.serverHelloFrame);
    assert.equal(webRes.meta.platform, platform);

    const nodeClient = createClientHello({ hostId: HOST_ID, psk: VALID_PSK });
    const nodeServer = completeServerHandshake({
      clientHelloFrame: nodeClient.frame,
      hostId: HOST_ID,
      pskCandidates: [VALID_PSK],
      appVersion: "2.1.0",
      platform,
    });
    const nodeRes = completeClientHandshake({
      serverHelloFrame: nodeServer.serverHelloFrame,
      hostId: HOST_ID,
      psk: VALID_PSK,
      ecdh: nodeClient.ecdh,
      clientPub: nodeClient.clientPub,
      clientNonce: nodeClient.clientNonce,
    });
    assert.equal(nodeRes.meta.platform, platform);
  }

  // Unknown or omitted platform is sanitized/omitted for backward compatibility.
  const unknownClient = createClientHello({ hostId: HOST_ID, psk: VALID_PSK });
  const serverUnknown = completeServerHandshake({
    clientHelloFrame: unknownClient.frame,
    hostId: HOST_ID,
    pskCandidates: [VALID_PSK],
    appVersion: "2.1.0",
    platform: "freebsd",
  });
  assert.equal("platform" in serverUnknown.meta, false);
  const unknownRes = completeClientHandshake({
    serverHelloFrame: serverUnknown.serverHelloFrame,
    hostId: HOST_ID,
    psk: VALID_PSK,
    ecdh: unknownClient.ecdh,
    clientPub: unknownClient.clientPub,
    clientNonce: unknownClient.clientNonce,
  });
  assert.equal("platform" in unknownRes.meta, false);
});

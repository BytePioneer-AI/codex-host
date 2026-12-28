package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECFieldFp
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

internal enum class RelayV2CryptoErrorCode {
    AUTH,
    FORMAT,
    REPLAY,
    DECRYPT,
    OVERFLOW,
}

internal class RelayV2CryptoException(
    val code: RelayV2CryptoErrorCode,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

internal data class RelayV2ServerHelloMeta(
    val protocol: Int,
    val appVersion: String,
    val hostId: String,
    val hostName: String? = null,
    val platform: String? = null,
    val tunnelSessionId: String? = null,
)

internal class RelayV2ClientHelloState(
    val frame: ByteArray,
    val keyPair: KeyPair,
    val clientPub: ByteArray,
    val clientNonce: ByteArray,
)

internal data class RelayV2SessionKeys(
    val keyC2H: ByteArray,
    val keyH2C: ByteArray,
    val resumeKey: ByteArray,
)

internal data class RelayV2HandshakeResult(
    val meta: RelayV2ServerHelloMeta,
    val cipher: RelayV2Cipher,
    val resumeKey: ByteArray,
)

internal sealed interface RelayV2MuxFrame {
    val type: Byte
    val streamId: Int

    data class StreamRst(override val streamId: Int, val message: String) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_STREAM_RST
    }

    data class WsOpen(
        override val streamId: Int,
        val path: String,
        val protocols: List<String> = emptyList(),
    ) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_WS_OPEN
    }

    data class WsOpenOk(override val streamId: Int, val protocol: String) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_WS_OPEN_OK
    }

    data class WsText(override val streamId: Int, val text: String) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_WS_TEXT
    }

    data class WsTextPart(override val streamId: Int, val text: String) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_WS_TEXT_PART
    }

    data class WsClose(
        override val streamId: Int,
        val code: Int,
        val reason: String = "",
    ) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_WS_CLOSE
    }

    data class Ping(override val streamId: Int, val payload: ByteArray) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_PING
    }

    data class Pong(override val streamId: Int, val payload: ByteArray) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_PONG
    }

    data class Ack(override val streamId: Int, val lastRecvSeq: ULong) : RelayV2MuxFrame {
        override val type: Byte get() = RelayV2Crypto.MUX_ACK
    }

    data class Ignored(override val type: Byte, override val streamId: Int) : RelayV2MuxFrame
}

internal class RelayV2Cipher(
    sendKey: ByteArray,
    recvKey: ByteArray,
    initialSendSeq: ULong = 1UL,
    initialRecvSeq: ULong = 1UL,
) {
    private val sendKeySpec: SecretKeySpec
    private val recvKeySpec: SecretKeySpec
    private var nextSendSeq: ULong = initialSendSeq
    private var nextRecvSeq: ULong = initialRecvSeq
    private var sendExhausted: Boolean = false
    private var recvExhausted: Boolean = false

    init {
        if (sendKey.size != RelayV2Crypto.AES_KEY_BYTES || recvKey.size != RelayV2Crypto.AES_KEY_BYTES) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "AES-256-GCM keys must be 32 bytes")
        }
        sendKeySpec = SecretKeySpec(sendKey.copyOf(), "AES")
        recvKeySpec = SecretKeySpec(recvKey.copyOf(), "AES")
    }

    @get:Synchronized
    val sendSequence: ULong
        get() = nextSendSeq

    @get:Synchronized
    val expectedRecvSequence: ULong
        get() = nextRecvSeq

    @Synchronized
    fun encrypt(plaintext: ByteArray): ByteArray {
        if (sendExhausted) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.OVERFLOW, "Send sequence exhausted")
        }
        val seq = nextSendSeq
        val encrypted = RelayV2Crypto.encryptAesGcm(sendKeySpec, seq, plaintext)
        val out = ByteArray(1 + RelayV2Crypto.SEQ_BYTES + encrypted.size)
        out[0] = RelayV2Crypto.PACKET_ENCRYPTED_MUX
        RelayV2Crypto.writeUInt64Be(out, 1, seq)
        encrypted.copyInto(out, 1 + RelayV2Crypto.SEQ_BYTES)
        if (seq == ULong.MAX_VALUE) {
            sendExhausted = true
        } else {
            nextSendSeq = seq + 1UL
        }
        return out
    }

    @Synchronized
    fun decrypt(frame: ByteArray): ByteArray {
        if (recvExhausted) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.OVERFLOW, "Receive sequence exhausted")
        }
        if (frame.size < 1 + RelayV2Crypto.SEQ_BYTES + RelayV2Crypto.GCM_TAG_BYTES) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "EncryptedMux frame too short")
        }
        if (frame[0] != RelayV2Crypto.PACKET_ENCRYPTED_MUX) {
            throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.FORMAT,
                "Unexpected packet type 0x${(frame[0].toInt() and 0xFF).toString(16)}",
            )
        }
        val seq = RelayV2Crypto.readUInt64Be(frame, 1)
        if (seq < nextRecvSeq) {
            throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.REPLAY,
                "Replayed or stale sequence $seq (expected $nextRecvSeq)",
            )
        }
        if (seq != nextRecvSeq) {
            throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.REPLAY,
                "Out-of-order sequence $seq (expected $nextRecvSeq)",
            )
        }
        val ciphertext = frame.copyOfRange(1 + RelayV2Crypto.SEQ_BYTES, frame.size)
        val plaintext = RelayV2Crypto.decryptAesGcm(recvKeySpec, seq, ciphertext)
        if (seq == ULong.MAX_VALUE) {
            recvExhausted = true
        } else {
            nextRecvSeq = seq + 1UL
        }
        return plaintext
    }

    fun encryptMuxFrame(frame: RelayV2MuxFrame): ByteArray =
        encrypt(RelayV2Crypto.encodeMuxFrame(frame))

    fun decryptMuxFrame(packet: ByteArray): RelayV2MuxFrame =
        RelayV2Crypto.decodeMuxFrame(decrypt(packet))
}

internal sealed interface WsTextAssemblyResult {
    data object Incomplete : WsTextAssemblyResult
    data class Complete(val text: String) : WsTextAssemblyResult
    data class Overflow(val message: String) : WsTextAssemblyResult
}

internal class WsTextAssembler(
    private val maxBytes: Int = DEFAULT_MAX_WS_TEXT_BYTES,
) {
    private val parts = ArrayList<String>()
    private var totalBytes = 0

    @Synchronized
    fun reset() {
        parts.clear()
        totalBytes = 0
    }

    @Synchronized
    fun pushPart(text: String): WsTextAssemblyResult {
        val bytes = text.toByteArray(Charsets.UTF_8).size
        if (bytes > maxBytes - totalBytes) {
            reset()
            return WsTextAssemblyResult.Overflow("Fragmented message exceeds $maxBytes bytes")
        }
        parts.add(text)
        totalBytes += bytes
        return WsTextAssemblyResult.Incomplete
    }

    @Synchronized
    fun pushFinal(text: String): WsTextAssemblyResult {
        val bytes = text.toByteArray(Charsets.UTF_8).size
        if (bytes > maxBytes - totalBytes) {
            reset()
            return WsTextAssemblyResult.Overflow("Message exceeds $maxBytes bytes")
        }
        if (parts.isEmpty()) {
            return WsTextAssemblyResult.Complete(text)
        }
        parts.add(text)
        val combined = buildString {
            for (part in parts) append(part)
        }
        reset()
        return WsTextAssemblyResult.Complete(combined)
    }

    companion object {
        const val DEFAULT_MAX_WS_TEXT_BYTES = 2 * 1024 * 1024
    }
}

internal object RelayV2Crypto {
    const val PACKET_CLIENT_HELLO: Byte = 0x01
    const val PACKET_SERVER_HELLO: Byte = 0x02
    const val PACKET_ENCRYPTED_MUX: Byte = 0x03

    const val MUX_STREAM_RST: Byte = 0x16
    const val MUX_WS_OPEN: Byte = 0x20
    const val MUX_WS_OPEN_OK: Byte = 0x21
    const val MUX_WS_TEXT: Byte = 0x22
    const val MUX_WS_BINARY: Byte = 0x23
    const val MUX_WS_CLOSE: Byte = 0x24
    const val MUX_WS_TEXT_PART: Byte = 0x25
    const val MUX_WS_BINARY_PART: Byte = 0x26
    const val MUX_WS_TEXT_GZIP: Byte = 0x27
    const val MUX_WS_TEXT_GZIP_PART: Byte = 0x28
    const val MUX_PING: Byte = 0x30
    const val MUX_PONG: Byte = 0x31
    const val MUX_ACK: Byte = 0x32

    const val P256_UNCOMPRESSED_KEY_BYTES = 65
    const val P256_COORD_BYTES = 32
    const val NONCE_BYTES = 16
    const val PROOF_BYTES = 32
    const val AES_KEY_BYTES = 32
    const val GCM_IV_BYTES = 12
    const val GCM_TAG_BYTES = 16
    const val GCM_TAG_BITS = 128
    const val SEQ_BYTES = 8
    const val MUX_HEADER_BYTES = 5
    const val CLIENT_HELLO_BYTES = 1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES + PROOF_BYTES // 114
    const val SERVER_HELLO_HEADER_BYTES = 1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES + PROOF_BYTES + 2 // 116

    private val PIPE = "|".toByteArray(Charsets.UTF_8)
    private val C2H_PREFIX = "ch-v2-c2h|".toByteArray(Charsets.UTF_8)
    private val H2C_PREFIX = "ch-v2-h2c|".toByteArray(Charsets.UTF_8)
    private val secureRandom = SecureRandom()

    private val p256Spec: ECParameterSpec by lazy {
        val params = AlgorithmParameters.getInstance("EC")
        params.init(ECGenParameterSpec("secp256r1"))
        params.getParameterSpec(ECParameterSpec::class.java)
    }

    fun generateP256KeyPair(): KeyPair {
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"), secureRandom)
        return generator.generateKeyPair()
    }

    fun createClientHello(
        hostId: String,
        psk: String,
        keyPair: KeyPair? = null,
        clientNonce: ByteArray? = null,
    ): RelayV2ClientHelloState {
        if (hostId.isBlank() || psk.isEmpty()) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "hostId and psk must be non-empty")
        }
        val pair = keyPair ?: generateP256KeyPair()
        val ecPublic = pair.public as? ECPublicKey
            ?: throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Expected EC P-256 public key")
        val clientPub = encodeUncompressedP256(ecPublic)
        val nonce = if (clientNonce != null) {
            if (clientNonce.size != NONCE_BYTES) {
                throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Client nonce must be 16 bytes")
            }
            clientNonce.copyOf()
        } else {
            ByteArray(NONCE_BYTES).also(secureRandom::nextBytes)
        }
        val pskBytes = psk.toByteArray(Charsets.UTF_8)
        val clientProof = computeClientProof(pskBytes, hostId, clientPub, nonce)
        val frame = ByteArray(CLIENT_HELLO_BYTES)
        frame[0] = PACKET_CLIENT_HELLO
        clientPub.copyInto(frame, 1)
        nonce.copyInto(frame, 1 + P256_UNCOMPRESSED_KEY_BYTES)
        clientProof.copyInto(frame, 1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES)
        return RelayV2ClientHelloState(frame, pair, clientPub, nonce)
    }

    fun completeClientHandshake(
        serverHelloFrame: ByteArray,
        hostId: String,
        psk: String,
        clientHello: RelayV2ClientHelloState,
    ): RelayV2HandshakeResult {
        if (serverHelloFrame.size < SERVER_HELLO_HEADER_BYTES + GCM_TAG_BYTES) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "ServerHello frame too short")
        }
        if (serverHelloFrame[0] != PACKET_SERVER_HELLO) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Invalid ServerHello packet type")
        }
        val serverPub = serverHelloFrame.copyOfRange(1, 1 + P256_UNCOMPRESSED_KEY_BYTES)
        if (serverPub[0] != 0x04.toByte()) {
            throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.FORMAT,
                "ServerHello public key must be uncompressed P-256",
            )
        }
        val nonceStart = 1 + P256_UNCOMPRESSED_KEY_BYTES
        val serverNonce = serverHelloFrame.copyOfRange(nonceStart, nonceStart + NONCE_BYTES)
        val proofStart = nonceStart + NONCE_BYTES
        val serverProof = serverHelloFrame.copyOfRange(proofStart, proofStart + PROOF_BYTES)
        val metaLenOffset = proofStart + PROOF_BYTES
        val metaLen = ((serverHelloFrame[metaLenOffset].toInt() and 0xFF) shl 8) or
            (serverHelloFrame[metaLenOffset + 1].toInt() and 0xFF)
        val encryptedMeta = serverHelloFrame.copyOfRange(SERVER_HELLO_HEADER_BYTES, serverHelloFrame.size)
        if (encryptedMeta.size != metaLen) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "ServerHello metadata length mismatch")
        }

        val pskBytes = psk.toByteArray(Charsets.UTF_8)
        val expectedServerProof = computeServerProof(
            pskBytes = pskBytes,
            hostId = hostId,
            clientPub = clientHello.clientPub,
            serverPub = serverPub,
            clientNonce = clientHello.clientNonce,
            serverNonce = serverNonce,
        )
        if (!MessageDigest.isEqual(expectedServerProof, serverProof)) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.AUTH, "Invalid ServerHello PSK proof")
        }

        val sharedSecret = computeEcdhSharedSecret(clientHello.keyPair, serverPub)
        val keys = deriveSessionKeys(
            sharedSecret = sharedSecret,
            psk = psk,
            hostId = hostId,
            clientNonce = clientHello.clientNonce,
            serverNonce = serverNonce,
        )

        val metaPlaintext = decryptAesGcm(SecretKeySpec(keys.keyH2C, "AES"), 0UL, encryptedMeta)
        val meta = parseServerHelloMeta(metaPlaintext, expectedHostId = hostId)
        val cipher = RelayV2Cipher(
            sendKey = keys.keyC2H,
            recvKey = keys.keyH2C,
            initialSendSeq = 1UL,
            initialRecvSeq = 1UL,
        )
        return RelayV2HandshakeResult(meta = meta, cipher = cipher, resumeKey = keys.resumeKey)
    }

    fun deriveSessionKeys(
        sharedSecret: ByteArray,
        psk: String,
        hostId: String,
        clientNonce: ByteArray,
        serverNonce: ByteArray,
    ): RelayV2SessionKeys {
        val pskBytes = psk.toByteArray(Charsets.UTF_8)
        val ikm = ByteArray(sharedSecret.size + pskBytes.size)
        sharedSecret.copyInto(ikm, 0)
        pskBytes.copyInto(ikm, sharedSecret.size)

        val salt = ByteArray(clientNonce.size + serverNonce.size)
        clientNonce.copyInto(salt, 0)
        serverNonce.copyInto(salt, clientNonce.size)

        val info = "ch-v2-session|$hostId".toByteArray(Charsets.UTF_8)
        val derived = hkdfSha256(ikm = ikm, salt = salt, info = info, length = AES_KEY_BYTES * 3)
        return RelayV2SessionKeys(
            keyC2H = derived.copyOfRange(0, AES_KEY_BYTES),
            keyH2C = derived.copyOfRange(AES_KEY_BYTES, AES_KEY_BYTES * 2),
            resumeKey = derived.copyOfRange(AES_KEY_BYTES * 2, AES_KEY_BYTES * 3),
        )
    }

    fun encodeMuxFrame(frame: RelayV2MuxFrame): ByteArray = when (frame) {
        is RelayV2MuxFrame.WsOpen -> {
            val payload = buildJsonObject {
                put("path", frame.path)
                put("protocols", buildJsonArray { frame.protocols.forEach { add(JsonPrimitive(it)) } })
            }.toString().toByteArray(Charsets.UTF_8)
            encodeMuxHeader(MUX_WS_OPEN, frame.streamId, payload)
        }
        is RelayV2MuxFrame.WsOpenOk -> {
            val payload = buildJsonObject {
                put("protocol", frame.protocol)
            }.toString().toByteArray(Charsets.UTF_8)
            encodeMuxHeader(MUX_WS_OPEN_OK, frame.streamId, payload)
        }
        is RelayV2MuxFrame.WsText ->
            encodeMuxHeader(MUX_WS_TEXT, frame.streamId, frame.text.toByteArray(Charsets.UTF_8))
        is RelayV2MuxFrame.WsTextPart ->
            encodeMuxHeader(MUX_WS_TEXT_PART, frame.streamId, frame.text.toByteArray(Charsets.UTF_8))
        is RelayV2MuxFrame.WsClose -> {
            val payload = buildJsonObject {
                put("code", frame.code)
                put("reason", frame.reason)
            }.toString().toByteArray(Charsets.UTF_8)
            encodeMuxHeader(MUX_WS_CLOSE, frame.streamId, payload)
        }
        is RelayV2MuxFrame.StreamRst -> {
            val payload = buildJsonObject {
                put("message", frame.message)
            }.toString().toByteArray(Charsets.UTF_8)
            encodeMuxHeader(MUX_STREAM_RST, frame.streamId, payload)
        }
        is RelayV2MuxFrame.Ping -> encodeMuxHeader(MUX_PING, frame.streamId, frame.payload)
        is RelayV2MuxFrame.Pong -> encodeMuxHeader(MUX_PONG, frame.streamId, frame.payload)
        is RelayV2MuxFrame.Ack -> {
            val payload = ByteArray(SEQ_BYTES)
            writeUInt64Be(payload, 0, frame.lastRecvSeq)
            encodeMuxHeader(MUX_ACK, frame.streamId, payload)
        }
        is RelayV2MuxFrame.Ignored ->
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Cannot encode ignored mux frame")
    }

    fun decodeMuxFrame(buf: ByteArray): RelayV2MuxFrame {
        if (buf.size < MUX_HEADER_BYTES) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Mux frame too short")
        }
        val type = buf[0]
        val streamId = ByteBuffer.wrap(buf, 1, 4).order(ByteOrder.BIG_ENDIAN).int
        val payload = buf.copyOfRange(MUX_HEADER_BYTES, buf.size)

        return when (type) {
            MUX_WS_OPEN_OK -> {
                val obj = if (payload.isEmpty()) JsonObject(emptyMap()) else parseJsonObject(payload, "WS_OPEN_OK")
                val protocol = obj.stringOrNull("protocol").orEmpty()
                RelayV2MuxFrame.WsOpenOk(streamId, protocol)
            }
            MUX_WS_TEXT -> RelayV2MuxFrame.WsText(streamId, payload.toString(Charsets.UTF_8))
            MUX_WS_TEXT_PART -> RelayV2MuxFrame.WsTextPart(streamId, payload.toString(Charsets.UTF_8))
            MUX_WS_CLOSE -> {
                val obj = if (payload.isEmpty()) JsonObject(emptyMap()) else parseJsonObject(payload, "WS_CLOSE")
                val code = (obj["code"] as? JsonPrimitive)?.intOrNull ?: 1000
                val reason = obj.stringOrNull("reason").orEmpty()
                RelayV2MuxFrame.WsClose(streamId, code, reason)
            }
            MUX_STREAM_RST -> {
                val obj = if (payload.isEmpty()) JsonObject(emptyMap()) else parseJsonObject(payload, "STREAM_RST")
                val message = obj.stringOrNull("message") ?: "stream reset"
                RelayV2MuxFrame.StreamRst(streamId, message)
            }
            MUX_PING -> RelayV2MuxFrame.Ping(streamId, payload)
            MUX_PONG -> RelayV2MuxFrame.Pong(streamId, payload)
            MUX_ACK -> {
                if (payload.size != SEQ_BYTES) {
                    throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "MUX_ACK payload must be 8 bytes")
                }
                RelayV2MuxFrame.Ack(streamId, readUInt64Be(payload, 0))
            }
            MUX_WS_BINARY,
            MUX_WS_BINARY_PART,
            MUX_WS_TEXT_GZIP,
            MUX_WS_TEXT_GZIP_PART,
            -> RelayV2MuxFrame.Ignored(type, streamId)
            else -> throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.FORMAT,
                "Unknown mux frame type 0x${(type.toInt() and 0xFF).toString(16)}",
            )
        }
    }

    internal fun encodeUncompressedP256(publicKey: ECPublicKey): ByteArray {
        val point = publicKey.w
        val x = toFixed32Bytes(point.affineX)
        val y = toFixed32Bytes(point.affineY)
        val out = ByteArray(P256_UNCOMPRESSED_KEY_BYTES)
        out[0] = 0x04
        x.copyInto(out, 1)
        y.copyInto(out, 1 + P256_COORD_BYTES)
        return out
    }

    internal fun decodeUncompressedP256(bytes: ByteArray, spec: ECParameterSpec = p256Spec): ECPublicKey {
        if (bytes.size != P256_UNCOMPRESSED_KEY_BYTES || bytes[0] != 0x04.toByte()) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Invalid uncompressed P-256 public key")
        }
        val x = BigInteger(1, bytes.copyOfRange(1, 1 + P256_COORD_BYTES))
        val y = BigInteger(1, bytes.copyOfRange(1 + P256_COORD_BYTES, P256_UNCOMPRESSED_KEY_BYTES))
        val curve = spec.curve
        val field = curve.field as? ECFieldFp
            ?: throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Unexpected EC field")
        val p = field.p
        if (x >= p || y >= p) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "P-256 point out of field range")
        }
        val lhs = y.modPow(BigInteger.valueOf(2), p)
        val rhs = x.modPow(BigInteger.valueOf(3), p)
            .add(curve.a.multiply(x))
            .add(curve.b)
            .mod(p)
        if (lhs != rhs) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "P-256 public key point is not on curve")
        }
        return try {
            KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), spec)) as ECPublicKey
        } catch (error: Exception) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Invalid server P-256 public key", error)
        }
    }

    internal fun toFixed32Bytes(value: BigInteger): ByteArray {
        if (value.signum() < 0) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Negative P-256 coordinate")
        }
        val raw = value.toByteArray()
        return normalizeFixed32Bytes(raw)
    }

    internal fun normalizeFixed32Bytes(raw: ByteArray): ByteArray = when {
        raw.size == P256_COORD_BYTES -> raw.copyOf()
        raw.size == P256_COORD_BYTES + 1 && raw[0] == 0.toByte() ->
            raw.copyOfRange(1, P256_COORD_BYTES + 1)
        raw.size in 1 until P256_COORD_BYTES -> {
            val out = ByteArray(P256_COORD_BYTES)
            raw.copyInto(out, P256_COORD_BYTES - raw.size)
            out
        }
        else -> throw RelayV2CryptoException(
            RelayV2CryptoErrorCode.FORMAT,
            "Unexpected 32-byte value length: ${raw.size}",
        )
    }

    internal fun encryptAesGcm(key: SecretKeySpec, seq: ULong, plaintext: ByteArray): ByteArray {
        val iv = makeGcmIv(seq)
        val aad = iv.copyOfRange(4, GCM_IV_BYTES)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        cipher.updateAAD(aad)
        return cipher.doFinal(plaintext)
    }

    internal fun decryptAesGcm(key: SecretKeySpec, seq: ULong, ciphertextWithTag: ByteArray): ByteArray {
        if (ciphertextWithTag.size < GCM_TAG_BYTES) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Encrypted payload too short")
        }
        val iv = makeGcmIv(seq)
        val aad = iv.copyOfRange(4, GCM_IV_BYTES)
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.updateAAD(aad)
            cipher.doFinal(ciphertextWithTag)
        } catch (error: Exception) {
            throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.DECRYPT,
                "AES-256-GCM authentication failed",
                error,
            )
        }
    }

    internal fun writeUInt64Be(dest: ByteArray, offset: Int, value: ULong) {
        val signed = value.toLong()
        dest[offset] = (signed ushr 56).toByte()
        dest[offset + 1] = (signed ushr 48).toByte()
        dest[offset + 2] = (signed ushr 40).toByte()
        dest[offset + 3] = (signed ushr 32).toByte()
        dest[offset + 4] = (signed ushr 24).toByte()
        dest[offset + 5] = (signed ushr 16).toByte()
        dest[offset + 6] = (signed ushr 8).toByte()
        dest[offset + 7] = signed.toByte()
    }

    internal fun readUInt64Be(src: ByteArray, offset: Int): ULong {
        var result = 0L
        for (i in 0 until SEQ_BYTES) {
            result = (result shl 8) or (src[offset + i].toLong() and 0xFFL)
        }
        return result.toULong()
    }

    private fun makeGcmIv(seq: ULong): ByteArray {
        val iv = ByteArray(GCM_IV_BYTES)
        writeUInt64Be(iv, 4, seq)
        return iv
    }

    private fun computeEcdhSharedSecret(keyPair: KeyPair, peerPubBytes: ByteArray): ByteArray {
        val ecPrivate = keyPair.private as? ECPrivateKey
            ?: throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "Expected EC private key")
        val peerPublic = decodeUncompressedP256(peerPubBytes, ecPrivate.params ?: p256Spec)
        val rawSecret = try {
            val agreement = KeyAgreement.getInstance("ECDH")
            agreement.init(ecPrivate)
            agreement.doPhase(peerPublic, true)
            agreement.generateSecret()
        } catch (error: Exception) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "ECDH key agreement failed", error)
        }
        return normalizeFixed32Bytes(rawSecret)
    }

    private fun computeClientProof(
        pskBytes: ByteArray,
        hostId: String,
        clientPub: ByteArray,
        clientNonce: ByteArray,
    ): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(pskBytes, "HmacSHA256"))
        mac.update(C2H_PREFIX)
        mac.update(hostId.toByteArray(Charsets.UTF_8))
        mac.update(PIPE)
        mac.update(clientPub)
        mac.update(PIPE)
        mac.update(clientNonce)
        return mac.doFinal()
    }

    private fun computeServerProof(
        pskBytes: ByteArray,
        hostId: String,
        clientPub: ByteArray,
        serverPub: ByteArray,
        clientNonce: ByteArray,
        serverNonce: ByteArray,
    ): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(pskBytes, "HmacSHA256"))
        mac.update(H2C_PREFIX)
        mac.update(hostId.toByteArray(Charsets.UTF_8))
        mac.update(PIPE)
        mac.update(clientPub)
        mac.update(PIPE)
        mac.update(serverPub)
        mac.update(PIPE)
        mac.update(clientNonce)
        mac.update(PIPE)
        mac.update(serverNonce)
        return mac.doFinal()
    }

    private fun hkdfSha256(
        ikm: ByteArray,
        salt: ByteArray,
        info: ByteArray,
        length: Int,
    ): ByteArray {
        val effectiveSalt = if (salt.isEmpty()) ByteArray(32) else salt
        val prk = hmacSha256(effectiveSalt, ikm)
        val hashLen = 32
        val blocks = (length + hashLen - 1) / hashLen
        val okm = ByteArray(blocks * hashLen)
        var previous = ByteArray(0)
        for (i in 1..blocks) {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(prk, "HmacSHA256"))
            if (previous.isNotEmpty()) mac.update(previous)
            if (info.isNotEmpty()) mac.update(info)
            mac.update(i.toByte())
            previous = mac.doFinal()
            previous.copyInto(okm, (i - 1) * hashLen)
        }
        return okm.copyOf(length)
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun encodeMuxHeader(type: Byte, streamId: Int, payload: ByteArray): ByteArray {
        val out = ByteArray(MUX_HEADER_BYTES + payload.size)
        out[0] = type
        ByteBuffer.wrap(out, 1, 4).order(ByteOrder.BIG_ENDIAN).putInt(streamId)
        payload.copyInto(out, MUX_HEADER_BYTES)
        return out
    }

    private fun parseServerHelloMeta(plaintext: ByteArray, expectedHostId: String): RelayV2ServerHelloMeta {
        val obj = parseJsonObject(plaintext, "ServerHello metadata")
        val protocol = (obj["protocol"] as? JsonPrimitive)?.intOrNull
        val appVersion = obj.stringOrNull("appVersion")
        val hostId = obj.stringOrNull("hostId")
        if (protocol != 2 || appVersion == null || hostId == null) {
            throw RelayV2CryptoException(
                RelayV2CryptoErrorCode.FORMAT,
                "ServerHello metadata missing required fields",
            )
        }
        if (hostId != expectedHostId) {
            throw RelayV2CryptoException(RelayV2CryptoErrorCode.AUTH, "ServerHello hostId mismatch")
        }
        return RelayV2ServerHelloMeta(
            protocol = protocol,
            appVersion = appVersion,
            hostId = hostId,
            hostName = obj.stringOrNull("hostName"),
            platform = obj.stringOrNull("platform"),
            tunnelSessionId = obj.stringOrNull("tunnelSessionId")?.takeIf { it.isNotEmpty() },
        )
    }

    private fun parseJsonObject(bytes: ByteArray, label: String): JsonObject {
        val parsed = runCatching { Json.parseToJsonElement(bytes.toString(Charsets.UTF_8)) }.getOrNull()
        return parsed as? JsonObject
            ?: throw RelayV2CryptoException(RelayV2CryptoErrorCode.FORMAT, "$label must be a JSON object")
    }

    private fun JsonObject.stringOrNull(key: String): String? =
        (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content
}

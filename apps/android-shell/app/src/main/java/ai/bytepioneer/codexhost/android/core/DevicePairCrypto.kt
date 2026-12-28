package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECFieldFp
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal class EphemeralPairKeyPair(
    val privateKey: ECPrivateKey,
    val publicKeyBase64Url: String,
)

internal class DerivedPairSessionKeys(
    val sasCode: String,
    val keyBtoA: ByteArray,
    val keyAtoB: ByteArray,
) {
    fun clear() {
        keyBtoA.fill(0)
        keyAtoB.fill(0)
    }
}

internal object DevicePairCrypto {
    private const val P256_RAW_PUBLIC_KEY_BYTES = 65
    private const val P256_COORD_BYTES = 32
    private const val AES_KEY_BYTES = 32
    private const val AES_GCM_IV_BYTES = 12
    private const val AES_GCM_TAG_BYTES = 16
    private const val AES_GCM_TAG_BITS = 128
    private const val SAS_BYTES = 4
    private const val SAS_MODULO = 1_000_000L

    private val secureRandom = SecureRandom()

    private val p256Spec: ECParameterSpec by lazy {
        val params = AlgorithmParameters.getInstance("EC")
        params.init(ECGenParameterSpec("secp256r1"))
        params.getParameterSpec(ECParameterSpec::class.java)
    }

    fun generateEphemeralKeyPair(): EphemeralPairKeyPair {
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"), secureRandom)
        val pair = generator.generateKeyPair()
        val privateKey = pair.private as ECPrivateKey
        val publicKey = pair.public as ECPublicKey
        return EphemeralPairKeyPair(
            privateKey = privateKey,
            publicKeyBase64Url = encodeUncompressedPublicKey(publicKey),
        )
    }

    fun encodeUncompressedPublicKey(publicKey: ECPublicKey): String {
        val point = publicKey.w
        val x = toFixed32UnsignedBytes(point.affineX)
        val y = toFixed32UnsignedBytes(point.affineY)
        val raw = ByteArray(P256_RAW_PUBLIC_KEY_BYTES)
        raw[0] = 0x04
        x.copyInto(raw, 1)
        y.copyInto(raw, 1 + P256_COORD_BYTES)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(raw)
    }

    fun decodeUncompressedPublicKey(
        base64Url: String,
        spec: ECParameterSpec = p256Spec,
    ): ECPublicKey {
        val raw = try {
            Base64.getUrlDecoder().decode(base64Url)
        } catch (error: IllegalArgumentException) {
            throw IllegalArgumentException("Invalid base64url peer public key", error)
        }
        require(raw.size == P256_RAW_PUBLIC_KEY_BYTES && raw[0] == 0x04.toByte()) {
            "Invalid peer ECDH P-256 uncompressed public key"
        }
        val x = BigInteger(1, raw.copyOfRange(1, 1 + P256_COORD_BYTES))
        val y = BigInteger(1, raw.copyOfRange(1 + P256_COORD_BYTES, P256_RAW_PUBLIC_KEY_BYTES))
        val curve = spec.curve
        val field = curve.field as? ECFieldFp
            ?: throw IllegalStateException("Expected prime EC field for P-256")
        val p = field.p
        require(x < p && y < p) { "Peer P-256 public key coordinate out of range" }
        val lhs = y.modPow(BigInteger.valueOf(2), p)
        val rhs = x.modPow(BigInteger.valueOf(3), p)
            .add(curve.a.multiply(x))
            .add(curve.b)
            .mod(p)
        require(lhs == rhs) { "Peer P-256 public key point is not on curve" }
        return KeyFactory.getInstance("EC")
            .generatePublic(ECPublicKeySpec(ECPoint(x, y), spec)) as ECPublicKey
    }

    fun decodePrivateKeyPkcs8(pkcs8Base64Url: String): ECPrivateKey {
        val der = Base64.getUrlDecoder().decode(pkcs8Base64Url)
        return KeyFactory.getInstance("EC")
            .generatePrivate(PKCS8EncodedKeySpec(der)) as ECPrivateKey
    }

    fun deriveSessionKeys(
        ownPrivateKey: ECPrivateKey,
        peerPublicKeyBase64Url: String,
        requestId: String,
        fromDeviceId: String,
        toDeviceId: String,
    ): DerivedPairSessionKeys {
        require(requestId.isNotEmpty() && fromDeviceId.isNotEmpty() && toDeviceId.isNotEmpty()) {
            "Pairing context identifiers must not be empty"
        }
        val peerPublicKey = decodeUncompressedPublicKey(
            peerPublicKeyBase64Url,
            ownPrivateKey.params ?: p256Spec,
        )
        val sharedSecret = computeEcdhSharedSecret(ownPrivateKey, peerPublicKey)
        try {
            val salt = requestId.toByteArray(Charsets.UTF_8)
            val scope = "$fromDeviceId:$toDeviceId"

            val sasBytes = hkdfSha256(
                ikm = sharedSecret,
                salt = salt,
                info = "codexhost-device-pair-sas-v1:$scope".toByteArray(Charsets.UTF_8),
                length = SAS_BYTES,
            )
            val keyBtoA = hkdfSha256(
                ikm = sharedSecret,
                salt = salt,
                info = "codexhost-device-pair-b2a-v1:$scope".toByteArray(Charsets.UTF_8),
                length = AES_KEY_BYTES,
            )
            val keyAtoB = hkdfSha256(
                ikm = sharedSecret,
                salt = salt,
                info = "codexhost-device-pair-a2b-v1:$scope".toByteArray(Charsets.UTF_8),
                length = AES_KEY_BYTES,
            )

            val sasUnsigned =
                ((sasBytes[0].toLong() and 0xFFL) shl 24) or
                    ((sasBytes[1].toLong() and 0xFFL) shl 16) or
                    ((sasBytes[2].toLong() and 0xFFL) shl 8) or
                    (sasBytes[3].toLong() and 0xFFL)
            val sasPadded = String.format(Locale.ROOT, "%06d", (sasUnsigned % SAS_MODULO).toInt())
            val sasCode = "${sasPadded.substring(0, 3)}-${sasPadded.substring(3, 6)}"
            return DerivedPairSessionKeys(sasCode = sasCode, keyBtoA = keyBtoA, keyAtoB = keyAtoB)
        } finally {
            sharedSecret.fill(0)
        }
    }

    fun decryptPeerShareEnvelope(
        key: ByteArray,
        ciphertextBase64Url: String,
        requestId: String,
        fromDeviceId: String,
        toDeviceId: String,
        direction: String = "b2a",
    ): PairPeerSharePayload {
        require(key.size == AES_KEY_BYTES) { "AES-256 key must be 32 bytes" }
        val raw = try {
            Base64.getUrlDecoder().decode(ciphertextBase64Url)
        } catch (error: IllegalArgumentException) {
            throw IllegalArgumentException("Invalid base64url encrypted peer share envelope", error)
        }
        require(raw.size >= AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES) {
            "Encrypted peer share envelope is truncated"
        }
        val iv = raw.copyOfRange(0, AES_GCM_IV_BYTES)
        val ciphertextAndTag = raw.copyOfRange(AES_GCM_IV_BYTES, raw.size)
        val aad = buildEnvelopeAad(requestId, fromDeviceId, toDeviceId, direction)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(AES_GCM_TAG_BITS, iv))
        cipher.updateAAD(aad)
        val plaintext = cipher.doFinal(ciphertextAndTag)
        val payload = AccountJson.decodeFromString<PairPeerSharePayload>(plaintext.toString(Charsets.UTF_8))
        require(payload.v == 1) { "Unsupported peer share payload version: ${payload.v}" }
        require(payload.origin.isNotBlank() && payload.token.isNotBlank() && payload.name.isNotBlank()) {
            "Incomplete peer share payload"
        }
        return payload
    }

    fun encryptPeerShareEnvelope(
        key: ByteArray,
        payload: PairPeerSharePayload,
        requestId: String,
        fromDeviceId: String,
        toDeviceId: String,
        direction: String = "b2a",
        iv: ByteArray? = null,
    ): String {
        require(key.size == AES_KEY_BYTES) { "AES-256 key must be 32 bytes" }
        val nonce = if (iv != null) {
            require(iv.size == AES_GCM_IV_BYTES) { "AES-GCM IV must be 12 bytes" }
            iv.copyOf()
        } else {
            ByteArray(AES_GCM_IV_BYTES).also(secureRandom::nextBytes)
        }
        val aad = buildEnvelopeAad(requestId, fromDeviceId, toDeviceId, direction)
        val plaintext = AccountJson.encodeToString(PairPeerSharePayload.serializer(), payload)
            .toByteArray(Charsets.UTF_8)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(AES_GCM_TAG_BITS, nonce))
        cipher.updateAAD(aad)
        val ciphertextAndTag = cipher.doFinal(plaintext)

        val combined = ByteArray(nonce.size + ciphertextAndTag.size)
        nonce.copyInto(combined, 0)
        ciphertextAndTag.copyInto(combined, nonce.size)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(combined)
    }

    internal fun toFixed32UnsignedBytes(value: BigInteger): ByteArray {
        require(value.signum() >= 0) { "Negative P-256 coordinate" }
        return normalizeFixed32Bytes(value.toByteArray())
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
        else -> throw IllegalArgumentException("Unexpected 32-byte coordinate length: ${raw.size}")
    }

    internal fun hkdfSha256(
        ikm: ByteArray,
        salt: ByteArray,
        info: ByteArray,
        length: Int,
    ): ByteArray {
        require(length in 1..(255 * 32)) { "Invalid HKDF output length: $length" }
        val effectiveSalt = if (salt.isEmpty()) ByteArray(32) else salt
        val prk = hmacSha256(effectiveSalt, ikm)
        val hashLen = 32
        val blocks = (length + hashLen - 1) / hashLen
        val okm = ByteArray(blocks * hashLen)
        var previous = ByteArray(0)
        try {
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
        } finally {
            prk.fill(0)
            previous.fill(0)
            okm.fill(0)
        }
    }

    private fun computeEcdhSharedSecret(
        ownPrivateKey: ECPrivateKey,
        peerPublicKey: ECPublicKey,
    ): ByteArray {
        val agreement = KeyAgreement.getInstance("ECDH")
        agreement.init(ownPrivateKey)
        agreement.doPhase(peerPublicKey, true)
        return normalizeFixed32Bytes(agreement.generateSecret())
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun buildEnvelopeAad(
        requestId: String,
        fromDeviceId: String,
        toDeviceId: String,
        direction: String,
    ): ByteArray = "$requestId:$fromDeviceId:$toDeviceId:$direction".toByteArray(Charsets.UTF_8)
}

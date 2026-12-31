package ai.bytepioneer.codexhost.android.core

import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64

/**
 * Pure-Kotlin RFC 8032 Ed25519 signature verifier.
 *
 * Works identically on Android API 26–35 (where JCA Ed25519 is unavailable before API 33)
 * and JVM unit tests with zero external cryptographic dependencies.
 */
internal object Ed25519Verifier {
    private const val PUBLIC_KEY_BYTES = 32
    private const val SIGNATURE_BYTES = 64
    private val PUBLIC_KEY_BASE64URL_PATTERN = Regex("^[A-Za-z0-9_-]{43}$")
    private val SIGNATURE_BASE64URL_PATTERN = Regex("^[A-Za-z0-9_-]{86}$")

    // Field prime p = 2^255 - 19
    private val P: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))

    // Subgroup order L = 2^252 + 27742317777372353535851937790883648493
    private val L: BigInteger = BigInteger.ONE.shiftLeft(252)
        .add(BigInteger("27742317777372353535851937790883648493"))

    // Curve parameter d = -121665 / 121666 mod p
    private val D: BigInteger = BigInteger.valueOf(-121665)
        .multiply(BigInteger.valueOf(121666).modInverse(P))
        .mod(P)

    private val TWO_D: BigInteger = D.shiftLeft(1).mod(P)

    // (p - 5) / 8 for square root recovery
    private val P_MINUS_5_DIV_8: BigInteger = P.subtract(BigInteger.valueOf(5)).shiftRight(3)

    // sqrt(-1) = 2^((p - 1) / 4) mod p
    private val SQRT_M1: BigInteger = BigInteger.valueOf(2).modPow(
        P.subtract(BigInteger.ONE).shiftRight(2),
        P,
    )

    private val BASE_POINT: ExtendedPoint by lazy {
        val by = BigInteger.valueOf(4).multiply(BigInteger.valueOf(5).modInverse(P)).mod(P)
        val bx = recoverX(by, xSign = 0)
            ?: throw IllegalStateException("Failed to initialize Ed25519 base point")
        ExtendedPoint(bx, by, BigInteger.ONE, bx.multiply(by).mod(P))
    }

    private val IDENTITY = ExtendedPoint(
        x = BigInteger.ZERO,
        y = BigInteger.ONE,
        z = BigInteger.ONE,
        t = BigInteger.ZERO,
    )

    private data class ExtendedPoint(
        val x: BigInteger,
        val y: BigInteger,
        val z: BigInteger,
        val t: BigInteger,
    )

    fun isValidPublicKey(base64Url: String?): Boolean {
        val trimmed = base64Url?.trim() ?: return false
        if (!PUBLIC_KEY_BASE64URL_PATTERN.matches(trimmed)) return false
        val decoded = runCatching { Base64.getUrlDecoder().decode(trimmed) }.getOrNull() ?: return false
        return decoded.size == PUBLIC_KEY_BYTES
    }

    fun isValidSignature(base64Url: String?): Boolean {
        val trimmed = base64Url?.trim() ?: return false
        if (!SIGNATURE_BASE64URL_PATTERN.matches(trimmed)) return false
        val decoded = runCatching { Base64.getUrlDecoder().decode(trimmed) }.getOrNull() ?: return false
        return decoded.size == SIGNATURE_BYTES
    }

    fun verifyBase64Url(
        publicKeyBase64Url: String,
        signatureBase64Url: String,
        message: ByteArray,
    ): Boolean {
        if (!PUBLIC_KEY_BASE64URL_PATTERN.matches(publicKeyBase64Url) ||
            !SIGNATURE_BASE64URL_PATTERN.matches(signatureBase64Url)
        ) {
            return false
        }
        val pubBytes = runCatching { Base64.getUrlDecoder().decode(publicKeyBase64Url) }.getOrNull()
            ?: return false
        val sigBytes = runCatching { Base64.getUrlDecoder().decode(signatureBase64Url) }.getOrNull()
            ?: return false
        return verify(pubBytes, sigBytes, message)
    }

    fun verify(
        publicKeyBytes: ByteArray,
        signatureBytes: ByteArray,
        message: ByteArray,
    ): Boolean {
        if (publicKeyBytes.size != PUBLIC_KEY_BYTES || signatureBytes.size != SIGNATURE_BYTES) {
            return false
        }
        val rBytes = signatureBytes.copyOfRange(0, 32)
        val sBytes = signatureBytes.copyOfRange(32, 64)
        val s = decodeLittleEndianUnsigned(sBytes)
        if (s >= L) return false

        val aPoint = decodePoint(publicKeyBytes) ?: return false
        val rPoint = decodePoint(rBytes) ?: return false

        val digest = MessageDigest.getInstance("SHA-512").apply {
            update(rBytes)
            update(publicKeyBytes)
            update(message)
        }.digest()
        val k = decodeLittleEndianUnsigned(digest).mod(L)

        val lhs = scalarMul(BASE_POINT, s)
        val rhs = add(rPoint, scalarMul(aPoint, k))
        return equalsPoint(lhs, rhs)
    }

    private fun decodePoint(encoded: ByteArray): ExtendedPoint? {
        if (encoded.size != 32) return null
        val xSign = (encoded[31].toInt() ushr 7) and 1
        val yBytes = encoded.copyOf()
        yBytes[31] = (yBytes[31].toInt() and 0x7F).toByte()
        val y = decodeLittleEndianUnsigned(yBytes)
        if (y >= P) return null
        val x = recoverX(y, xSign) ?: return null
        return ExtendedPoint(x, y, BigInteger.ONE, x.multiply(y).mod(P))
    }

    private fun recoverX(y: BigInteger, xSign: Int): BigInteger? {
        val y2 = y.multiply(y).mod(P)
        val u = y2.subtract(BigInteger.ONE).mod(P)
        val v = D.multiply(y2).add(BigInteger.ONE).mod(P)

        val v3 = v.multiply(v).mod(P).multiply(v).mod(P)
        val v7 = v3.multiply(v3).mod(P).multiply(v).mod(P)
        var x = u.multiply(v3).mod(P)
            .multiply(u.multiply(v7).mod(P).modPow(P_MINUS_5_DIV_8, P))
            .mod(P)

        val check = v.multiply(x).mod(P).multiply(x).mod(P)
        if (check != u) {
            if (check == P.subtract(u).mod(P)) {
                x = x.multiply(SQRT_M1).mod(P)
            } else {
                return null
            }
        }
        if (x == BigInteger.ZERO && xSign == 1) return null
        val xBit = if (x.testBit(0)) 1 else 0
        if (xBit != xSign) {
            x = P.subtract(x).mod(P)
        }
        return x
    }

    /** Complete unified twisted Edwards point addition for a = -1 (RFC 8032 §5.1.4). */
    private fun add(p1: ExtendedPoint, p2: ExtendedPoint): ExtendedPoint {
        val a = p1.y.subtract(p1.x).multiply(p2.y.subtract(p2.x)).mod(P)
        val b = p1.y.add(p1.x).multiply(p2.y.add(p2.x)).mod(P)
        val c = p1.t.multiply(TWO_D).mod(P).multiply(p2.t).mod(P)
        val d = p1.z.shiftLeft(1).multiply(p2.z).mod(P)
        val e = b.subtract(a).mod(P)
        val f = d.subtract(c).mod(P)
        val g = d.add(c).mod(P)
        val h = b.add(a).mod(P)
        val x3 = e.multiply(f).mod(P)
        val y3 = g.multiply(h).mod(P)
        val t3 = e.multiply(h).mod(P)
        val z3 = f.multiply(g).mod(P)
        return ExtendedPoint(x3, y3, z3, t3)
    }

    private fun scalarMul(point: ExtendedPoint, scalar: BigInteger): ExtendedPoint {
        var acc = IDENTITY
        for (bit in scalar.bitLength() - 1 downTo 0) {
            acc = add(acc, acc)
            if (scalar.testBit(bit)) {
                acc = add(acc, point)
            }
        }
        return acc
    }

    private fun equalsPoint(p1: ExtendedPoint, p2: ExtendedPoint): Boolean {
        val xEq = p1.x.multiply(p2.z).mod(P) == p2.x.multiply(p1.z).mod(P)
        val yEq = p1.y.multiply(p2.z).mod(P) == p2.y.multiply(p1.z).mod(P)
        return xEq && yEq
    }

    private fun decodeLittleEndianUnsigned(bytes: ByteArray): BigInteger {
        val reversed = ByteArray(bytes.size)
        for (i in bytes.indices) {
            reversed[i] = bytes[bytes.size - 1 - i]
        }
        return BigInteger(1, reversed)
    }
}

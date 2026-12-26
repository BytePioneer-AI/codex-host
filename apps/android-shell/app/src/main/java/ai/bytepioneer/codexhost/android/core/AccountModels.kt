package ai.bytepioneer.codexhost.android.core

import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

internal const val DEFAULT_ACCOUNT_SERVICE_URL = "https://account.chost.dev"
internal const val DEFAULT_ACCOUNT_MANAGE_URL = "https://chost.dev/account"

internal val AccountJson = Json {
    ignoreUnknownKeys = true
}

@Serializable
internal data class AccountUser(
    val id: String,
    val displayName: String,
    val email: String? = null,
    val avatarUrl: String? = null,
    val tier: String? = null,
    val providers: List<String> = emptyList(),
) {
    val badgeInitial: String
        get() {
            val source = displayName.trim().ifEmpty { email?.trim().orEmpty() }
            val firstChar = source.firstOrNull { !it.isWhitespace() } ?: return "?"
            return firstChar.toString().uppercase(Locale.ROOT)
        }
}

@Serializable
internal data class AccountSession(
    val accessToken: String,
    val refreshToken: String,
    val user: AccountUser,
) {
    override fun toString(): String =
        "AccountSession(userId=${user.id}, displayName=${user.displayName}, hasAccessToken=${accessToken.isNotEmpty()}, hasRefreshToken=${refreshToken.isNotEmpty()})"
}

@Serializable
internal data class DeviceLoginStart(
    val deviceCode: String,
    val userCode: String,
    val verificationUri: String,
    val verificationUriComplete: String,
    val expiresIn: Long,
    val interval: Long = 5L,
)

@Serializable
internal data class DeviceLoginPollResponse(
    val status: String,
    val accessToken: String? = null,
    val refreshToken: String? = null,
    val user: AccountUser? = null,
)

@Serializable
internal data class AuthRefreshResponse(
    val accessToken: String,
    val refreshToken: String,
    val user: AccountUser? = null,
)

@Serializable
internal data class ConnectTicketResponse(
    val ticket: String,
    val expiresAt: Long = 0L,
    val targetDeviceId: String = "",
)

/**
 * Pure directory entry from `GET /v1/devices`.
 *
 * Intentionally omits any cloud `online` field: reachability is verified on tap by knocking
 * the advertised `relayUrl`+`relayHostId` or `directOrigin` directly.
 */
@Serializable
internal data class AccountDevice(
    val deviceId: String,
    val name: String,
    val platform: String,
    val appVersion: String? = null,
    val relayHostId: String? = null,
    val relayUrl: String? = null,
    val relayPin: String? = null,
    val directOrigin: String? = null,
    val hostPublicKey: String? = null,
    val shareable: Boolean = true,
    val shareFingerprint: String? = null,
    val reachability: String? = null,
    val lastSeenAt: Long = 0L,
) {
    val normalizedPlatform: String
        get() = when (platform.trim().lowercase(Locale.ROOT)) {
            "darwin", "macos", "osx" -> "macOS"
            "win32", "windows", "win" -> "Windows"
            "linux" -> "Linux"
            "android" -> "Android"
            "ios" -> "iOS"
            else -> platform.trim().replaceFirstChar {
                if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString()
            }.ifEmpty { "Unknown" }
        }

    val lastSeenAtMillis: Long
        get() = normalizeEpochMillis(lastSeenAt)

    val normalizedRelayUrl: String?
        get() = relayUrl?.let(::normalizePairRelayUrl)

    val normalizedRelayHostId: String?
        get() = relayHostId?.trim()?.takeIf { RELAY_HOST_ID_PATTERN.matches(it) }

    val normalizedRelayPin: String?
        get() = relayPin?.trim()?.takeIf { it.isNotEmpty() }

    val normalizedDirectOrigin: String?
        get() = directOrigin?.trim()?.takeIf { it.isNotEmpty() }?.let { Origin.parse(it)?.address }

    val normalizedHostPublicKey: String?
        get() = hostPublicKey?.trim()?.takeIf { Ed25519Verifier.isValidPublicKey(it) }

    val hasRelayEntry: Boolean
        get() = normalizedRelayUrl != null && normalizedRelayHostId != null

    val hasDirectOriginEntry: Boolean
        get() = normalizedDirectOrigin != null

    val hasConnectEntry: Boolean
        get() = hasRelayEntry || hasDirectOriginEntry

    val hasValidHostPublicKey: Boolean
        get() = normalizedHostPublicKey != null

    val isDirectConnectReady: Boolean
        get() = shareable && hasConnectEntry && hasValidHostPublicKey

    companion object {
        private val RELAY_HOST_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,128}$")
    }
}

@Serializable
internal data class AccountDevicesResponse(
    val devices: List<AccountDevice> = emptyList(),
)

@Serializable
internal data class PairPeerRelayV2(
    val relayUrl: String,
    val hostId: String,
    val pin: String? = null,
    val trustDomain: String? = null,
)

@Serializable
internal data class PairPeerSharePayload(
    val v: Int,
    val origin: String,
    val token: String,
    val name: String,
    val relayV2: PairPeerRelayV2? = null,
) {
    override fun toString(): String =
        "PairPeerSharePayload(v=$v, origin=$origin, name=$name, hasRelayV2=${relayV2 != null})"

    fun toHostProfileAndToken(
        existingProfile: HostProfile? = null,
        accountDeviceId: String? = null,
        accountUserId: String? = null,
        shareFingerprint: String? = null,
        nowMillis: Long = System.currentTimeMillis(),
    ): Pair<HostProfile, String> {
        require(v == 1) { "Unsupported peer share payload version: $v" }
        val parsedOrigin = Origin.parse(origin.trim())
            ?: throw IllegalArgumentException("Invalid peer share origin")
        val cleanToken = token.trim()
        require(isToken(cleanToken)) { "Invalid peer share token" }

        val cleanPayloadName = name.trim().take(80)
        val resolvedName = when {
            existingProfile != null &&
                existingProfile.name.isNotBlank() &&
                !HostProfile.isDefaultRelayV2DisplayName(existingProfile.name) -> existingProfile.name
            cleanPayloadName.isNotEmpty() -> cleanPayloadName
            else -> parsedOrigin.socketHost
        }

        val resolvedRelayV2 = relayV2?.let { raw ->
            val normalizedRelayUrl = normalizePairRelayUrl(raw.relayUrl)
                ?: throw IllegalArgumentException("Invalid peer share relayUrl")
            val cleanHostId = raw.hostId.trim()
            require(cleanHostId.isNotEmpty() && cleanHostId.length <= 128) {
                "Invalid peer share relay hostId"
            }
            val cleanPin = raw.pin?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanPin != null) {
                require(SpkiPinVerifier.isValidPin(cleanPin)) {
                    "Invalid peer share SPKI pin"
                }
            }
            val cleanTrustDomain = raw.trustDomain?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanTrustDomain != null) {
                require(cleanTrustDomain == "official" || cleanTrustDomain == "self-hosted") {
                    "Invalid peer share trustDomain: $cleanTrustDomain"
                }
            }
            val existingEntryPath = existingProfile?.relayV2?.entryPath ?: "/"
            RelayV2Profile(
                relayUrl = normalizedRelayUrl,
                hostId = cleanHostId,
                entryPath = existingEntryPath,
                pin = cleanPin,
                trustDomain = cleanTrustDomain,
            )
        }

        val resolvedFingerprint = shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
            ?: computeShareFingerprint(parsedOrigin.address, cleanToken)
        val resolvedAccountDeviceId = accountDeviceId?.trim()?.takeIf { it.isNotEmpty() }
            ?: existingProfile?.accountDeviceId
        val resolvedAccountUserId = accountUserId?.trim()?.takeIf { it.isNotEmpty() }
            ?: existingProfile?.accountUserId

        val profile = HostProfile(
            id = existingProfile?.id ?: UUID.randomUUID().toString(),
            name = resolvedName,
            origin = parsedOrigin.address,
            lastOpenedAtMillis = existingProfile?.lastOpenedAtMillis ?: nowMillis,
            relayV2 = resolvedRelayV2,
            accountDeviceId = resolvedAccountDeviceId,
            accountUserId = resolvedAccountUserId,
            shareFingerprint = resolvedFingerprint,
        )
        return profile to cleanToken
    }
}

/** Matches desktop `computeShareFingerprint`: first 16 lowercase hex chars of SHA-256("${origin}\0${token}"). */
internal fun computeShareFingerprint(origin: String, token: String): String {
    val digest = MessageDigest.getInstance("SHA-256")
        .digest("$origin\u0000$token".toByteArray(Charsets.UTF_8))
    val hex = StringBuilder(16)
    for (i in 0 until 8) {
        val b = digest[i].toInt() and 0xFF
        hex.append(HEX_CHARS[b ushr 4])
        hex.append(HEX_CHARS[b and 0x0F])
    }
    return hex.toString()
}

internal fun formatAndroidClientName(manufacturer: String?, model: String?): String {
    val mfg = manufacturer?.trim().orEmpty()
    val mdl = model?.trim().orEmpty()
    return when {
        mfg.isEmpty() && mdl.isEmpty() -> "CodexHost Android"
        mfg.isEmpty() -> mdl
        mdl.isEmpty() -> mfg
        mdl.startsWith(mfg, ignoreCase = true) -> mdl
        else -> "$mfg $mdl"
    }
}

internal fun normalizeEpochMillis(raw: Long): Long =
    if (raw in 1L until 10_000_000_000L) raw * 1000L else raw

internal fun normalizePairRelayUrl(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed.length > 1024 || trimmed.any { it.isWhitespace() || it.isISOControl() }) {
        return null
    }
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
    if (uri.rawQuery != null || uri.rawFragment != null) return null
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    val normalizedScheme = when (scheme) {
        "https", "wss" -> "https"
        "http", "ws" -> "http"
        else -> return null
    }
    val httpUri = if (scheme == normalizedScheme) {
        uri
    } else {
        runCatching { URI("$normalizedScheme:${uri.rawSchemeSpecificPart}") }.getOrNull() ?: return null
    }
    val relayOrigin = Origin.parseUri(httpUri) ?: return null
    val rawPath = uri.rawPath.orEmpty()
    if (rawPath.any { it.isISOControl() || it == '\\' }) return null
    val safePath = when {
        rawPath.isEmpty() || rawPath == "/" -> ""
        rawPath.startsWith('/') -> rawPath.trimEnd('/')
        else -> "/${rawPath.trimEnd('/')}"
    }
    return "${relayOrigin.address}$safePath"
}

private const val HEX_CHARS = "0123456789abcdef"

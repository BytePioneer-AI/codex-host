package ai.bytepioneer.codexhost.android.core

import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

internal const val DEFAULT_ACCOUNT_SERVICE_URL = "https://account.chost.dev"
internal const val DEFAULT_RELAY_V2_URL = "https://ws.chost.dev"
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
    val relayToken: String? = null,
    val user: AccountUser,
) {
    override fun toString(): String =
        "AccountSession(userId=${user.id}, displayName=${user.displayName}, hasAccessToken=${accessToken.isNotEmpty()}, hasRefreshToken=${refreshToken.isNotEmpty()}, hasRelayToken=${!relayToken.isNullOrEmpty()})"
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
    val relayToken: String? = null,
    val user: AccountUser? = null,
)

@Serializable
internal data class AuthRefreshResponse(
    val accessToken: String,
    val refreshToken: String,
    val relayToken: String? = null,
    val user: AccountUser? = null,
)

@Serializable
internal data class RelayTokenResponse(
    val relayToken: String,
    val expiresAt: Long? = null,
)

@Serializable
internal data class RelayOnlineHost(
    val hostId: String,
    val deviceId: String? = null,
    val name: String? = null,
    val platform: String? = null,
    val appVersion: String? = null,
    val primaryRelayUrl: String? = null,
    val shareFingerprint: String? = null,
    val shareable: Boolean = true,
    val supportsAccountPair: Boolean = false,
    val online: Boolean = true,
    val connectedAt: Long = 0L,
)

@Serializable
internal data class RelayAccountHostsResponse(
    val hosts: List<RelayOnlineHost> = emptyList(),
)

@Serializable
internal data class RelayAccountPairResponse(
    val ok: Boolean = false,
    val error: String? = null,
    val code: String? = null,
    val toDeviceId: String? = null,
    val toPublicKey: String? = null,
    val bToACiphertext: String? = null,
)

@Serializable
internal data class AccountDevice(
    val deviceId: String,
    val name: String,
    val platform: String,
    val appVersion: String? = null,
    val relayHostId: String? = null,
    val relayUrl: String? = null,
    val supportsAccountPair: Boolean = false,
    val supportsSignalPair: Boolean = false,
    val shareable: Boolean = false,
    val shareFingerprint: String? = null,
    val reachability: String? = null,
    val online: Boolean = false,
    val signalManaged: Boolean = false,
    val signalOnline: Boolean = false,
    val transportKinds: List<String> = emptyList(),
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

    val isRemoteRelay: Boolean
        get() = reachability.equals("global", ignoreCase = true) ||
            reachability.equals("tailscale", ignoreCase = true) ||
            !relayHostId.isNullOrBlank()

    val isLanReachable: Boolean
        get() = reachability.equals("lan", ignoreCase = true)
}

@Serializable
internal data class AccountDevicesResponse(
    val devices: List<AccountDevice> = emptyList(),
)

internal fun mergeRelayOnlineHostsWithDirectory(
    directoryDevices: List<AccountDevice>,
    relayHosts: List<RelayOnlineHost>?,
    defaultRelayBaseUrl: String = DEFAULT_RELAY_V2_URL,
): List<AccountDevice> {
    if (relayHosts == null) return directoryDevices
    val normalizedDefaultRelay = defaultRelayBaseUrl.trimEnd('/')
    val merged = directoryDevices.toMutableList()
    val matchedIndices = HashSet<Int>()

    for (host in relayHosts) {
        val hostId = host.hostId.trim()
        if (hostId.isEmpty()) continue
        val hostDeviceId = host.deviceId?.trim()?.takeIf { it.isNotEmpty() }
        val hostRelayUrl = host.primaryRelayUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
            ?: normalizedDefaultRelay

        val matchIdx = merged.indices.firstOrNull { idx ->
            if (matchedIndices.contains(idx)) return@firstOrNull false
            val existing = merged[idx]
            if (hostDeviceId != null && existing.deviceId == hostDeviceId) return@firstOrNull true
            !existing.relayHostId.isNullOrBlank() && existing.relayHostId.trim().equals(hostId, ignoreCase = true)
        } ?: -1

        if (matchIdx >= 0) {
            matchedIndices.add(matchIdx)
            val existing = merged[matchIdx]
            merged[matchIdx] = existing.copy(
                name = host.name?.trim()?.takeIf { it.isNotEmpty() } ?: existing.name,
                platform = host.platform?.trim()?.takeIf { it.isNotEmpty() } ?: existing.platform,
                appVersion = host.appVersion?.trim()?.takeIf { it.isNotEmpty() } ?: existing.appVersion,
                relayHostId = hostId,
                relayUrl = hostRelayUrl,
                supportsAccountPair = host.supportsAccountPair,
                shareable = host.shareable,
                shareFingerprint = host.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
                    ?: existing.shareFingerprint,
                reachability = "global",
                online = true,
                lastSeenAt = maxOf(existing.lastSeenAt, host.connectedAt),
            )
        } else {
            val synthId = hostDeviceId ?: hostId
            merged.add(
                AccountDevice(
                    deviceId = synthId,
                    name = host.name?.trim()?.takeIf { it.isNotEmpty() } ?: hostId.take(12),
                    platform = host.platform?.trim()?.takeIf { it.isNotEmpty() } ?: "unknown",
                    appVersion = host.appVersion?.trim()?.takeIf { it.isNotEmpty() },
                    relayHostId = hostId,
                    relayUrl = hostRelayUrl,
                    supportsAccountPair = host.supportsAccountPair,
                    shareable = host.shareable,
                    shareFingerprint = host.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() },
                    reachability = "global",
                    online = true,
                    lastSeenAt = if (host.connectedAt > 0L) host.connectedAt else System.currentTimeMillis(),
                ),
            )
        }
    }

    return merged
}

@Serializable
internal data class PairRequestRecord(
    val id: String? = null,
    val requestId: String? = null,
    val fromDeviceId: String? = null,
    val toDeviceId: String? = null,
    val status: String,
    val initiatorPubKey: String? = null,
    val responderPubKey: String? = null,
    val responderCiphertext: String? = null,
    val expiresAt: Long? = null,
) {
    val resolvedId: String
        get() = requestId?.takeIf { it.isNotBlank() } ?: id.orEmpty()

    val expiresAtMillis: Long?
        get() = expiresAt?.let(::normalizeEpochMillis)
}

@Serializable
internal data class PairRequestEnvelope(
    val request: PairRequestRecord? = null,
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
            val existingEntryPath = existingProfile?.relayV2?.entryPath ?: "/"
            RelayV2Profile(
                relayUrl = normalizedRelayUrl,
                hostId = cleanHostId,
                entryPath = existingEntryPath,
                pin = cleanPin,
            )
        }

        val resolvedFingerprint = shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
            ?: computeShareFingerprint(parsedOrigin.address, cleanToken)
        val resolvedAccountDeviceId = accountDeviceId?.trim()?.takeIf { it.isNotEmpty() }
            ?: existingProfile?.accountDeviceId

        val profile = HostProfile(
            id = existingProfile?.id ?: UUID.randomUUID().toString(),
            name = resolvedName,
            origin = parsedOrigin.address,
            lastOpenedAtMillis = existingProfile?.lastOpenedAtMillis ?: nowMillis,
            relayV2 = resolvedRelayV2,
            accountDeviceId = resolvedAccountDeviceId,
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

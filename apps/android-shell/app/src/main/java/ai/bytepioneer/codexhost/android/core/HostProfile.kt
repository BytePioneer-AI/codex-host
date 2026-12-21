package ai.bytepioneer.codexhost.android.core

import java.net.URLEncoder
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable
internal data class RelayV2Profile(
    val relayUrl: String,
    val hostId: String,
    val entryPath: String = "/",
    val pin: String? = null,
) {
    fun buildUrl(
        entryOrigin: Origin,
        key: String? = null,
        name: String? = null,
        session: String? = null,
        room: String? = null,
        notificationClick: String? = null,
    ): String {
        val normalizedPath = normalizeRelayEntryPath(entryPath)
        val urlBuilder = entryOrigin.url.newBuilder().encodedPath(normalizedPath)
        if (!room.isNullOrBlank()) urlBuilder.addQueryParameter("room", room)
        else if (!session.isNullOrBlank()) urlBuilder.addQueryParameter("session", session)
        if (!notificationClick.isNullOrBlank()) {
            urlBuilder.addQueryParameter("notificationClick", notificationClick)
        }
        val params = buildList {
            add("v=2")
            add("relay=${encodeFragmentValue(relayUrl)}")
            add("host=${encodeFragmentValue(hostId)}")
            if (!key.isNullOrEmpty()) add("key=${encodeFragmentValue(key)}")
            if (!pin.isNullOrEmpty()) add("pin=${encodeFragmentValue(pin)}")
            val cleanName = name?.trim().orEmpty()
            if (cleanName.isNotEmpty()) add("name=${encodeFragmentValue(cleanName)}")
        }.joinToString("&")
        return "${urlBuilder.build()}#$params"
    }
}

@Serializable
internal data class HostProfile(
    val id: String,
    val name: String,
    val origin: String,
    val lastOpenedAtMillis: Long? = null,
    val relayV2: RelayV2Profile? = null,
) {
    val isRelayV2: Boolean get() = relayV2 != null

    val displayAddress: String
        get() {
            val v2 = relayV2 ?: return origin
            val parsedRelay = Origin.parse(v2.relayUrl)
            val labelHost = if (parsedRelay != null && parsedRelay.url.host == OFFICIAL_RELAY_V2_HOST) {
                Origin.parse(origin)?.socketHost ?: OFFICIAL_WEB_ENTRY_HOST
            } else {
                parsedRelay?.socketHost ?: v2.relayUrl
            }
            val shortHostId = if (v2.hostId.length > 8) "${v2.hostId.take(8)}…" else v2.hostId
            return "$labelHost · $shortHostId"
        }

    fun matches(link: PairingLink): Boolean {
        val linkV2 = link.relayV2
        if (linkV2 == null) {
            return relayV2 == null && origin == link.origin.address
        }
        val currentV2 = relayV2 ?: return false
        return origin == link.origin.address &&
            currentV2.relayUrl == linkV2.relayUrl &&
            currentV2.hostId == linkV2.hostId
    }

    fun withUpdatedLink(link: PairingLink): HostProfile =
        if (link.relayV2 != null) copy(relayV2 = link.relayV2) else this
}

@Serializable
internal class StoredHost(val profile: HostProfile, val token: String?) {
    fun serialize(): String = Json.encodeToString(this)

    companion object {
        fun deserialize(text: String): StoredHost = Json.decodeFromString(text)
    }
}

internal fun normalizeRelayEntryPath(rawPath: String?): String {
    val trimmed = rawPath?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed == "/") return "/"
    val withLeading = if (trimmed.startsWith('/')) trimmed else "/$trimmed"
    val stripped = withLeading.trimEnd('/')
    return if (stripped.isEmpty()) "/" else "$stripped/"
}

private const val OFFICIAL_RELAY_V2_HOST = "ws.chost.dev"
private const val OFFICIAL_WEB_ENTRY_HOST = "app.chost.dev"

private fun encodeFragmentValue(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

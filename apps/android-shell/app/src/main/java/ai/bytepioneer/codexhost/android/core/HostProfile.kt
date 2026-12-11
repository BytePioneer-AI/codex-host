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
    fun buildUrl(entryOrigin: Origin, key: String? = null, name: String? = null): String {
        val normalizedPath = normalizeRelayEntryPath(entryPath)
        val params = buildList {
            add("v=2")
            add("relay=${encodeFragmentValue(relayUrl)}")
            add("host=${encodeFragmentValue(hostId)}")
            if (!key.isNullOrEmpty()) add("key=${encodeFragmentValue(key)}")
            if (!pin.isNullOrEmpty()) add("pin=${encodeFragmentValue(pin)}")
            val cleanName = name?.trim().orEmpty()
            if (cleanName.isNotEmpty()) add("name=${encodeFragmentValue(cleanName)}")
        }.joinToString("&")
        return "${entryOrigin.address}$normalizedPath#$params"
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
            val relayHost = Origin.parse(v2.relayUrl)?.socketHost ?: v2.relayUrl
            val shortHostId = if (v2.hostId.length > 8) "${v2.hostId.take(8)}…" else v2.hostId
            return "$relayHost · $shortHostId"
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

private fun encodeFragmentValue(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

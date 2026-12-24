package ai.bytepioneer.codexhost.android.core

import java.net.URLEncoder
import java.util.Locale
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
            val parsedRelay = Origin.parse(v2.relayUrl)
            val labelHost = if (parsedRelay != null && isOfficialRelayHost(parsedRelay.url.host)) {
                Origin.parse(origin)?.socketHost ?: OFFICIAL_WEB_ENTRY_HOST
            } else {
                parsedRelay?.socketHost ?: v2.relayUrl
            }
            val shortHostId = if (v2.hostId.length > 8) "${v2.hostId.take(8)}…" else v2.hostId
            return "$labelHost · $shortHostId"
        }

    fun isUnpinnedOfficialRelayV2(): Boolean {
        val v2 = relayV2 ?: return false
        return isUnpinnedOfficialRelayV2(Origin.parse(origin), v2)
    }

    fun matches(link: PairingLink): Boolean {
        val linkV2 = link.relayV2
        if (linkV2 == null) {
            return relayV2 == null && origin == link.origin.address
        }
        val currentV2 = relayV2 ?: return false
        if (origin != link.origin.address || currentV2.hostId != linkV2.hostId) {
            return false
        }
        if (isUnpinnedOfficialRelayV2() && isUnpinnedOfficialRelayV2(link.origin, linkV2)) {
            return true
        }
        val pinsCompatible = currentV2.pin == linkV2.pin ||
            (!currentV2.pin.isNullOrBlank() && !linkV2.pin.isNullOrBlank())
        return currentV2.relayUrl == linkV2.relayUrl && pinsCompatible
    }

    fun withUpdatedLink(link: PairingLink): HostProfile =
        if (link.relayV2 != null) copy(relayV2 = link.relayV2) else this

    companion object {
        fun isOfficialRelayHost(host: String): Boolean {
            val lower = host.lowercase(Locale.ROOT)
            return lower == OFFICIAL_RELAY_V2_HOST || lower.endsWith(OFFICIAL_RELAY_DIRECTORY_SUFFIX)
        }

        fun isUnpinnedOfficialRelayV2(entryOrigin: Origin?, profile: RelayV2Profile): Boolean {
            if (entryOrigin?.address != OFFICIAL_WEB_ENTRY_ORIGIN) return false
            if (!profile.pin.isNullOrBlank()) return false
            val relayOrigin = Origin.parse(profile.relayUrl) ?: return false
            return relayOrigin.secure && isOfficialRelayHost(relayOrigin.url.host)
        }

        fun isDefaultRelayV2DisplayName(name: String): Boolean =
            name.startsWith("$OFFICIAL_WEB_ENTRY_HOST · ")

        fun deduplicateOfficialStoredHosts(items: List<StoredHost>): List<StoredHost> {
            val result = items.toMutableList()
            val groups = LinkedHashMap<Pair<String, String>, MutableList<Int>>()
            for (i in result.indices) {
                val profile = result[i].profile
                val v2 = profile.relayV2
                if (v2 != null && profile.isUnpinnedOfficialRelayV2()) {
                    groups.getOrPut(profile.origin to v2.hostId) { mutableListOf() }.add(i)
                }
            }
            if (groups.values.none { it.size > 1 }) return items

            val dropIndices = HashSet<Int>()
            for (indices in groups.values) {
                if (indices.size <= 1) continue
                val candidates = indices.map { result[it] }
                val winner = candidates.maxWith(
                    Comparator { lhs, rhs ->
                        val lhsToken = !lhs.token.isNullOrEmpty()
                        val rhsToken = !rhs.token.isNullOrEmpty()
                        if (lhsToken != rhsToken) return@Comparator if (lhsToken) 1 else -1

                        val lTime = lhs.profile.lastOpenedAtMillis ?: Long.MIN_VALUE
                        val rTime = rhs.profile.lastOpenedAtMillis ?: Long.MIN_VALUE
                        if (lTime != rTime) return@Comparator lTime.compareTo(rTime)

                        val lhsDefault = isDefaultRelayV2DisplayName(lhs.profile.name)
                        val rhsDefault = isDefaultRelayV2DisplayName(rhs.profile.name)
                        if (lhsDefault != rhsDefault) return@Comparator if (lhsDefault) -1 else 1
                        0
                    },
                )

                val maxOpened = candidates.mapNotNull { it.profile.lastOpenedAtMillis }.maxOrNull()
                val resolvedName = if (isDefaultRelayV2DisplayName(winner.profile.name)) {
                    candidates.firstOrNull { !isDefaultRelayV2DisplayName(it.profile.name) }?.profile?.name
                        ?: winner.profile.name
                } else {
                    winner.profile.name
                }
                val merged = StoredHost(
                    winner.profile.copy(name = resolvedName, lastOpenedAtMillis = maxOpened),
                    winner.token,
                )
                val keepIdx = indices.first { result[it].profile.id == winner.profile.id }
                result[keepIdx] = merged
                for (idx in indices) {
                    if (idx != keepIdx) dropIndices.add(idx)
                }
            }
            return result.filterIndexed { idx, _ -> idx !in dropIndices }
        }
    }
}

@Serializable
internal class StoredHost(val profile: HostProfile, val token: String?) {
    fun sameConnectionAs(other: StoredHost): Boolean =
        profile.id == other.profile.id && profile.origin == other.profile.origin &&
            profile.relayV2 == other.profile.relayV2 && token == other.token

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
private const val OFFICIAL_RELAY_DIRECTORY_SUFFIX = ".n.chost.dev"
private const val OFFICIAL_WEB_ENTRY_HOST = "app.chost.dev"
private const val OFFICIAL_WEB_ENTRY_ORIGIN = "https://app.chost.dev"

private fun encodeFragmentValue(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

package ai.bytepioneer.codexhost.android

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import ai.bytepioneer.codexhost.android.core.HostProfile
import ai.bytepioneer.codexhost.android.core.PairingLink
import ai.bytepioneer.codexhost.android.core.StoredHost
import java.util.UUID

@Suppress("DEPRECATION") // EncryptedSharedPreferences is intentionally backed by a Keystore MasterKey.
internal class HostStore private constructor(context: Context) {
    private val app = context.applicationContext

    // Serialize all reads and read-modify-write mutations across UI and background IO threads so
    // an in-flight markOpened() can neither resurrect a deleted host nor overwrite a cleared/rotated token.
    private val lock = Any()
    private val entries = EncryptedSharedPreferences.create(
        context.applicationContext,
        "paired_computers",
        MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    private fun hostsLocked() = entries.all.values.map { StoredHost.deserialize(it as String) }

    private fun getLocked(id: String): StoredHost? =
        entries.getString(id, null)?.let(StoredHost::deserialize)

    private fun writeLocked(profile: HostProfile, token: String?) {
        check(entries.edit().putString(profile.id, StoredHost(profile, token).serialize()).commit())
    }

    private fun editLocked(id: String, change: (StoredHost) -> HostProfile) {
        val record = getLocked(id) ?: return
        writeLocked(change(record), record.token)
    }

    fun list(): List<HostProfile> = synchronized(lock) {
        HostProfile.deduplicateOfficialStoredHosts(hostsLocked())
            .map { it.profile }
            .sortedByDescending { it.lastOpenedAtMillis }
    }

    fun get(id: String): StoredHost? = synchronized(lock) { getLocked(id) }

    // Serialize the final check and asynchronous socket enqueue with pairing changes.
    fun startIfCurrent(snapshot: StoredHost, start: (String) -> Unit): Boolean = synchronized(lock) {
        val current = getLocked(snapshot.profile.id) ?: return@synchronized false
        if (!current.sameConnectionAs(snapshot)) return@synchronized false
        start(current.profile.name)
        true
    }

    fun profileFor(link: PairingLink): HostProfile = synchronized(lock) {
        val matched = hostsLocked().filter { it.profile.matches(link) }
        if (matched.isNotEmpty()) {
            val winner = HostProfile.deduplicateOfficialStoredHosts(matched).first()
            return@synchronized winner.profile.withUpdatedLink(link)
        }
        HostProfile(
            id = UUID.randomUUID().toString(),
            name = link.defaultDisplayName,
            origin = link.origin.address,
            relayV2 = link.relayV2,
        )
    }

    fun save(profile: HostProfile, token: String?) {
        val changed = synchronized(lock) {
            val old = getLocked(profile.id)
            writeLocked(profile, token)
            if (profile.isUnpinnedOfficialRelayV2()) {
                val targetHostId = profile.relayV2?.hostId
                val redundantIds = hostsLocked()
                    .filter {
                        it.profile.id != profile.id &&
                            it.profile.isUnpinnedOfficialRelayV2() &&
                            it.profile.origin == profile.origin &&
                            it.profile.relayV2?.hostId == targetHostId
                    }
                    .map { it.profile.id }
                if (redundantIds.isNotEmpty()) {
                    val editor = entries.edit()
                    for (dupId in redundantIds) {
                        editor.remove(dupId)
                    }
                    check(editor.commit())
                }
            }
            old != null && !old.sameConnectionAs(StoredHost(profile, token))
        }
        if (changed) DirectNotificationService.stop(app, profile.id)
    }

    private fun unpinnedOfficialGroupIdsLocked(id: String): List<String> {
        val target = getLocked(id)?.profile ?: return listOf(id)
        if (!target.isUnpinnedOfficialRelayV2()) return listOf(id)
        val targetHostId = target.relayV2?.hostId ?: return listOf(id)
        val groupedIds = hostsLocked()
            .filter {
                it.profile.isUnpinnedOfficialRelayV2() &&
                    it.profile.origin == target.origin &&
                    it.profile.relayV2?.hostId == targetHostId
            }
            .map { it.profile.id }
        return if (id in groupedIds) groupedIds else groupedIds + id
    }

    fun deletionIds(id: String): List<String> = synchronized(lock) {
        unpinnedOfficialGroupIdsLocked(id)
    }

    fun updateOfficialRelayHint(id: String, hostId: String, nextRelayUrl: String): Boolean =
        synchronized(lock) {
            val record = getLocked(id) ?: return@synchronized false
            val currentV2 = record.profile.relayV2 ?: return@synchronized false
            if (!record.profile.isUnpinnedOfficialRelayV2() || currentV2.hostId != hostId) {
                return@synchronized false
            }
            if (currentV2.relayUrl == nextRelayUrl) return@synchronized false
            writeLocked(
                record.profile.copy(relayV2 = currentV2.copy(relayUrl = nextRelayUrl)),
                record.token,
            )
            true
        }

    fun rename(id: String, name: String) {
        synchronized(lock) { editLocked(id) { it.profile.copy(name = name) } }
    }

    fun markOpened(id: String) {
        synchronized(lock) { editLocked(id) { it.profile.copy(lastOpenedAtMillis = System.currentTimeMillis()) } }
    }

    fun clearToken(id: String) {
        synchronized(lock) { getLocked(id)?.let { writeLocked(it.profile, null) } }
    }

    fun delete(id: String) {
        val targetIds = synchronized(lock) {
            val ids = unpinnedOfficialGroupIdsLocked(id)
            val editor = entries.edit()
            for (targetId in ids) {
                editor.remove(targetId)
            }
            check(editor.commit())
            ids
        }
        for (targetId in targetIds) {
            DirectNotificationService.stop(app, targetId)
        }
    }

    companion object {
        @Volatile
        private var instance: HostStore? = null

        fun getInstance(context: Context): HostStore =
            instance ?: synchronized(this) {
                instance ?: HostStore(context.applicationContext).also { instance = it }
            }
    }
}

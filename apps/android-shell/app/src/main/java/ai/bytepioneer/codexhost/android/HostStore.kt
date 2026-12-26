package ai.bytepioneer.codexhost.android

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import ai.bytepioneer.codexhost.android.core.HostProfile
import ai.bytepioneer.codexhost.android.core.PairingLink
import ai.bytepioneer.codexhost.android.core.RelayV2Profile
import ai.bytepioneer.codexhost.android.core.StoredHost
import java.util.UUID

internal sealed interface RelayV2PairingPlan {
    data class SaveImmediately(val profile: HostProfile, val token: String) : RelayV2PairingPlan

    data class StageUntilVerified(
        val existingProfile: HostProfile,
        val relayV2: RelayV2Profile,
        val token: String,
    ) : RelayV2PairingPlan

    data class SaveWithDeferredCleanup(
        val newProfile: HostProfile,
        val token: String,
        val supersededProfileIds: List<String>,
    ) : RelayV2PairingPlan
}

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
        HostProfile.foldOfficialStoredHostsForDisplay(hostsLocked())
            .map { it.profile }
            .sortedByDescending { it.lastOpenedAtMillis }
    }

    fun listStored(): List<StoredHost> = synchronized(lock) {
        HostProfile.foldOfficialStoredHostsForDisplay(hostsLocked())
            .sortedByDescending { it.profile.lastOpenedAtMillis }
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
            val winner = HostProfile.foldOfficialStoredHostsForDisplay(matched).first()
            return@synchronized winner.profile.withUpdatedLink(link)
        }
        HostProfile(
            id = UUID.randomUUID().toString(),
            name = link.defaultDisplayName,
            origin = link.origin.address,
            relayV2 = link.relayV2,
        )
    }

    fun prepareRelayV2Pairing(link: PairingLink): RelayV2PairingPlan = synchronized(lock) {
        val linkV2 = requireNotNull(link.relayV2) { "Expected Relay v2 pairing link" }
        val matched = hostsLocked().filter { it.profile.matches(link) }
        if (matched.isEmpty()) {
            return@synchronized RelayV2PairingPlan.SaveImmediately(
                profile = HostProfile(
                    id = UUID.randomUUID().toString(),
                    name = link.defaultDisplayName,
                    origin = link.origin.address,
                    relayV2 = linkV2,
                ),
                token = link.token,
            )
        }
        val sameKeyMatch = matched.firstOrNull { it.token == link.token }
        if (sameKeyMatch != null) {
            val merged = HostProfile.foldOfficialStoredHostsForDisplay(matched).first()
            val updated = sameKeyMatch.profile.copy(
                name = if (HostProfile.isDefaultRelayV2DisplayName(sameKeyMatch.profile.name)) merged.profile.name else sameKeyMatch.profile.name,
                lastOpenedAtMillis = listOfNotNull(sameKeyMatch.profile.lastOpenedAtMillis, merged.profile.lastOpenedAtMillis).maxOrNull(),
                relayV2 = linkV2,
            )
            return@synchronized RelayV2PairingPlan.SaveImmediately(updated, link.token)
        }
        val winner = HostProfile.foldOfficialStoredHostsForDisplay(matched).first()
        val hasDifferentNonEmptyKey = matched.any { !it.token.isNullOrEmpty() && it.token != link.token }
        if (!hasDifferentNonEmptyKey) {
            return@synchronized RelayV2PairingPlan.SaveImmediately(winner.profile.withUpdatedLink(link), link.token)
        }
        if (HostProfile.isUnpinnedOfficialRelayV2(link.origin, linkV2)) {
            // Official app.chost.dev always supports attemptId-bound notifySessionReady:
            // stage candidate in memory until E2EE handshake succeeds.
            return@synchronized RelayV2PairingPlan.StageUntilVerified(
                existingProfile = winner.profile,
                relayV2 = linkV2,
                token = link.token,
            )
        }
        // Self-hosted relay may run an older Shell without notifySessionReady:
        // persist the newly scanned credential non-destructively (keeping existing keys intact)
        // and clean up superseded records only if a newer Shell confirms E2EE ready with attemptId.
        val resolvedName = if (!link.suggestedName.isNullOrBlank()) {
            link.defaultDisplayName
        } else {
            winner.profile.name.ifBlank { link.defaultDisplayName }
        }
        val newProfile = HostProfile(
            id = UUID.randomUUID().toString(),
            name = resolvedName,
            origin = link.origin.address,
            lastOpenedAtMillis = System.currentTimeMillis(),
            relayV2 = linkV2,
        )
        RelayV2PairingPlan.SaveWithDeferredCleanup(
            newProfile = newProfile,
            token = link.token,
            supersededProfileIds = matched.map { it.profile.id },
        )
    }

    fun save(profile: HostProfile, token: String?, pruneDistinctKeyOfficialDuplicates: Boolean = false) {
        val (changed, removedIds) = synchronized(lock) {
            val old = getLocked(profile.id)
            writeLocked(profile, token)
            val redundantIds = if (profile.isUnpinnedOfficialRelayV2()) {
                val targetHostId = profile.relayV2?.hostId
                hostsLocked()
                    .filter {
                        it.profile.id != profile.id &&
                            it.profile.isUnpinnedOfficialRelayV2() &&
                            it.profile.origin == profile.origin &&
                            it.profile.relayV2?.hostId == targetHostId &&
                            (
                                !profile.isAccountCached ||
                                    (it.profile.isAccountCached && it.profile.accountUserId == profile.accountUserId)
                                ) &&
                            (pruneDistinctKeyOfficialDuplicates || it.token.isNullOrEmpty() || it.token == token)
                    }
                    .map { it.profile.id }
                    .also { ids ->
                        if (ids.isNotEmpty()) {
                            val editor = entries.edit()
                            for (dupId in ids) {
                                editor.remove(dupId)
                            }
                            check(editor.commit())
                        }
                    }
            } else {
                emptyList()
            }
            (old != null && !old.sameConnectionAs(StoredHost(profile, token))) to redundantIds
        }
        if (changed) DirectNotificationService.stop(app, profile.id)
        for (dupId in removedIds) {
            DirectNotificationService.stop(app, dupId)
        }
    }

    fun commitVerifiedRelayV2Pairing(
        targetProfileId: String,
        relayV2: RelayV2Profile,
        token: String,
    ): HostProfile? {
        val (updated, removedIds) = synchronized(lock) {
            val existing = getLocked(targetProfileId) ?: return@synchronized null to emptyList<String>()
            val nextProfile = existing.profile.copy(
                relayV2 = relayV2,
                lastOpenedAtMillis = System.currentTimeMillis(),
            )
            writeLocked(nextProfile, token)
            val redundantIds = if (nextProfile.isUnpinnedOfficialRelayV2()) {
                hostsLocked()
                    .filter { it.profile.id != nextProfile.id && nextProfile.matchesLogicalIdentity(it.profile) }
                    .map { it.profile.id }
            } else {
                emptyList()
            }
            if (redundantIds.isNotEmpty()) {
                val editor = entries.edit()
                for (dupId in redundantIds) {
                    editor.remove(dupId)
                }
                check(editor.commit())
            }
            nextProfile to redundantIds
        }
        if (updated != null) {
            DirectNotificationService.stop(app, targetProfileId)
            for (dupId in removedIds) {
                DirectNotificationService.stop(app, dupId)
            }
        }
        return updated
    }

    fun pruneVerifiedOfficialDuplicates(id: String, hostId: String) {
        val removedIds = synchronized(lock) {
            val record = getLocked(id) ?: return@synchronized emptyList<String>()
            if (!record.profile.isUnpinnedOfficialRelayV2() || record.profile.relayV2?.hostId != hostId) {
                return@synchronized emptyList<String>()
            }
            val redundantIds = hostsLocked()
                .filter { it.profile.id != id && record.profile.matchesLogicalIdentity(it.profile) }
                .map { it.profile.id }
            if (redundantIds.isNotEmpty()) {
                val editor = entries.edit()
                for (dupId in redundantIds) {
                    editor.remove(dupId)
                }
                check(editor.commit())
            }
            redundantIds
        }
        for (dupId in removedIds) {
            DirectNotificationService.stop(app, dupId)
        }
    }

    fun pruneSupersededProfiles(keepProfileId: String, supersededIds: List<String>): List<String> {
        val removedIds = synchronized(lock) {
            if (getLocked(keepProfileId) == null) return@synchronized emptyList<String>()
            val targets = supersededIds
                .asSequence()
                .filter { it.isNotBlank() && it != keepProfileId && getLocked(it) != null }
                .distinct()
                .toList()
            if (targets.isEmpty()) return@synchronized emptyList<String>()
            val editor = entries.edit()
            for (dupId in targets) {
                editor.remove(dupId)
            }
            check(editor.commit())
            targets
        }
        for (dupId in removedIds) {
            DirectNotificationService.stop(app, dupId)
        }
        return removedIds
    }

    fun deletionIds(id: String): List<String> = synchronized(lock) {
        HostProfile.idsMatchingLogicalIdentity(hostsLocked(), id)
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
        synchronized(lock) {
            val all = hostsLocked()
            val matchingIds = HostProfile.idsMatchingLogicalIdentity(all, id)
            for (memberId in matchingIds) {
                editLocked(memberId) { it.profile.copy(name = name) }
            }
        }
    }

    fun markOpened(id: String) {
        synchronized(lock) { editLocked(id) { it.profile.copy(lastOpenedAtMillis = System.currentTimeMillis()) } }
    }

    fun clearToken(id: String) {
        synchronized(lock) { getLocked(id)?.let { writeLocked(it.profile, null) } }
    }

    fun delete(id: String): List<String> {
        val targetIds = synchronized(lock) {
            val ids = HostProfile.idsMatchingLogicalIdentity(hostsLocked(), id)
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
        return targetIds
    }

    /**
     * Erases credentials auto-cached by a signed-in CodexHost account on sign-out (`keepUserId == null`)
     * or when switching accounts (`keepUserId != null`). Manually QR-scanned or manually entered
     * computers are never modified or removed.
     */
    fun clearAccountCachedHosts(keepUserId: String? = null): List<String> {
        val removedIds = synchronized(lock) {
            val ids = HostProfile.accountCachedHostIdsToClear(hostsLocked(), keepUserId = keepUserId)
            if (ids.isEmpty()) return@synchronized emptyList<String>()
            val editor = entries.edit()
            for (targetId in ids) {
                editor.remove(targetId)
            }
            check(editor.commit())
            ids
        }
        for (targetId in removedIds) {
            DirectNotificationService.stop(app, targetId)
        }
        return removedIds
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

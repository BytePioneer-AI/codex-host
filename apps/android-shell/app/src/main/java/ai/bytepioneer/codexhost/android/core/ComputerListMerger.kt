package ai.bytepioneer.codexhost.android.core

internal enum class ComputerTapAction {
    /** Local profile exists and credentials match (or device is offline); open SessionWebActivity directly. */
    OPEN_DIRECTLY,

    /** Account device is online & shareable and either unpaired locally or its shareFingerprint changed. */
    PAIR_AND_OPEN,

    /** Account device is offline and has no local paired credentials yet. */
    OFFLINE_UNPAIRED,

    /** Account device is online but remote sharing is not enabled and has no local credentials. */
    NOT_SHAREABLE,
}

internal data class UnifiedComputerItem(
    val stableId: String,
    val localProfile: HostProfile?,
    val accountDevice: AccountDevice?,
    val action: ComputerTapAction,
) {
    val displayName: String
        get() = when {
            localProfile != null &&
                localProfile.name.isNotBlank() &&
                !HostProfile.isDefaultRelayV2DisplayName(localProfile.name) -> localProfile.name
            accountDevice != null && accountDevice.name.isNotBlank() -> accountDevice.name
            localProfile != null -> localProfile.name
            else -> ""
        }

    val isOnlineAccountDevice: Boolean
        get() = accountDevice?.online == true

    val isOfflineAccountDevice: Boolean
        get() = accountDevice != null && !accountDevice.online

    val isLocallyPaired: Boolean
        get() = localProfile != null
}

internal object ComputerListMerger {
    fun merge(
        localHosts: List<StoredHost>,
        accountDevices: List<AccountDevice>,
    ): List<UnifiedComputerItem> {
        val foldedLocal = HostProfile.foldOfficialStoredHostsForDisplay(localHosts)
        if (accountDevices.isEmpty()) {
            return foldedLocal
                .sortedByDescending { it.profile.lastOpenedAtMillis ?: Long.MIN_VALUE }
                .map { stored ->
                    UnifiedComputerItem(
                        stableId = "local:${stored.profile.id}",
                        localProfile = stored.profile,
                        accountDevice = null,
                        action = ComputerTapAction.OPEN_DIRECTLY,
                    )
                }
        }

        val usedLocalIds = HashSet<String>()
        val items = ArrayList<UnifiedComputerItem>(foldedLocal.size + accountDevices.size)

        // Deduplicate accountDevices by deviceId in case server ever returns duplicates.
        val uniqueDevices = LinkedHashMap<String, AccountDevice>()
        for (device in accountDevices) {
            val prev = uniqueDevices[device.deviceId]
            if (prev == null || (device.online && !prev.online) || device.lastSeenAtMillis > prev.lastSeenAtMillis) {
                uniqueDevices[device.deviceId] = device
            }
        }

        for (device in uniqueDevices.values) {
            val matchedLocal = findLocalMatch(foldedLocal, usedLocalIds, device)
            if (matchedLocal != null) {
                usedLocalIds.add(matchedLocal.profile.id)
            }
            val action = resolveAction(matchedLocal, device)
            items.add(
                UnifiedComputerItem(
                    stableId = "device:${device.deviceId}",
                    localProfile = matchedLocal?.profile,
                    accountDevice = device,
                    action = action,
                ),
            )
        }

        for (stored in foldedLocal) {
            if (stored.profile.id in usedLocalIds) continue
            items.add(
                UnifiedComputerItem(
                    stableId = "local:${stored.profile.id}",
                    localProfile = stored.profile,
                    accountDevice = null,
                    action = ComputerTapAction.OPEN_DIRECTLY,
                ),
            )
        }

        return items.sortedWith(ITEM_COMPARATOR)
    }

    fun findExistingProfileForPairing(
        localHosts: List<StoredHost>,
        accountDeviceId: String,
        payload: PairPeerSharePayload,
    ): HostProfile? {
        val folded = HostProfile.foldOfficialStoredHostsForDisplay(localHosts)
        folded.firstOrNull { it.profile.accountDeviceId == accountDeviceId }?.let { return it.profile }

        val payloadRelay = payload.relayV2
        val parsedOrigin = Origin.parse(payload.origin.trim())?.address
        if (payloadRelay != null) {
            folded.firstOrNull { stored ->
                val v2 = stored.profile.relayV2 ?: return@firstOrNull false
                v2.hostId == payloadRelay.hostId &&
                    (parsedOrigin == null || stored.profile.origin == parsedOrigin)
            }?.let { return it.profile }
        } else if (parsedOrigin != null) {
            folded.firstOrNull { stored ->
                stored.profile.relayV2 == null && stored.profile.origin == parsedOrigin
            }?.let { return it.profile }
        }
        return null
    }

    private fun findLocalMatch(
        localHosts: List<StoredHost>,
        usedLocalIds: Set<String>,
        device: AccountDevice,
    ): StoredHost? {
        // 1. Direct match by persisted accountDeviceId.
        localHosts.firstOrNull {
            it.profile.id !in usedLocalIds && it.profile.accountDeviceId == device.deviceId
        }?.let { return it }

        // 2. Fallback match for previously QR-paired hosts sharing the same relayHostId.
        val relayHostId = device.relayHostId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return localHosts.firstOrNull {
            it.profile.id !in usedLocalIds && it.profile.relayV2?.hostId == relayHostId
        }
    }

    private fun resolveAction(local: StoredHost?, device: AccountDevice): ComputerTapAction {
        val hasLocalCredentials = local != null && !local.token.isNullOrEmpty()
        if (hasLocalCredentials) {
            val remoteFp = device.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
            val localFp = local!!.profile.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
                ?: computeShareFingerprint(local.profile.origin, local.token!!)
            val fingerprintChanged = remoteFp != null && localFp != remoteFp
            return if (fingerprintChanged && device.online && device.shareable) {
                ComputerTapAction.PAIR_AND_OPEN
            } else {
                ComputerTapAction.OPEN_DIRECTLY
            }
        }
        return when {
            !device.online -> ComputerTapAction.OFFLINE_UNPAIRED
            !device.shareable -> ComputerTapAction.NOT_SHAREABLE
            else -> ComputerTapAction.PAIR_AND_OPEN
        }
    }

    private val ITEM_COMPARATOR = Comparator<UnifiedComputerItem> { lhs, rhs ->
        val lhsBucket = sortBucket(lhs)
        val rhsBucket = sortBucket(rhs)
        if (lhsBucket != rhsBucket) return@Comparator lhsBucket.compareTo(rhsBucket)

        when (lhsBucket) {
            0 -> { // Online account devices: most recently opened first, then most recently seen, then name
                val openedCmp = compareNullableDesc(
                    lhs.localProfile?.lastOpenedAtMillis,
                    rhs.localProfile?.lastOpenedAtMillis,
                )
                if (openedCmp != 0) return@Comparator openedCmp
                val seenCmp = (rhs.accountDevice?.lastSeenAtMillis ?: 0L)
                    .compareTo(lhs.accountDevice?.lastSeenAtMillis ?: 0L)
                if (seenCmp != 0) return@Comparator seenCmp
                lhs.displayName.compareTo(rhs.displayName, ignoreCase = true)
            }
            1 -> { // Local-only hosts: most recently opened first
                val openedCmp = compareNullableDesc(
                    lhs.localProfile?.lastOpenedAtMillis,
                    rhs.localProfile?.lastOpenedAtMillis,
                )
                if (openedCmp != 0) return@Comparator openedCmp
                lhs.displayName.compareTo(rhs.displayName, ignoreCase = true)
            }
            else -> { // Offline account devices: most recently active first, then name
                val seenCmp = (rhs.accountDevice?.lastSeenAtMillis ?: 0L)
                    .compareTo(lhs.accountDevice?.lastSeenAtMillis ?: 0L)
                if (seenCmp != 0) return@Comparator seenCmp
                val openedCmp = compareNullableDesc(
                    lhs.localProfile?.lastOpenedAtMillis,
                    rhs.localProfile?.lastOpenedAtMillis,
                )
                if (openedCmp != 0) return@Comparator openedCmp
                lhs.displayName.compareTo(rhs.displayName, ignoreCase = true)
            }
        }
    }

    private fun sortBucket(item: UnifiedComputerItem): Int = when {
        item.accountDevice?.online == true -> 0
        item.accountDevice == null -> 1
        else -> 2
    }

    private fun compareNullableDesc(lhs: Long?, rhs: Long?): Int = when {
        lhs == null && rhs == null -> 0
        lhs == null -> 1
        rhs == null -> -1
        else -> rhs.compareTo(lhs)
    }
}

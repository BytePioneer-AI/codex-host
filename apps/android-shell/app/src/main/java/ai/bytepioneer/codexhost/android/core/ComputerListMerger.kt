package ai.bytepioneer.codexhost.android.core

internal enum class ComputerTapAction {
    /** Local cached or manually paired credentials exist; open SessionWebActivity directly. */
    OPEN_DIRECTLY,

    /** No valid local cache yet (or remote share rotated); knock directly with a connect-ticket. */
    DIRECT_CONNECT_AND_OPEN,

    /** Computer has neither a Relay v2 entry nor a directOrigin advertised in the directory. */
    NO_ENTRY,

    /** Computer advertises an entry point but has not published an Ed25519 hostPublicKey yet. */
    HOST_KEY_MISSING,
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

    val isLocallyPaired: Boolean
        get() = localProfile != null
}

internal object ComputerListMerger {
    fun merge(
        localHosts: List<StoredHost>,
        accountDevices: List<AccountDevice>,
        currentUserId: String? = null,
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

        val cleanUserId = currentUserId?.trim()?.takeIf { it.isNotEmpty() }
        val usedLocalIds = HashSet<String>()
        val items = ArrayList<UnifiedComputerItem>(foldedLocal.size + accountDevices.size)

        // Deduplicate accountDevices by deviceId without consulting any cloud online flag.
        val uniqueDevices = LinkedHashMap<String, AccountDevice>()
        for (device in accountDevices) {
            val prev = uniqueDevices[device.deviceId]
            if (prev == null || device.lastSeenAtMillis > prev.lastSeenAtMillis) {
                uniqueDevices[device.deviceId] = device
            }
        }

        for (device in uniqueDevices.values) {
            val matchedLocal = findLocalMatch(foldedLocal, usedLocalIds, device, cleanUserId)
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

    /**
     * Finds an existing account-cached profile to update in place for the signed-in account.
     * Manually QR-scanned or manually entered hosts (`!isAccountCached`) are never overwritten
     * so signing out cannot accidentally erase a user's manual host entry.
     */
    fun findExistingProfileForPairing(
        localHosts: List<StoredHost>,
        accountDeviceId: String,
        accountUserId: String? = null,
        payload: PairPeerSharePayload,
    ): HostProfile? {
        val cleanUserId = accountUserId?.trim()?.takeIf { it.isNotEmpty() }
        val eligible = HostProfile.foldOfficialStoredHostsForDisplay(localHosts)
            .filter { stored ->
                stored.profile.isAccountCached &&
                    (cleanUserId == null ||
                        stored.profile.accountUserId == null ||
                        stored.profile.accountUserId == cleanUserId)
            }

        eligible.firstOrNull { it.profile.accountDeviceId == accountDeviceId }?.let { return it.profile }

        val payloadRelay = payload.relayV2
        val parsedOrigin = Origin.parse(payload.origin.trim())?.address
        if (payloadRelay != null) {
            eligible.firstOrNull { stored ->
                val v2 = stored.profile.relayV2 ?: return@firstOrNull false
                v2.hostId == payloadRelay.hostId &&
                    (parsedOrigin == null || stored.profile.origin == parsedOrigin)
            }?.let { return it.profile }
        } else if (parsedOrigin != null) {
            eligible.firstOrNull { stored ->
                stored.profile.relayV2 == null && stored.profile.origin == parsedOrigin
            }?.let { return it.profile }
        }
        return null
    }

    private fun findLocalMatch(
        localHosts: List<StoredHost>,
        usedLocalIds: Set<String>,
        device: AccountDevice,
        currentUserId: String?,
    ): StoredHost? {
        fun isCompatibleOwner(stored: StoredHost): Boolean {
            val owner = stored.profile.accountUserId?.trim()?.takeIf { it.isNotEmpty() }
            return owner == null || currentUserId == null || owner == currentUserId
        }

        // 1. Direct match by persisted accountDeviceId.
        localHosts.firstOrNull {
            it.profile.id !in usedLocalIds &&
                isCompatibleOwner(it) &&
                it.profile.accountDeviceId == device.deviceId
        }?.let { return it }

        // 2. Fallback match for locally paired hosts sharing the same relayHostId.
        val relayHostId = device.normalizedRelayHostId
        if (relayHostId != null) {
            localHosts.firstOrNull {
                it.profile.id !in usedLocalIds &&
                    isCompatibleOwner(it) &&
                    it.profile.relayV2?.hostId == relayHostId
            }?.let { return it }
        }

        // 3. Fallback match for locally paired direct-origin hosts.
        val directOrigin = device.normalizedDirectOrigin ?: return null
        return localHosts.firstOrNull {
            it.profile.id !in usedLocalIds &&
                isCompatibleOwner(it) &&
                it.profile.relayV2 == null &&
                it.profile.origin == directOrigin
        }
    }

    private fun resolveAction(local: StoredHost?, device: AccountDevice): ComputerTapAction {
        val hasLocalCredentials = local != null && !local.token.isNullOrEmpty()
        if (hasLocalCredentials) {
            val remoteFp = device.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
            val localFp = local!!.profile.shareFingerprint?.trim()?.takeIf { it.isNotEmpty() }
                ?: computeShareFingerprint(local.profile.origin, local.token!!)
            val fingerprintChanged = remoteFp != null && localFp != remoteFp
            return if (fingerprintChanged && device.isDirectConnectReady) {
                ComputerTapAction.DIRECT_CONNECT_AND_OPEN
            } else {
                ComputerTapAction.OPEN_DIRECTLY
            }
        }
        return when {
            !device.shareable -> ComputerTapAction.NO_ENTRY
            !device.hasConnectEntry -> ComputerTapAction.NO_ENTRY
            !device.hasValidHostPublicKey -> ComputerTapAction.HOST_KEY_MISSING
            else -> ComputerTapAction.DIRECT_CONNECT_AND_OPEN
        }
    }

    /** Single unified sort with zero online/offline buckets: recently opened first, then recently seen, then name. */
    private val ITEM_COMPARATOR = Comparator<UnifiedComputerItem> { lhs, rhs ->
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

    private fun compareNullableDesc(lhs: Long?, rhs: Long?): Int = when {
        lhs == null && rhs == null -> 0
        lhs == null -> 1
        rhs == null -> -1
        else -> rhs.compareTo(lhs)
    }
}

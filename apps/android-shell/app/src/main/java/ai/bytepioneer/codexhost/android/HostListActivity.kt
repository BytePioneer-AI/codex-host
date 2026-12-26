package ai.bytepioneer.codexhost.android

import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.os.Bundle
import android.text.format.DateUtils
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.widget.PopupMenu
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.ListAdapter
import androidx.recyclerview.widget.RecyclerView
import ai.bytepioneer.codexhost.android.core.AccountAuthExpiredException
import ai.bytepioneer.codexhost.android.core.AccountDevice
import ai.bytepioneer.codexhost.android.core.ComputerListMerger
import ai.bytepioneer.codexhost.android.core.ComputerTapAction
import ai.bytepioneer.codexhost.android.core.HostProfile
import ai.bytepioneer.codexhost.android.core.NetworkSecurityPolicy
import ai.bytepioneer.codexhost.android.core.OnboardingPolicy
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.UnifiedComputerItem
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal class HostListActivity : NativeActivity() {
    private val accountStore by lazy { AccountStore.getInstance(applicationContext) }
    private val adapter = ComputerRows()
    private lateinit var accountSignInButton: MaterialButton
    private lateinit var accountAvatarButton: TextView
    private lateinit var refreshDevicesContainer: View
    private lateinit var refreshDevicesButton: MaterialButton
    private lateinit var refreshDevicesProgress: View
    private lateinit var subtitleText: TextView
    private lateinit var errorBanner: View
    private lateinit var errorBannerText: TextView
    private lateinit var emptyContainer: View
    private lateinit var emptyTitle: TextView
    private lateinit var emptyBody: TextView
    private lateinit var emptySignInButton: MaterialButton
    private lateinit var emptyAddButton: MaterialButton
    private lateinit var recyclerView: RecyclerView
    private lateinit var bottomCtaContainer: View
    private var cachedAccountDevices: List<AccountDevice> = emptyList()
    private var syncJob: Job? = null
    private var pairingJob: Job? = null
    private var deleting = false
    private var checking = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_host_list)

        val root = findViewById<View>(R.id.rootContainer)
        val topBar = findViewById<View>(R.id.topBar)
        installEdgeToEdge(root, topBar, root)

        val version = runCatching { packageManager.getPackageInfo(packageName, 0).versionName.orEmpty() }
            .getOrDefault("")
        findViewById<TextView>(R.id.versionBadge).apply {
            isVisible = version.isNotBlank()
            text = getString(R.string.version_label, version)
        }

        accountSignInButton = findViewById(R.id.accountSignInButton)
        accountAvatarButton = findViewById(R.id.accountAvatarButton)
        refreshDevicesContainer = findViewById(R.id.refreshDevicesContainer)
        refreshDevicesButton = findViewById(R.id.refreshDevicesButton)
        refreshDevicesProgress = findViewById(R.id.refreshDevicesProgress)
        subtitleText = findViewById(R.id.subtitleText)
        errorBanner = findViewById(R.id.errorBanner)
        errorBannerText = findViewById(R.id.errorBannerText)
        emptyContainer = findViewById(R.id.emptyContainer)
        emptyTitle = findViewById(R.id.emptyTitle)
        emptyBody = findViewById(R.id.emptyBody)
        emptySignInButton = findViewById(R.id.emptySignInButton)
        emptyAddButton = findViewById(R.id.emptyAddButton)
        bottomCtaContainer = findViewById(R.id.bottomCtaContainer)

        recyclerView = findViewById<RecyclerView>(R.id.hostRecyclerView).apply {
            layoutManager = LinearLayoutManager(this@HostListActivity)
            adapter = this@HostListActivity.adapter
        }

        val openPair = { if (!deleting) startActivity(PairHostActivity.intent(this)) }
        val openSignIn = {
            if (!deleting) {
                AccountDialogs.showDeviceLoginDialog(
                    activity = this,
                    openUrl = ::openInBrowser,
                    onSignedIn = {
                        updateAccountUi()
                        refresh()
                        syncAccountDevices(showErrorToast = true)
                    },
                )
            }
        }
        accountSignInButton.setOnClickListener { openSignIn() }
        emptySignInButton.setOnClickListener { openSignIn() }
        accountAvatarButton.setOnClickListener { openAccountMenu() }
        refreshDevicesButton.setOnClickListener { syncAccountDevices(showErrorToast = true) }
        emptyAddButton.setOnClickListener { openPair() }
        findViewById<View>(R.id.viewGuideButton).setOnClickListener { openGuide() }
        findViewById<MaterialButton>(R.id.addHostButton).setOnClickListener { openPair() }
        findViewById<MaterialButton>(R.id.notificationsButton).setOnClickListener { showNotificationSettings() }
        findViewById<MaterialButton>(R.id.checkUpdateButton).setOnClickListener {
            HostActions.checkForUpdates(this, { checking }, { checking = it }, ::openInBrowser)
        }
        ApkUpdater.checkOnStartup(this, ::openInBrowser)
        if (savedInstanceState == null) checkOnboarding()
    }

    private fun openGuide() {
        startActivity(Intent(this, OnboardingActivity::class.java))
    }

    private fun openAccountMenu() {
        val session = runCatching { accountStore.loadSession() }.getOrNull()
        if (session == null) {
            AccountDialogs.showDeviceLoginDialog(
                activity = this,
                openUrl = ::openInBrowser,
                onSignedIn = {
                    updateAccountUi()
                    refresh()
                    syncAccountDevices(showErrorToast = true)
                },
            )
            return
        }
        AccountDialogs.showAccountManageDialog(
            activity = this,
            session = session,
            openUrl = ::openInBrowser,
            onSignedOut = {
                syncJob?.cancel()
                cachedAccountDevices = emptyList()
                setSyncingIndicator(false)
                updateAccountUi()
                refresh()
            },
        )
    }

    private fun checkOnboarding() {
        val completed = OnboardingPrefs.hasCompleted(this)
        if (completed) return
        val signedIn = runCatching { accountStore.loadSession() != null }.getOrDefault(false)
        if (signedIn) {
            OnboardingPrefs.markCompleted(this)
            return
        }
        // A storage failure belongs to the list's error state, never the first-launch flow.
        val count = runCatching { store.list().size }.getOrNull() ?: return
        when {
            OnboardingPolicy.shouldMarkImplicitlyCompleted(completed, count) -> OnboardingPrefs.markCompleted(this)
            OnboardingPolicy.shouldLaunchOnStartup(completed, count) -> openGuide()
        }
    }

    override fun onResume() {
        super.onResume()
        updateAccountUi()
        refresh()
        syncAccountDevices(showErrorToast = false)
        ApkUpdater.resumePendingInstall(this)
    }

    override fun onDestroy() {
        syncJob?.cancel()
        pairingJob?.cancel()
        super.onDestroy()
    }

    private fun updateAccountUi() {
        val session = runCatching { accountStore.loadSession() }.getOrNull()
        val signedIn = session != null
        accountSignInButton.isVisible = !signedIn
        accountAvatarButton.isVisible = signedIn
        refreshDevicesContainer.isVisible = signedIn
        if (session != null) {
            accountAvatarButton.text = session.user.badgeInitial
            accountAvatarButton.contentDescription = session.user.displayName
        } else {
            cachedAccountDevices = emptyList()
            setSyncingIndicator(false)
        }
        emptyTitle.setText(if (signedIn) R.string.account_empty_signed_in_title else R.string.host_list_empty_title)
        emptyBody.setText(if (signedIn) R.string.account_empty_signed_in_body else R.string.host_list_empty_body)
        emptySignInButton.isVisible = !signedIn
        emptyAddButton.setText(if (signedIn) R.string.add_host else R.string.account_skip_login_cta)
    }

    private fun setSyncingIndicator(syncing: Boolean) {
        refreshDevicesButton.isVisible = !syncing
        refreshDevicesProgress.isVisible = syncing
    }

    private fun syncAccountDevices(showErrorToast: Boolean) {
        val session = runCatching { accountStore.loadSession() }.getOrNull()
        if (session == null) {
            cachedAccountDevices = emptyList()
            setSyncingIndicator(false)
            return
        }
        if (cachedAccountDevices.isEmpty()) {
            val cached = runCatching { accountStore.apiClient.loadCachedDevices() }.getOrDefault(emptyList())
            if (cached.isNotEmpty()) {
                cachedAccountDevices = cached
                refresh()
            }
        }
        syncJob?.cancel()
        setSyncingIndicator(true)
        syncJob = lifecycleScope.launch {
            try {
                val devices = withContext(Dispatchers.IO) {
                    accountStore.apiClient.listDevices()
                }
                cachedAccountDevices = devices
                updateAccountUi()
                refresh()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: AccountAuthExpiredException) {
                cachedAccountDevices = emptyList()
                updateAccountUi()
                refresh()
                tell(R.string.account_session_expired)
            } catch (_: Exception) {
                if (showErrorToast) {
                    tell(R.string.account_devices_sync_failed)
                }
            } finally {
                setSyncingIndicator(false)
            }
        }
    }

    private fun refresh() {
        try {
            val localHosts = store.listStored()
            val signedIn = runCatching { accountStore.loadSession() != null }.getOrDefault(false)
            val merged = ComputerListMerger.merge(
                localHosts = localHosts,
                accountDevices = if (signedIn) cachedAccountDevices else emptyList(),
            )
            adapter.submitList(merged)
            errorBanner.isVisible = false
            val isEmpty = merged.isEmpty()
            emptyContainer.isVisible = isEmpty
            recyclerView.isVisible = !isEmpty
            bottomCtaContainer.isVisible = !isEmpty
            subtitleText.isVisible = !isEmpty
        } catch (_: Exception) {
            adapter.submitList(emptyList())
            emptyContainer.isVisible = false
            recyclerView.isVisible = false
            bottomCtaContainer.isVisible = false
            subtitleText.isVisible = false
            errorBannerText.setText(R.string.storage_error)
            errorBanner.isVisible = true
        }
    }

    private fun handleItemTap(item: UnifiedComputerItem) {
        if (deleting || pairingJob?.isActive == true) return
        when (item.action) {
            ComputerTapAction.OPEN_DIRECTLY -> {
                val profile = item.localProfile ?: return
                startActivity(SessionWebActivity.intent(this, profile.id))
            }
            ComputerTapAction.PAIR_AND_OPEN -> {
                val device = item.accountDevice ?: return
                pairingJob = AccountDialogs.startAutoPairAndOpen(
                    activity = this,
                    targetDevice = device,
                    onAuthExpired = {
                        cachedAccountDevices = emptyList()
                        updateAccountUi()
                        refresh()
                    },
                    onPaired = { savedProfile ->
                        refresh()
                        startActivity(SessionWebActivity.intent(this, savedProfile.id))
                    },
                )
            }
            ComputerTapAction.OFFLINE_UNPAIRED -> tell(R.string.account_computer_offline_toast)
            ComputerTapAction.NOT_SHAREABLE -> tell(R.string.account_computer_not_shareable_toast)
        }
    }

    private fun rename(profile: HostProfile) {
        if (deleting) return
        HostActions.showRenameDialog(this, profile) { name ->
            if (runCatching { store.rename(profile.id, name) }.isFailure) tell(R.string.storage_error)
            refresh()
        }
    }

    private fun delete(profile: HostProfile) {
        if (deleting) return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.delete)
            .setMessage(getString(R.string.delete_host_message, profile.name))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.delete) { _, _ ->
                deleting = true
                lifecycleScope.launch {
                    try {
                        if (!BrowserBoundary.supported()) {
                            tell(R.string.webview_unsupported)
                            return@launch
                        }
                        BrowserBoundary.initialize(uiExecutor)
                        val deleteIds = withContext(Dispatchers.IO) { store.deletionIds(profile.id) }
                        for (targetId in deleteIds) {
                            BrowserBoundary.deleteProfileData(applicationContext, targetId)
                        }
                        store.delete(profile.id)
                        refresh()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        tell(R.string.storage_error)
                    } finally {
                        deleting = false
                    }
                }
            }
            .show()
    }

    private inner class ComputerRows : ListAdapter<UnifiedComputerItem, ComputerRow>(
        object : DiffUtil.ItemCallback<UnifiedComputerItem>() {
            override fun areItemsTheSame(oldItem: UnifiedComputerItem, newItem: UnifiedComputerItem) =
                oldItem.stableId == newItem.stableId

            override fun areContentsTheSame(oldItem: UnifiedComputerItem, newItem: UnifiedComputerItem) =
                oldItem == newItem
        },
    ) {
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ComputerRow {
            val view = LayoutInflater.from(parent.context).inflate(R.layout.item_host_card, parent, false)
            return ComputerRow(view)
        }

        override fun onBindViewHolder(holder: ComputerRow, position: Int) = holder.bind(getItem(position))
    }

    private inner class ComputerRow(view: View) : RecyclerView.ViewHolder(view) {
        private val card: MaterialCardView = view.findViewById(R.id.hostCard)
        private val iconTile: FrameLayout = view.findViewById(R.id.hostIconTile)
        private val hostIcon: ImageView = view.findViewById(R.id.hostIcon)
        private val name: TextView = view.findViewById(R.id.hostName)
        private val accountStatusBadge: View = view.findViewById(R.id.accountStatusBadge)
        private val accountStatusDot: View = view.findViewById(R.id.accountStatusDot)
        private val accountStatusText: TextView = view.findViewById(R.id.accountStatusText)
        private val address: TextView = view.findViewById(R.id.hostAddress)
        private val transportBadge: LinearLayout = view.findViewById(R.id.transportBadge)
        private val transportIcon: ImageView = view.findViewById(R.id.transportIcon)
        private val transportText: TextView = view.findViewById(R.id.transportText)
        private val lastOpenedText: TextView = view.findViewById(R.id.lastOpenedText)
        private val moreButton: ImageButton = view.findViewById(R.id.moreButton)
        private var currentItem: UnifiedComputerItem? = null

        init {
            card.setOnClickListener {
                currentItem?.let(::handleItemTap)
            }
            card.setOnLongClickListener {
                if (currentItem?.localProfile != null) {
                    showRowMenu()
                    true
                } else {
                    false
                }
            }
            moreButton.setOnClickListener { showRowMenu() }
        }

        private fun showRowMenu() {
            val current = currentItem?.localProfile ?: return
            PopupMenu(this@HostListActivity, moreButton).apply {
                menu.add(0, MENU_RENAME, 0, R.string.rename)
                menu.add(0, MENU_DELETE, 1, R.string.delete)
                setOnMenuItemClickListener { item ->
                    when (item.itemId) {
                        MENU_RENAME -> rename(current)
                        MENU_DELETE -> delete(current)
                    }
                    true
                }
                show()
            }
        }

        fun bind(item: UnifiedComputerItem) {
            currentItem = item
            name.text = item.displayName
            val device = item.accountDevice
            val local = item.localProfile
            moreButton.isVisible = local != null

            if (device != null) {
                bindAccountDevice(device, local)
            } else if (local != null) {
                bindLocalOnlyHost(local)
            }
        }

        private fun bindAccountDevice(device: AccountDevice, local: HostProfile?) {
            card.alpha = if (device.online || local != null) 1f else 0.72f
            accountStatusBadge.isVisible = true
            val dotColor = ContextCompat.getColor(
                this@HostListActivity,
                if (device.online) R.color.status_connected else R.color.status_offline,
            )
            accountStatusDot.backgroundTintList = ColorStateList.valueOf(dotColor)
            accountStatusText.setText(if (device.online) R.string.account_status_online else R.string.account_status_offline)
            accountStatusText.setTextColor(
                ContextCompat.getColor(
                    this@HostListActivity,
                    if (device.online) R.color.brand_emerald_text else R.color.text_tertiary,
                ),
            )

            val metaParts = buildList {
                add(device.normalizedPlatform)
                val ver = device.appVersion?.trim().orEmpty()
                if (ver.isNotEmpty()) {
                    add(if (ver.startsWith("v", ignoreCase = true)) ver else "v$ver")
                }
            }
            address.typeface = Typeface.SANS_SERIF
            address.text = metaParts.joinToString(" · ")

            val isRelay = device.isRemoteRelay || local?.isRelayV2 == true
            val isLan = !isRelay && device.isLanReachable
            when {
                device.online && isRelay -> {
                    val accent = ContextCompat.getColor(this@HostListActivity, R.color.brand_emerald_text)
                    iconTile.setBackgroundResource(R.drawable.bg_card_icon_secure)
                    hostIcon.setColorFilter(accent)
                    transportBadge.isVisible = true
                    transportBadge.setBackgroundResource(R.drawable.bg_pill_secure)
                    transportIcon.setImageResource(R.drawable.ic_lock)
                    transportIcon.setColorFilter(accent)
                    transportText.setTextColor(accent)
                    transportText.setText(R.string.account_reachability_relay)
                }
                device.online && isLan -> {
                    val accent = ContextCompat.getColor(this@HostListActivity, R.color.warn_amber)
                    iconTile.setBackgroundResource(R.drawable.bg_card_icon_local)
                    hostIcon.setColorFilter(accent)
                    transportBadge.isVisible = true
                    transportBadge.setBackgroundResource(R.drawable.bg_pill_local)
                    transportIcon.setImageResource(R.drawable.ic_wifi)
                    transportIcon.setColorFilter(accent)
                    transportText.setTextColor(accent)
                    transportText.setText(R.string.account_reachability_lan)
                }
                else -> {
                    val muted = ContextCompat.getColor(this@HostListActivity, R.color.text_secondary)
                    iconTile.setBackgroundResource(R.drawable.bg_card_icon_offline)
                    hostIcon.setColorFilter(muted)
                    if (isRelay || isLan) {
                        transportBadge.isVisible = true
                        transportBadge.setBackgroundResource(R.drawable.bg_pill_subtle)
                        transportIcon.setImageResource(if (isRelay) R.drawable.ic_lock else R.drawable.ic_wifi)
                        transportIcon.setColorFilter(muted)
                        transportText.setTextColor(muted)
                        transportText.setText(
                            if (isRelay) R.string.account_reachability_relay else R.string.account_reachability_lan,
                        )
                    } else {
                        transportBadge.isVisible = false
                    }
                }
            }

            lastOpenedText.text = when {
                !device.online && device.lastSeenAtMillis > 0L -> getString(
                    R.string.account_last_active,
                    DateUtils.getRelativeTimeSpanString(
                        device.lastSeenAtMillis,
                        System.currentTimeMillis(),
                        DateUtils.MINUTE_IN_MILLIS,
                    ),
                )
                local?.lastOpenedAtMillis != null -> getString(
                    R.string.last_opened,
                    DateUtils.getRelativeTimeSpanString(
                        local.lastOpenedAtMillis,
                        System.currentTimeMillis(),
                        DateUtils.MINUTE_IN_MILLIS,
                    ),
                )
                device.online && device.shareable -> getString(R.string.account_tap_to_connect)
                else -> getString(R.string.last_opened_never)
            }
        }

        private fun bindLocalOnlyHost(value: HostProfile) {
            card.alpha = 1f
            accountStatusBadge.isVisible = false
            address.typeface = Typeface.MONOSPACE
            address.text = value.displayAddress
            transportBadge.isVisible = true

            val parsedOrigin = Origin.parse(value.origin)
            val parsedRelayOrigin = value.relayV2?.let { Origin.parse(it.relayUrl) }
            val secure = parsedOrigin?.secure == true && (parsedRelayOrigin == null || parsedRelayOrigin.secure)
            val privateCleartext = parsedOrigin != null && !secure &&
                NetworkSecurityPolicy.isPrivateOrLoopback(parsedOrigin) &&
                (parsedRelayOrigin == null || parsedRelayOrigin.secure || NetworkSecurityPolicy.isPrivateOrLoopback(parsedRelayOrigin))
            val accent = ContextCompat.getColor(
                this@HostListActivity,
                if (secure) R.color.brand_emerald_text else R.color.warn_amber,
            )
            iconTile.setBackgroundResource(if (secure) R.drawable.bg_card_icon_secure else R.drawable.bg_card_icon_local)
            hostIcon.setColorFilter(accent)
            transportBadge.setBackgroundResource(if (secure) R.drawable.bg_pill_secure else R.drawable.bg_pill_local)
            transportIcon.setImageResource(if (secure) R.drawable.ic_lock else R.drawable.ic_wifi)
            transportIcon.setColorFilter(accent)
            transportText.setTextColor(accent)
            transportText.setText(
                when {
                    secure -> R.string.secure_label
                    privateCleartext -> R.string.private_cleartext_label
                    else -> R.string.cleartext_label
                },
            )

            lastOpenedText.text = value.lastOpenedAtMillis?.let {
                getString(
                    R.string.last_opened,
                    DateUtils.getRelativeTimeSpanString(it, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS),
                )
            } ?: getString(R.string.last_opened_never)
        }
    }

    private companion object {
        private const val MENU_RENAME = 1
        private const val MENU_DELETE = 2
    }
}

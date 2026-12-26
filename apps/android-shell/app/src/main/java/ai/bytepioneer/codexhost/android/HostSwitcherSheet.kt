package ai.bytepioneer.codexhost.android

import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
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
import ai.bytepioneer.codexhost.android.core.Origin
import ai.bytepioneer.codexhost.android.core.StoredHost
import ai.bytepioneer.codexhost.android.core.UnifiedComputerItem
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal class HostSwitcherSheet(
    private val activity: NativeActivity,
    private val loadHosts: () -> List<HostProfile>,
    private val activeHostId: () -> String,
    private val statusColorRes: () -> Int,
    private val onSelect: (String) -> Unit,
    private val onRename: (HostProfile) -> Unit,
    private val onDelete: (HostProfile) -> Unit,
    private val onAddHost: () -> Unit,
    private val onAllHosts: () -> Unit,
    private val onCheckUpdates: () -> Unit,
    private val openUrl: (String) -> Unit = {},
) {
    private val hostStore by lazy { HostStore.getInstance(activity.applicationContext) }
    private val accountStore by lazy { AccountStore.getInstance(activity.applicationContext) }
    private val contentView: View = LayoutInflater.from(activity).inflate(
        R.layout.sheet_host_switcher,
        FrameLayout(activity),
        false,
    )
    private val accountSignInButton: MaterialButton = contentView.findViewById(R.id.sheetAccountSignInButton)
    private val accountAvatarButton: TextView = contentView.findViewById(R.id.sheetAccountAvatarButton)
    private val refreshButton: MaterialButton = contentView.findViewById(R.id.sheetRefreshButton)
    private val hostList: RecyclerView = contentView.findViewById(R.id.sheetHostList)
    private val adapter = HostRows()
    private var cachedAccountDevices: List<AccountDevice> = emptyList()
    private var syncJob: Job? = null
    private var pairingJob: Job? = null
    private var lastHostCount = -1
    private val dialog = BottomSheetDialog(activity).apply {
        setContentView(contentView)
        window?.setBackgroundDrawableResource(android.R.color.transparent)
        setOnDismissListener {
            syncJob?.cancel()
            syncJob = null
        }
        setOnShowListener { dialogInterface ->
            val shown = dialogInterface as? BottomSheetDialog ?: return@setOnShowListener
            shown.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)?.let { sheet ->
                sheet.setBackgroundColor(Color.TRANSPARENT)
                BottomSheetBehavior.from(sheet).apply {
                    skipCollapsed = true
                    state = BottomSheetBehavior.STATE_EXPANDED
                }
            }
        }
    }

    val isShowing: Boolean
        get() = dialog.isShowing

    init {
        hostList.layoutManager = LinearLayoutManager(activity)
        hostList.adapter = adapter
        hostList.itemAnimator = null
        hostList.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                val maxHeight = (activity.resources.displayMetrics.heightPixels * 0.45f).toInt()
                if (maxHeight > 0 && hostList.height > maxHeight && hostList.layoutParams.height != maxHeight) {
                    hostList.layoutParams = hostList.layoutParams.apply { height = maxHeight }
                    hostList.requestLayout()
                    return false
                }
                return true
            }
        })
        accountSignInButton.setOnClickListener { openAccountAction() }
        accountAvatarButton.setOnClickListener { openAccountAction() }
        refreshButton.setOnClickListener { syncAccountDevices(showErrorToast = true) }
        contentView.findViewById<MaterialButton>(R.id.sheetCheckUpdateButton).setOnClickListener {
            onCheckUpdates()
        }
        contentView.findViewById<MaterialButton>(R.id.sheetAddHostButton).setOnClickListener {
            dismiss()
            onAddHost()
        }
        contentView.findViewById<MaterialButton>(R.id.sheetAllHostsButton).setOnClickListener {
            dismiss()
            onAllHosts()
        }
    }

    fun show() {
        activity.hideImeIfVisible()
        updateAccountHeader()
        refresh()
        if (!dialog.isShowing && !activity.isFinishing && !activity.isDestroyed) {
            dialog.show()
        }
        syncAccountDevices(showErrorToast = false)
    }

    private fun updateAccountHeader() {
        val session = runCatching { accountStore.loadSession() }.getOrNull()
        val signedIn = session != null
        accountSignInButton.isVisible = !signedIn
        accountAvatarButton.isVisible = signedIn
        refreshButton.isVisible = signedIn
        if (session != null) {
            accountAvatarButton.text = session.user.badgeInitial
            accountAvatarButton.contentDescription = session.user.displayName
        } else {
            cachedAccountDevices = emptyList()
        }
    }

    private fun openAccountAction() {
        val session = runCatching { accountStore.loadSession() }.getOrNull()
        if (session == null) {
            AccountDialogs.showDeviceLoginDialog(
                activity = activity,
                openUrl = openUrl,
                onSignedIn = {
                    updateAccountHeader()
                    refresh()
                    syncAccountDevices(showErrorToast = true)
                },
            )
            return
        }
        AccountDialogs.showAccountManageDialog(
            activity = activity,
            session = session,
            openUrl = openUrl,
            onSignedOut = {
                syncJob?.cancel()
                cachedAccountDevices = emptyList()
                updateAccountHeader()
                refresh()
            },
        )
    }

    private fun syncAccountDevices(showErrorToast: Boolean) {
        val signedIn = runCatching { accountStore.loadSession() != null }.getOrDefault(false)
        if (!signedIn) return
        if (cachedAccountDevices.isEmpty()) {
            val cached = runCatching { accountStore.apiClient.loadCachedDevices() }.getOrDefault(emptyList())
            if (cached.isNotEmpty()) {
                cachedAccountDevices = cached
                refresh()
            }
        }
        syncJob?.cancel()
        refreshButton.isEnabled = false
        syncJob = activity.lifecycleScope.launch {
            try {
                val devices = withContext(Dispatchers.IO) {
                    accountStore.apiClient.listDevices()
                }
                cachedAccountDevices = devices
                updateAccountHeader()
                refresh()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: AccountAuthExpiredException) {
                cachedAccountDevices = emptyList()
                updateAccountHeader()
                refresh()
                activity.tell(R.string.account_session_expired)
            } catch (_: Exception) {
                if (showErrorToast) {
                    activity.tell(R.string.account_devices_sync_failed)
                }
            } finally {
                refreshButton.isEnabled = true
            }
        }
    }

    fun refresh() {
        val storedHosts = runCatching { hostStore.listStored() }.getOrElse {
            runCatching { loadHosts().map { StoredHost(it, null) } }.getOrNull() ?: return
        }
        val signedIn = runCatching { accountStore.loadSession() != null }.getOrDefault(false)
        val merged = ComputerListMerger.merge(
            localHosts = storedHosts,
            accountDevices = if (signedIn) cachedAccountDevices else emptyList(),
        )
        val currentId = activeHostId()
        val currentStatusColorRes = statusColorRes()
        val items = merged.map { item ->
            val active = item.localProfile?.id == currentId
            HostRowItem(
                computer = item,
                isActive = active,
                statusColorRes = if (active) currentStatusColorRes else 0,
            )
        }
        if (items.size != lastHostCount) {
            lastHostCount = items.size
            if (hostList.layoutParams.height != ViewGroup.LayoutParams.WRAP_CONTENT) {
                hostList.layoutParams = hostList.layoutParams.apply {
                    height = ViewGroup.LayoutParams.WRAP_CONTENT
                }
                hostList.requestLayout()
            }
        }
        adapter.submitList(items)
    }

    fun dismiss() {
        syncJob?.cancel()
        syncJob = null
        pairingJob?.cancel()
        pairingJob = null
        if (dialog.isShowing) {
            dialog.dismiss()
        }
    }

    private fun handleTap(item: UnifiedComputerItem) {
        if (pairingJob?.isActive == true) return
        when (item.action) {
            ComputerTapAction.OPEN_DIRECTLY -> {
                val profile = item.localProfile ?: return
                onSelect(profile.id)
            }
            ComputerTapAction.PAIR_AND_OPEN -> {
                val device = item.accountDevice ?: return
                pairingJob = AccountDialogs.startAutoPairAndOpen(
                    activity = activity,
                    targetDevice = device,
                    onAuthExpired = {
                        cachedAccountDevices = emptyList()
                        updateAccountHeader()
                        refresh()
                    },
                    onPaired = { savedProfile ->
                        refresh()
                        onSelect(savedProfile.id)
                    },
                )
            }
            ComputerTapAction.OFFLINE_UNPAIRED -> activity.tell(R.string.account_computer_offline_toast)
            ComputerTapAction.NOT_SHAREABLE -> activity.tell(R.string.account_computer_not_shareable_toast)
        }
    }

    private fun dp(value: Int) = (value * activity.resources.displayMetrics.density + 0.5f).toInt()

    private data class HostRowItem(
        val computer: UnifiedComputerItem,
        val isActive: Boolean,
        val statusColorRes: Int,
    )

    private inner class HostRows : ListAdapter<HostRowItem, HostRow>(
        object : DiffUtil.ItemCallback<HostRowItem>() {
            override fun areItemsTheSame(oldItem: HostRowItem, newItem: HostRowItem) =
                oldItem.computer.stableId == newItem.computer.stableId

            override fun areContentsTheSame(oldItem: HostRowItem, newItem: HostRowItem) =
                oldItem == newItem
        },
    ) {
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): HostRow {
            val view = LayoutInflater.from(parent.context).inflate(R.layout.item_drawer_host, parent, false)
            return HostRow(view)
        }

        override fun onBindViewHolder(holder: HostRow, position: Int) = holder.bind(getItem(position))
    }

    private inner class HostRow(view: View) : RecyclerView.ViewHolder(view) {
        private val card: MaterialCardView = view.findViewById(R.id.drawerHostCard)
        private val iconTile: FrameLayout = view.findViewById(R.id.drawerHostIconTile)
        private val hostIcon: ImageView = view.findViewById(R.id.drawerHostIcon)
        private val hostName: TextView = view.findViewById(R.id.drawerHostName)
        private val activeBadge: TextView = view.findViewById(R.id.drawerActiveBadge)
        private val hostAddress: TextView = view.findViewById(R.id.drawerHostAddress)
        private val statusDot: View = view.findViewById(R.id.drawerStatusDot)
        private val onlineText: TextView = view.findViewById(R.id.drawerOnlineText)
        private val transportPill: TextView = view.findViewById(R.id.drawerTransportPill)
        private val moreButton: ImageButton = view.findViewById(R.id.drawerMoreButton)
        private var item: UnifiedComputerItem? = null

        init {
            card.setOnClickListener {
                item?.let(::handleTap)
            }
            card.setOnLongClickListener {
                if (item?.localProfile != null) {
                    showRowMenu()
                    true
                } else {
                    false
                }
            }
            moreButton.setOnClickListener { showRowMenu() }
        }

        private fun showRowMenu() {
            val current = item?.localProfile ?: return
            PopupMenu(activity, moreButton).apply {
                menu.add(0, MENU_RENAME, 0, R.string.rename)
                menu.add(0, MENU_DELETE, 1, R.string.delete)
                setOnMenuItemClickListener { menuItem ->
                    when (menuItem.itemId) {
                        MENU_RENAME -> onRename(current)
                        MENU_DELETE -> onDelete(current)
                    }
                    true
                }
                show()
            }
        }

        fun bind(row: HostRowItem) {
            val computer = row.computer
            item = computer
            val local = computer.localProfile
            val device = computer.accountDevice
            val isActive = row.isActive

            hostName.text = computer.displayName
            activeBadge.isVisible = isActive
            moreButton.isVisible = local != null

            card.strokeWidth = dp(if (isActive) 2 else 1)
            card.strokeColor = ContextCompat.getColor(
                activity,
                if (isActive) R.color.brand_emerald else R.color.border_hairline,
            )

            if (device != null) {
                card.alpha = if (device.online || local != null) 1f else 0.72f
                hostAddress.typeface = Typeface.SANS_SERIF
                val ver = device.appVersion?.trim().orEmpty()
                hostAddress.text = if (ver.isNotEmpty()) {
                    val formattedVer = if (ver.startsWith("v", ignoreCase = true)) ver else "v$ver"
                    "${device.normalizedPlatform} · $formattedVer"
                } else {
                    device.normalizedPlatform
                }

                statusDot.isVisible = true
                val dotRes = when {
                    isActive && row.statusColorRes != 0 -> row.statusColorRes
                    device.online -> R.color.status_connected
                    else -> R.color.status_offline
                }
                statusDot.backgroundTintList = ColorStateList.valueOf(ContextCompat.getColor(activity, dotRes))

                onlineText.isVisible = true
                onlineText.setText(if (device.online) R.string.account_status_online else R.string.account_status_offline)
                onlineText.setTextColor(
                    ContextCompat.getColor(
                        activity,
                        if (device.online) R.color.brand_emerald_text else R.color.text_tertiary,
                    ),
                )

                val isRelay = device.isRemoteRelay || local?.isRelayV2 == true
                val isLan = !isRelay && device.isLanReachable
                when {
                    device.online && isRelay -> {
                        val accent = ContextCompat.getColor(activity, R.color.brand_emerald_text)
                        iconTile.setBackgroundResource(R.drawable.bg_card_icon_secure)
                        hostIcon.setColorFilter(accent)
                        transportPill.isVisible = true
                        transportPill.setBackgroundResource(R.drawable.bg_pill_secure)
                        transportPill.setTextColor(accent)
                        transportPill.setText(R.string.account_reachability_relay)
                    }
                    device.online && isLan -> {
                        val accent = ContextCompat.getColor(activity, R.color.warn_amber)
                        iconTile.setBackgroundResource(R.drawable.bg_card_icon_local)
                        hostIcon.setColorFilter(accent)
                        transportPill.isVisible = true
                        transportPill.setBackgroundResource(R.drawable.bg_pill_local)
                        transportPill.setTextColor(accent)
                        transportPill.setText(R.string.account_reachability_lan)
                    }
                    else -> {
                        val muted = ContextCompat.getColor(activity, R.color.text_secondary)
                        iconTile.setBackgroundResource(R.drawable.bg_card_icon_offline)
                        hostIcon.setColorFilter(muted)
                        transportPill.isVisible = isRelay || isLan
                        if (isRelay || isLan) {
                            transportPill.setBackgroundResource(R.drawable.bg_pill_subtle)
                            transportPill.setTextColor(muted)
                            transportPill.setText(
                                if (isRelay) R.string.account_reachability_relay else R.string.account_reachability_lan,
                            )
                        }
                    }
                }
            } else if (local != null) {
                card.alpha = 1f
                hostAddress.typeface = Typeface.MONOSPACE
                hostAddress.text = local.displayAddress
                onlineText.isVisible = false
                statusDot.isVisible = isActive
                if (isActive && row.statusColorRes != 0) {
                    statusDot.backgroundTintList = ColorStateList.valueOf(
                        ContextCompat.getColor(activity, row.statusColorRes),
                    )
                }

                val parsedOrigin = Origin.parse(local.origin)
                val parsedRelayOrigin = local.relayV2?.let { Origin.parse(it.relayUrl) }
                val secure = parsedOrigin?.secure == true && (parsedRelayOrigin == null || parsedRelayOrigin.secure)
                val privateCleartext = parsedOrigin != null && !secure &&
                    NetworkSecurityPolicy.isPrivateOrLoopback(parsedOrigin) &&
                    (parsedRelayOrigin == null || parsedRelayOrigin.secure || NetworkSecurityPolicy.isPrivateOrLoopback(parsedRelayOrigin))
                val accent = ContextCompat.getColor(
                    activity,
                    if (secure) R.color.brand_emerald_text else R.color.warn_amber,
                )
                iconTile.setBackgroundResource(if (secure) R.drawable.bg_card_icon_secure else R.drawable.bg_card_icon_local)
                hostIcon.setColorFilter(accent)
                transportPill.isVisible = true
                transportPill.setBackgroundResource(if (secure) R.drawable.bg_pill_secure else R.drawable.bg_pill_local)
                transportPill.setTextColor(accent)
                transportPill.setText(
                    when {
                        secure -> R.string.session_status_https
                        privateCleartext -> R.string.session_status_lan
                        else -> R.string.session_status_http
                    },
                )
            }
        }
    }

    private companion object {
        private const val MENU_RENAME = 1
        private const val MENU_DELETE = 2
    }
}

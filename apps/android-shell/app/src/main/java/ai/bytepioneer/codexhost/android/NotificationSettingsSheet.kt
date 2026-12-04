package ai.bytepioneer.codexhost.android

import android.graphics.Color
import android.view.LayoutInflater
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import ai.bytepioneer.codexhost.android.core.RemoteNotificationMessage
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import kotlinx.coroutines.launch

internal class NotificationSettingsSheet(
    private val activity: NativeActivity,
    private val requestPermission: ((String) -> Unit) -> Unit,
    private val activeHostForTest: () -> Pair<String, String?>?,
    private val onOpenUrl: (String) -> Unit,
    private val onStateChanged: () -> Unit = {},
) {
    private val contentView: View = LayoutInflater.from(activity).inflate(
        R.layout.sheet_notification_settings,
        FrameLayout(activity),
        false,
    )
    private val permissionStatus: TextView = contentView.findViewById(R.id.notificationPermissionStatus)
    private val masterSwitch: MaterialSwitch = contentView.findViewById(R.id.notificationsMasterSwitch)
    private val openSystemButton: MaterialButton = contentView.findViewById(R.id.notificationsOpenSystemButton)
    private val modeDirectCard: MaterialCardView = contentView.findViewById(R.id.modeDirectCard)
    private val modeDirectBadge: TextView = contentView.findViewById(R.id.modeDirectBadge)
    private val backgroundStatus: TextView = contentView.findViewById(R.id.notificationsBackgroundStatus)
    private val batteryButton: MaterialButton = contentView.findViewById(R.id.notificationsBatteryButton)
    private val modeUnifiedPushCard: MaterialCardView = contentView.findViewById(R.id.modeUnifiedPushCard)
    private val modeUnifiedPushBadge: TextView = contentView.findViewById(R.id.modeUnifiedPushBadge)
    private val unifiedPushStatus: TextView = contentView.findViewById(R.id.notificationsUnifiedPushStatus)
    private val unifiedPushError: TextView = contentView.findViewById(R.id.notificationsUnifiedPushError)
    private val unifiedPushInstalledControls: View = contentView.findViewById(R.id.unifiedPushInstalledControls)
    private val unifiedPushGuideContainer: View = contentView.findViewById(R.id.unifiedPushGuideContainer)
    private val selectDistributorButton: MaterialButton = contentView.findViewById(R.id.upSelectDistributorButton)
    private val resyncButton: MaterialButton = contentView.findViewById(R.id.upResyncButton)
    private val testButton: MaterialButton = contentView.findViewById(R.id.notificationsTestButton)
    private var binding = false
    private val statusListener: () -> Unit = {
        activity.runOnUiThread {
            if (!activity.isFinishing && !activity.isDestroyed && dialog.isShowing) {
                refresh()
            }
        }
    }

    private val dialog = BottomSheetDialog(activity).apply {
        setContentView(contentView)
        window?.setBackgroundDrawableResource(android.R.color.transparent)
        setOnShowListener { dialogInterface ->
            val shown = dialogInterface as? BottomSheetDialog ?: return@setOnShowListener
            shown.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)?.let { sheet ->
                sheet.setBackgroundColor(Color.TRANSPARENT)
                BottomSheetBehavior.from(sheet).apply {
                    skipCollapsed = true
                    state = BottomSheetBehavior.STATE_EXPANDED
                }
            }
            UnifiedPushCoordinator.addStatusListener(statusListener)
            NotificationForegroundService.addStatusListener(statusListener)
        }
        setOnDismissListener {
            UnifiedPushCoordinator.removeStatusListener(statusListener)
            NotificationForegroundService.removeStatusListener(statusListener)
        }
    }

    init {
        masterSwitch.setOnCheckedChangeListener { _, checked ->
            if (binding) return@setOnCheckedChangeListener
            if (!checked) {
                NotificationPreferences.setEnabled(activity, false)
                NotificationRuntime.sync(activity)
                refresh()
                onStateChanged()
                return@setOnCheckedChangeListener
            }
            enableWithPermissionCheck()
        }

        modeDirectCard.setOnClickListener {
            selectMode(NotificationTransportMode.DIRECT_BACKGROUND)
        }

        modeUnifiedPushCard.setOnClickListener {
            val distributors = UnifiedPushCoordinator.listDistributors(activity)
            if (distributors.isEmpty()) {
                activity.tell(R.string.notifications_up_install_hint)
                refresh()
                return@setOnClickListener
            }
            selectMode(NotificationTransportMode.UNIFIED_PUSH)
        }

        selectDistributorButton.setOnClickListener {
            showDistributorPicker()
        }

        resyncButton.setOnClickListener {
            NotificationRuntime.sync(activity)
            refresh()
        }

        contentView.findViewById<MaterialButton>(R.id.upDownloadSunupButton).setOnClickListener {
            onOpenUrl(UnifiedPushCoordinator.SUNUP_RELEASES_URL)
        }
        contentView.findViewById<MaterialButton>(R.id.upDownloadNtfyButton).setOnClickListener {
            onOpenUrl(UnifiedPushCoordinator.NTFY_RELEASES_URL)
        }
        contentView.findViewById<MaterialButton>(R.id.upMoreDistributorsButton).setOnClickListener {
            onOpenUrl(UnifiedPushCoordinator.DISTRIBUTORS_GUIDE_URL)
        }
        contentView.findViewById<MaterialButton>(R.id.upRefreshDistributorsButton).setOnClickListener {
            refresh()
            val found = UnifiedPushCoordinator.listDistributors(activity)
            if (found.isEmpty()) {
                activity.tell(R.string.notifications_up_none_found)
            } else {
                selectMode(NotificationTransportMode.UNIFIED_PUSH)
            }
        }

        openSystemButton.setOnClickListener {
            NotificationCenter.openAppNotificationSettings(activity)
        }

        batteryButton.setOnClickListener {
            NotificationCenter.openBatteryOptimizationSettings(activity)
        }

        testButton.setOnClickListener {
            val host = activeHostForTest()
            if (host == null) {
                activity.tell(R.string.notifications_test_no_host)
                return@setOnClickListener
            }
            if (NotificationPreferences.transportMode(activity) == NotificationTransportMode.UNIFIED_PUSH) {
                testButton.isEnabled = false
                activity.lifecycleScope.launch {
                    val sent = UnifiedPushCoordinator.sendTestPush(activity, host.first)
                    testButton.isEnabled = true
                    activity.tell(if (sent) R.string.notifications_test_sent else R.string.notifications_up_test_pending)
                }
            } else {
                val sent = NotificationCenter.postAlert(
                    context = activity,
                    hostId = host.first,
                    hostName = host.second,
                    message = RemoteNotificationMessage(
                        kind = "test",
                        title = activity.getString(R.string.notifications_test_title),
                        body = activity.getString(R.string.notifications_test_body),
                        tag = "codexhost-test",
                    ),
                )
                activity.tell(if (sent) R.string.notifications_test_sent else R.string.notifications_test_failed)
            }
        }
    }

    val isShowing: Boolean
        get() = dialog.isShowing

    fun show() {
        refresh()
        if (!dialog.isShowing && !activity.isFinishing && !activity.isDestroyed) {
            dialog.show()
        }
    }

    private fun enableWithPermissionCheck(onEnabled: () -> Unit = {}) {
        val currentPermission = NotificationCenter.permissionState(activity)
        when (currentPermission) {
            "granted" -> {
                NotificationPreferences.setEnabled(activity, true)
                onEnabled()
                NotificationRuntime.sync(activity)
                refresh()
                onStateChanged()
            }
            "prompt" -> {
                requestPermission { granted ->
                    if (granted == "granted") {
                        NotificationPreferences.setEnabled(activity, true)
                        onEnabled()
                        NotificationRuntime.sync(activity)
                    } else {
                        NotificationPreferences.setEnabled(activity, false)
                    }
                    refresh()
                    onStateChanged()
                }
            }
            else -> {
                NotificationPreferences.setEnabled(activity, false)
                refresh()
                NotificationCenter.openAppNotificationSettings(activity)
            }
        }
    }

    private fun selectMode(mode: NotificationTransportMode) {
        NotificationPreferences.setTransportMode(activity, mode)
        if (!NotificationPreferences.isEnabled(activity)) {
            enableWithPermissionCheck()
            return
        }
        NotificationRuntime.sync(activity)
        refresh()
        onStateChanged()
    }

    private fun showDistributorPicker() {
        val distributors = UnifiedPushCoordinator.listDistributors(activity)
        if (distributors.isEmpty()) {
            activity.tell(R.string.notifications_up_none_found)
            return
        }
        val currentPkg = UnifiedPushCoordinator.status(activity).selectedDistributor?.packageName
        val labels = distributors.map { it.label }.toTypedArray()
        val checkedIndex = distributors.indexOfFirst { it.packageName == currentPkg }
        MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.notifications_up_choose_distributor)
            .setSingleChoiceItems(labels, checkedIndex) { dialogInterface, which ->
                val chosen = distributors[which]
                NotificationPreferences.setTransportMode(activity, NotificationTransportMode.UNIFIED_PUSH)
                UnifiedPushCoordinator.selectDistributor(activity, chosen.packageName)
                if (!NotificationPreferences.isEnabled(activity)) {
                    enableWithPermissionCheck()
                } else {
                    NotificationForegroundService.sync(activity)
                    refresh()
                    onStateChanged()
                }
                dialogInterface.dismiss()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun dp(value: Int) = (value * activity.resources.displayMetrics.density + 0.5f).toInt()

    fun refresh() {
        binding = true
        try {
            val permission = NotificationCenter.permissionState(activity)
            val enabled = NotificationPreferences.isEnabled(activity) && permission == "granted"
            val mode = NotificationPreferences.transportMode(activity)
            val directActive = enabled && mode == NotificationTransportMode.DIRECT_BACKGROUND
            val upActive = enabled && mode == NotificationTransportMode.UNIFIED_PUSH

            masterSwitch.isChecked = enabled
            openSystemButton.isVisible = permission == "denied"
            testButton.isVisible = enabled

            permissionStatus.setText(
                when {
                    permission == "denied" -> R.string.notifications_permission_denied
                    enabled -> R.string.notifications_permission_enabled
                    else -> R.string.notifications_permission_off
                },
            )

            val activeStroke = ContextCompat.getColor(activity, R.color.brand_emerald)
            val inactiveStroke = ContextCompat.getColor(activity, R.color.border_hairline)
            modeDirectCard.strokeWidth = dp(if (mode == NotificationTransportMode.DIRECT_BACKGROUND) 2 else 1)
            modeDirectCard.strokeColor = if (mode == NotificationTransportMode.DIRECT_BACKGROUND) activeStroke else inactiveStroke
            modeDirectBadge.isVisible = directActive

            modeUnifiedPushCard.strokeWidth = dp(if (mode == NotificationTransportMode.UNIFIED_PUSH) 2 else 1)
            modeUnifiedPushCard.strokeColor = if (mode == NotificationTransportMode.UNIFIED_PUSH) activeStroke else inactiveStroke
            modeUnifiedPushBadge.isVisible = upActive

            val fgStatus = NotificationForegroundService.status()
            backgroundStatus.text = when {
                !directActive -> activity.getString(R.string.notifications_bg_state_paused)
                fgStatus.running && fgStatus.connectedHosts > 0 -> activity.getString(
                    R.string.notification_bg_status_connected,
                    fgStatus.connectedHosts,
                    fgStatus.totalHosts,
                )
                fgStatus.running && fgStatus.totalHosts > 0 -> activity.getString(
                    R.string.notification_bg_status_reconnecting,
                    fgStatus.totalHosts,
                )
                else -> activity.getString(R.string.notification_bg_status_idle)
            }

            val upStatus = UnifiedPushCoordinator.status(activity)
            val hasDistributors = upStatus.distributors.isNotEmpty()
            unifiedPushInstalledControls.isVisible = hasDistributors
            unifiedPushGuideContainer.isVisible = !hasDistributors
            unifiedPushStatus.text = when {
                !hasDistributors -> activity.getString(R.string.notifications_up_status_not_installed)
                upActive && upStatus.selectedDistributor != null -> activity.getString(
                    R.string.notifications_up_status_active,
                    upStatus.selectedDistributor.label,
                    upStatus.registeredHosts,
                    upStatus.totalHosts,
                )
                else -> activity.getString(
                    R.string.notifications_up_status_ready,
                    upStatus.selectedDistributor?.label ?: upStatus.distributors.first().label,
                )
            }
            unifiedPushError.isVisible = upActive && !upStatus.lastError.isNullOrBlank()
            unifiedPushError.text = upStatus.lastError.orEmpty()
        } finally {
            binding = false
        }
    }

    fun dismiss() {
        UnifiedPushCoordinator.removeStatusListener(statusListener)
        NotificationForegroundService.removeStatusListener(statusListener)
        if (dialog.isShowing) dialog.dismiss()
    }
}

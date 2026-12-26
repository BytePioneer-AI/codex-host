package ai.bytepioneer.codexhost.android

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.view.LayoutInflater
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import ai.bytepioneer.codexhost.android.core.AccountApiException
import ai.bytepioneer.codexhost.android.core.AccountDevice
import ai.bytepioneer.codexhost.android.core.AccountSession
import ai.bytepioneer.codexhost.android.core.ComputerListMerger
import ai.bytepioneer.codexhost.android.core.DEFAULT_ACCOUNT_MANAGE_URL
import ai.bytepioneer.codexhost.android.core.DeviceLoginPollResult
import ai.bytepioneer.codexhost.android.core.DevicePairErrorCode
import ai.bytepioneer.codexhost.android.core.DevicePairException
import ai.bytepioneer.codexhost.android.core.HostProfile
import ai.bytepioneer.codexhost.android.core.formatAndroidClientName
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.CircularProgressIndicator
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal object AccountDialogs {
    suspend fun clearAccountCachedHostsAndProfiles(
        activity: NativeActivity,
        keepUserId: String? = null,
    ) {
        val hostStore = HostStore.getInstance(activity.applicationContext)
        val removedIds = withContext(Dispatchers.IO) {
            runCatching { hostStore.clearAccountCachedHosts(keepUserId = keepUserId) }
                .getOrDefault(emptyList())
        }
        if (removedIds.isEmpty()) return
        if (!BrowserBoundary.supported()) return
        runCatching {
            BrowserBoundary.initialize(ContextCompat.getMainExecutor(activity))
            for (targetId in removedIds) {
                BrowserBoundary.deleteProfileData(activity.applicationContext, targetId)
            }
        }
    }

    fun showDeviceLoginDialog(
        activity: NativeActivity,
        openUrl: (String) -> Unit,
        onSignedIn: (AccountSession) -> Unit,
    ) {
        val accountStore = AccountStore.getInstance(activity)
        val view = LayoutInflater.from(activity).inflate(
            R.layout.dialog_device_login,
            FrameLayout(activity),
            false,
        )
        val codeCard: View = view.findViewById(R.id.deviceCodeCard)
        val codeText: TextView = view.findViewById(R.id.deviceUserCodeText)
        val copyButton: MaterialButton = view.findViewById(R.id.copyCodeButton)
        val progress: CircularProgressIndicator = view.findViewById(R.id.loginProgress)
        val statusText: TextView = view.findViewById(R.id.loginStatusText)
        val openBrowserButton: MaterialButton = view.findViewById(R.id.openBrowserLoginButton)
        val retryButton: MaterialButton = view.findViewById(R.id.retryLoginButton)

        var verificationUrl: String? = null
        var activeUserCode: String? = null
        var pollJob: Job? = null

        val dialog: AlertDialog = MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.account_sign_in_title)
            .setView(view)
            .setNegativeButton(android.R.string.cancel, null)
            .create()

        copyButton.setOnClickListener {
            val code = activeUserCode ?: return@setOnClickListener
            val clipboard = activity.getSystemService(ClipboardManager::class.java)
            clipboard?.setPrimaryClip(ClipData.newPlainText("CodexHost Code", code))
            activity.tell(R.string.account_code_copied)
        }

        openBrowserButton.setOnClickListener {
            verificationUrl?.let(openUrl)
        }

        fun showError(messageRes: Int) {
            progress.isVisible = false
            openBrowserButton.isVisible = false
            retryButton.isVisible = true
            statusText.setText(messageRes)
        }

        fun startFlow() {
            pollJob?.cancel()
            codeCard.isVisible = false
            openBrowserButton.isVisible = false
            retryButton.isVisible = false
            progress.isVisible = true
            statusText.setText(R.string.account_login_starting)

            pollJob = activity.lifecycleScope.launch {
                try {
                    val clientName = formatAndroidClientName(Build.MANUFACTURER, Build.MODEL)
                    val start = withContext(Dispatchers.IO) {
                        accountStore.apiClient.startDeviceLogin(clientName = clientName)
                    }
                    if (!dialog.isShowing || activity.isFinishing || activity.isDestroyed) return@launch

                    activeUserCode = start.userCode
                    verificationUrl = start.verificationUriComplete
                    codeText.text = start.userCode
                    codeCard.isVisible = true
                    openBrowserButton.isVisible = true
                    statusText.setText(R.string.account_login_waiting)
                    openUrl(start.verificationUriComplete)

                    var intervalMs = (start.interval.coerceAtLeast(2L)) * 1000L
                    val deadlineMs = System.currentTimeMillis() + (start.expiresIn.coerceAtLeast(30L) * 1000L)

                    while (System.currentTimeMillis() < deadlineMs && dialog.isShowing) {
                        val remainingMs = deadlineMs - System.currentTimeMillis()
                        if (remainingMs <= 0L) break
                        delay(minOf(intervalMs, remainingMs))

                        val result = withContext(Dispatchers.IO) {
                            runCatching { accountStore.apiClient.pollDeviceLogin(start.deviceCode) }
                                .getOrElse { error ->
                                    if (error is AccountApiException && error.httpStatus != null && error.httpStatus in 400..499) {
                                        throw error
                                    }
                                    DeviceLoginPollResult.Pending
                                }
                        }

                        if (!dialog.isShowing || activity.isFinishing || activity.isDestroyed) return@launch

                        when (result) {
                            DeviceLoginPollResult.Pending -> Unit
                            DeviceLoginPollResult.SlowDown -> intervalMs += 5_000L
                            DeviceLoginPollResult.Expired -> {
                                showError(R.string.account_login_expired)
                                return@launch
                            }
                            DeviceLoginPollResult.Denied -> {
                                showError(R.string.account_login_denied)
                                return@launch
                            }
                            is DeviceLoginPollResult.Approved -> {
                                // Clear any stale auto-cached credentials from a previous account.
                                clearAccountCachedHostsAndProfiles(
                                    activity = activity,
                                    keepUserId = result.session.user.id,
                                )
                                OnboardingPrefs.markCompleted(activity)
                                dialog.dismiss()
                                onSignedIn(result.session)
                                return@launch
                            }
                        }
                    }

                    if (dialog.isShowing) {
                        showError(R.string.account_login_expired)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    if (dialog.isShowing) {
                        showError(R.string.account_login_failed)
                    }
                }
            }
        }

        retryButton.setOnClickListener { startFlow() }
        dialog.setOnDismissListener { pollJob?.cancel() }
        dialog.show()
        startFlow()
    }

    fun showAccountManageDialog(
        activity: NativeActivity,
        session: AccountSession,
        openUrl: (String) -> Unit,
        onSignedOut: () -> Unit,
    ) {
        val accountStore = AccountStore.getInstance(activity)
        val view = LayoutInflater.from(activity).inflate(
            R.layout.dialog_account_manage,
            FrameLayout(activity),
            false,
        )
        val user = session.user
        view.findViewById<TextView>(R.id.accountAvatarInitial).text = user.badgeInitial
        view.findViewById<TextView>(R.id.accountDisplayName).text = user.displayName

        val emailView = view.findViewById<TextView>(R.id.accountEmail)
        val email = user.email?.trim().orEmpty()
        emailView.isVisible = email.isNotEmpty()
        emailView.text = email

        val tierView = view.findViewById<TextView>(R.id.accountTierBadge)
        val tier = user.tier?.trim().orEmpty()
        tierView.isVisible = tier.isNotEmpty()
        tierView.text = tier.uppercase(Locale.ROOT)

        val providersContainer = view.findViewById<View>(R.id.accountProvidersRow)
        val providersValue = view.findViewById<TextView>(R.id.accountProvidersValue)
        if (user.providers.isNotEmpty()) {
            providersContainer.isVisible = true
            providersValue.text = user.providers.joinToString(" · ") { formatProviderName(it) }
        } else {
            providersContainer.isVisible = false
        }

        val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.account_manage_title)
            .setView(view)
            .setNegativeButton(android.R.string.ok, null)
            .create()

        view.findViewById<MaterialButton>(R.id.manageAccountWebButton).setOnClickListener {
            dialog.dismiss()
            openUrl(DEFAULT_ACCOUNT_MANAGE_URL)
        }

        val signOutButton = view.findViewById<MaterialButton>(R.id.signOutAccountButton)
        signOutButton.setOnClickListener {
            signOutButton.isEnabled = false
            activity.lifecycleScope.launch {
                withContext(Dispatchers.IO) {
                    runCatching { accountStore.apiClient.logout() }
                }
                // Always clear account-auto-cached credentials on sign-out while preserving manual QR hosts.
                clearAccountCachedHostsAndProfiles(activity = activity, keepUserId = null)
                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    activity.tell(R.string.account_signed_out_toast)
                    onSignedOut()
                }
            }
        }

        dialog.show()
    }

    fun startDirectConnectAndOpen(
        activity: NativeActivity,
        targetDevice: AccountDevice,
        onAuthExpired: () -> Unit,
        onConnected: (HostProfile) -> Unit,
        onScanQrFallback: (() -> Unit)? = null,
    ): Job {
        val accountStore = AccountStore.getInstance(activity)
        val hostStore = HostStore.getInstance(activity)

        val view = LayoutInflater.from(activity).inflate(
            R.layout.dialog_e2ee_pairing,
            FrameLayout(activity),
            false,
        )
        val messageText: TextView = view.findViewById(R.id.pairingProgressMessage)
        val sasContainer: View = view.findViewById(R.id.pairingSasContainer)

        messageText.setText(R.string.account_pairing_connecting)
        sasContainer.isVisible = false

        var connectJob: Job? = null
        val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(targetDevice.name)
            .setView(view)
            .setCancelable(false)
            .setNegativeButton(android.R.string.cancel) { _, _ ->
                connectJob?.cancel()
            }
            .create()
        dialog.setOnCancelListener { connectJob?.cancel() }
        dialog.show()

        connectJob = activity.lifecycleScope.launch {
            try {
                val currentUserId = runCatching { accountStore.loadSession()?.user?.id }.getOrNull()
                val clientName = formatAndroidClientName(Build.MANUFACTURER, Build.MODEL)
                val result = accountStore.directConnector.connect(
                    device = targetDevice,
                    clientName = clientName,
                )

                val savedProfile = withContext(Dispatchers.IO) {
                    val existing = ComputerListMerger.findExistingProfileForPairing(
                        localHosts = hostStore.listStored(),
                        accountDeviceId = targetDevice.deviceId,
                        accountUserId = currentUserId,
                        payload = result.payload,
                    )
                    val (profile, token) = result.payload.toHostProfileAndToken(
                        existingProfile = existing,
                        accountDeviceId = targetDevice.deviceId,
                        accountUserId = currentUserId,
                        shareFingerprint = targetDevice.shareFingerprint,
                    )
                    hostStore.save(profile, token, pruneDistinctKeyOfficialDuplicates = true)
                    profile
                }

                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    onConnected(savedProfile)
                }
            } catch (cancelled: CancellationException) {
                if (dialog.isShowing) dialog.dismiss()
                throw cancelled
            } catch (error: DevicePairException) {
                if (dialog.isShowing) dialog.dismiss()
                if (activity.isFinishing || activity.isDestroyed) return@launch
                when (error.code) {
                    DevicePairErrorCode.AUTH_EXPIRED -> {
                        clearAccountCachedHostsAndProfiles(activity = activity, keepUserId = null)
                        activity.tell(R.string.account_session_expired)
                        onAuthExpired()
                    }
                    DevicePairErrorCode.HOST_SIGNATURE_INVALID -> {
                        MaterialAlertDialogBuilder(activity)
                            .setTitle(targetDevice.name)
                            .setMessage(R.string.account_direct_sig_invalid)
                            .setPositiveButton(android.R.string.ok, null)
                            .show()
                    }
                    DevicePairErrorCode.HOST_KEY_MISSING -> {
                        showFallbackDialog(
                            activity = activity,
                            title = targetDevice.name,
                            messageRes = R.string.account_direct_host_key_missing,
                            onScanQrFallback = onScanQrFallback,
                        )
                    }
                    DevicePairErrorCode.NO_ENTRY -> {
                        showFallbackDialog(
                            activity = activity,
                            title = targetDevice.name,
                            messageRes = R.string.account_computer_not_shareable_toast,
                            onScanQrFallback = onScanQrFallback,
                        )
                    }
                    DevicePairErrorCode.REJECTED -> {
                        showFallbackDialog(
                            activity = activity,
                            title = targetDevice.name,
                            messageRes = R.string.account_pairing_rejected,
                            onScanQrFallback = onScanQrFallback,
                        )
                    }
                    DevicePairErrorCode.HOST_UNREACHABLE,
                    DevicePairErrorCode.TICKET_INVALID,
                    DevicePairErrorCode.NETWORK,
                    DevicePairErrorCode.FAILED,
                    -> {
                        val messageRes = if (error.code == DevicePairErrorCode.HOST_UNREACHABLE) {
                            R.string.account_direct_unreachable
                        } else {
                            R.string.account_pairing_failed
                        }
                        MaterialAlertDialogBuilder(activity)
                            .setTitle(targetDevice.name)
                            .setMessage(messageRes)
                            .setNegativeButton(android.R.string.cancel, null)
                            .setPositiveButton(R.string.retry) { _, _ ->
                                startDirectConnectAndOpen(
                                    activity = activity,
                                    targetDevice = targetDevice,
                                    onAuthExpired = onAuthExpired,
                                    onConnected = onConnected,
                                    onScanQrFallback = onScanQrFallback,
                                )
                            }
                            .show()
                    }
                }
            } catch (_: Exception) {
                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    MaterialAlertDialogBuilder(activity)
                        .setTitle(targetDevice.name)
                        .setMessage(R.string.account_pairing_failed)
                        .setNegativeButton(android.R.string.cancel, null)
                        .setPositiveButton(R.string.retry) { _, _ ->
                            startDirectConnectAndOpen(
                                activity = activity,
                                targetDevice = targetDevice,
                                onAuthExpired = onAuthExpired,
                                onConnected = onConnected,
                                onScanQrFallback = onScanQrFallback,
                            )
                        }
                        .show()
                }
            }
        }
        return connectJob
    }

    fun showFallbackDialog(
        activity: NativeActivity,
        title: String,
        messageRes: Int,
        onScanQrFallback: (() -> Unit)? = null,
    ) {
        val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .setMessage(messageRes)
            .setNegativeButton(android.R.string.ok, null)
        if (onScanQrFallback != null) {
            builder.setPositiveButton(R.string.add_host) { _, _ -> onScanQrFallback() }
        }
        builder.show()
    }

    private fun formatProviderName(raw: String): String = when (raw.trim().lowercase(Locale.ROOT)) {
        "github" -> "GitHub"
        "google" -> "Google"
        "apple" -> "Apple"
        "email", "magic_link", "password" -> "Email"
        else -> raw.trim().replaceFirstChar {
            if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString()
        }
    }
}

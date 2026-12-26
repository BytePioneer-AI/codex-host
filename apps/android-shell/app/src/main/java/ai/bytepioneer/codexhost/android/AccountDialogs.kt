package ai.bytepioneer.codexhost.android

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.view.LayoutInflater
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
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
import ai.bytepioneer.codexhost.android.core.PairProgress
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
                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    activity.tell(R.string.account_signed_out_toast)
                    onSignedOut()
                }
            }
        }

        dialog.show()
    }

    fun startAutoPairAndOpen(
        activity: NativeActivity,
        targetDevice: AccountDevice,
        onAuthExpired: () -> Unit,
        onPaired: (HostProfile) -> Unit,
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
        val sasCodeText: TextView = view.findViewById(R.id.pairingSasCode)

        messageText.text = activity.getString(R.string.account_pairing_connecting)
        sasContainer.isVisible = false

        var pairJob: Job? = null
        val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(targetDevice.name)
            .setView(view)
            .setCancelable(false)
            .setNegativeButton(android.R.string.cancel) { _, _ ->
                pairJob?.cancel()
            }
            .create()
        dialog.setOnCancelListener { pairJob?.cancel() }
        dialog.show()

        pairJob = activity.lifecycleScope.launch {
            try {
                val fromName = formatAndroidClientName(Build.MANUFACTURER, Build.MODEL)
                val result = accountStore.pairer.pairWithDevice(
                    targetDeviceId = targetDevice.deviceId,
                    fromName = fromName,
                    targetRelayHostId = targetDevice.relayHostId,
                    targetRelayUrl = targetDevice.relayUrl,
                    supportsRelayAccountPair = targetDevice.supportsAccountPair,
                    supportsSignalPair = targetDevice.supportsSignalPair,
                    onProgress = { progress ->
                        if (progress is PairProgress.Verifying && dialog.isShowing) {
                            sasCodeText.text = progress.sasCode
                            sasContainer.isVisible = true
                            messageText.setText(R.string.account_pairing_verifying_sas)
                        }
                    },
                )

                val savedProfile = withContext(Dispatchers.IO) {
                    val existing = ComputerListMerger.findExistingProfileForPairing(
                        localHosts = hostStore.listStored(),
                        accountDeviceId = targetDevice.deviceId,
                        payload = result.payload,
                    )
                    val (profile, token) = result.payload.toHostProfileAndToken(
                        existingProfile = existing,
                        accountDeviceId = targetDevice.deviceId,
                        shareFingerprint = targetDevice.shareFingerprint,
                    )
                    hostStore.save(profile, token, pruneDistinctKeyOfficialDuplicates = true)
                    profile
                }

                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    onPaired(savedProfile)
                }
            } catch (cancelled: CancellationException) {
                if (dialog.isShowing) dialog.dismiss()
                throw cancelled
            } catch (error: DevicePairException) {
                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    when (error.code) {
                        DevicePairErrorCode.AUTH_EXPIRED -> {
                            activity.tell(R.string.account_session_expired)
                            onAuthExpired()
                        }
                        DevicePairErrorCode.REJECTED -> activity.tell(R.string.account_pairing_rejected)
                        DevicePairErrorCode.EXPIRED -> activity.tell(R.string.account_pairing_timeout)
                        DevicePairErrorCode.NETWORK,
                        DevicePairErrorCode.FAILED,
                        -> activity.tell(R.string.account_pairing_failed)
                    }
                }
            } catch (_: Exception) {
                if (dialog.isShowing) dialog.dismiss()
                if (!activity.isFinishing && !activity.isDestroyed) {
                    activity.tell(R.string.account_pairing_failed)
                }
            }
        }
        return pairJob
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

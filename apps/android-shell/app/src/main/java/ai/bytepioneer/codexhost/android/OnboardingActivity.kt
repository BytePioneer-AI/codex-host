package ai.bytepioneer.codexhost.android

import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.addCallback
import androidx.core.app.NotificationManagerCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import ai.bytepioneer.codexhost.android.core.OnboardingPolicy.Step
import com.google.android.material.button.MaterialButton

internal class OnboardingActivity : NativeActivity() {
    private val accountStore by lazy { AccountStore.getInstance(applicationContext) }
    private lateinit var scroll: ScrollView
    private lateinit var artwork: View
    private lateinit var primary: MaterialButton
    private lateinit var skipLoginButton: MaterialButton
    private lateinit var alerts: MaterialButton
    private var step = Step.WELCOME

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_onboarding)
        scroll = findViewById(R.id.onboardingScroll)
        artwork = findViewById(R.id.onboardingArtwork)
        primary = findViewById(R.id.onboardingPrimary)
        skipLoginButton = findViewById(R.id.skipLoginButton)
        alerts = findViewById(R.id.enableAlertsButton)
        installEdgeToEdge(scroll, findViewById(R.id.topBar), findViewById(R.id.onboardingContent))
        scroll.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> resizeArtwork() }

        for (id in listOf(R.id.encryptedLabel, R.id.localLabel)) {
            val label = findViewById<TextView>(id)
            val icon = label.compoundDrawablesRelative[0] ?: continue
            icon.setBounds(0, 0, dp(16), dp(16))
            label.setCompoundDrawablesRelative(icon, null, null, null)
        }

        findViewById<View>(R.id.skipButton).setOnClickListener { complete() }
        findViewById<View>(R.id.backButton).setOnClickListener { goBack() }
        onBackPressedDispatcher.addCallback(this) { goBack() }
        primary.setOnClickListener {
            MobileHaptics.impact(it)
            if (step == Step.WELCOME) {
                if (isSignedIn()) {
                    showStep(Step.CONNECT)
                } else {
                    AccountDialogs.showDeviceLoginDialog(
                        activity = this,
                        openUrl = ::openInBrowser,
                        onSignedIn = { complete() },
                    )
                }
            } else {
                pair(manual = false)
            }
        }
        skipLoginButton.setOnClickListener {
            MobileHaptics.impact(it)
            showStep(Step.CONNECT)
        }
        findViewById<View>(R.id.manualButton).setOnClickListener { pair(manual = true) }
        alerts.setOnClickListener {
            notificationSettings.requestEnable()
            refreshAlerts()
        }

        val restored = savedInstanceState?.getString(STEP)
        showStep(Step.entries.firstOrNull { it.name == restored } ?: Step.WELCOME)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString(STEP, step.name)
        super.onSaveInstanceState(outState)
    }

    override fun onResume() {
        super.onResume()
        refreshAlerts()
        if (step == Step.WELCOME) {
            updateWelcomeButtons()
        }
    }

    private fun isSignedIn(): Boolean = runCatching { accountStore.loadSession() != null }.getOrDefault(false)

    private fun updateWelcomeButtons() {
        val signedIn = isSignedIn()
        skipLoginButton.isVisible = !signedIn
        primary.setText(if (signedIn) R.string.onboarding_start else R.string.account_sign_in_cta)
        primary.setIconResource(if (signedIn) R.drawable.ic_laptop else R.drawable.ic_account)
    }

    private fun refreshAlerts() {
        val allowed = NotificationManagerCompat.from(this).areNotificationsEnabled()
        val enabled = allowed && TaskNotifications.enabled(this)
        alerts.setText(
            when {
                enabled -> R.string.onboarding_enabled
                allowed || notificationSettings.canRequestPermission() -> R.string.onboarding_enable
                else -> R.string.notify_channel_settings
            },
        )
        alerts.isEnabled = !enabled
        alerts.isClickable = !enabled
    }

    private fun showStep(value: Step) {
        step = value
        val welcome = value == Step.WELCOME
        findViewById<View>(R.id.skipButton).isVisible = welcome
        findViewById<View>(R.id.backButton).isVisible = !welcome
        findViewById<View>(R.id.agentBadges).isVisible = welcome
        findViewById<View>(R.id.welcomeContent).isVisible = welcome
        findViewById<View>(R.id.connectContent).isVisible = !welcome
        findViewById<View>(R.id.manualButton).isVisible = !welcome
        findViewById<View>(R.id.onboardingProgress).apply {
            scaleX = if (welcome) 1f else -1f
            updateLayoutParams<FrameLayout.LayoutParams> {
                gravity = if (welcome) Gravity.START else Gravity.END
            }
        }
        findViewById<ImageView>(R.id.onboardingImage).setImageResource(
            if (welcome) R.drawable.onboarding_hero else R.drawable.onboarding_connect,
        )
        if (welcome) {
            updateWelcomeButtons()
        } else {
            skipLoginButton.isVisible = false
            primary.setText(R.string.onboarding_scan)
            primary.setIconResource(R.drawable.ic_qr_scan)
        }
        if (scroll.isLaidOut) {
            resizeArtwork()
            scroll.scrollTo(0, 0)
            scroll.alpha = 0.4f
            scroll.animate().alpha(1f).setDuration(200).start()
        }
    }

    private fun resizeArtwork() {
        // Keep the subjects in frame on wide screens, where the page can scroll vertically.
        val width = scroll.width - scroll.paddingLeft - scroll.paddingRight
        val height = if (step == Step.WELCOME) {
            maxOf(scroll.height * 0.45f, width * 0.68f)
        } else {
            maxOf(scroll.height * 0.33f, width * 0.56f)
        }.toInt()
        if (artwork.layoutParams.height != height) artwork.updateLayoutParams { this.height = height }
    }

    private fun goBack() {
        val previous = step.previous()
        if (previous != null) showStep(previous) else complete()
    }

    private fun complete() {
        OnboardingPrefs.markCompleted(this)
        finish()
    }

    private fun pair(manual: Boolean) {
        OnboardingPrefs.markCompleted(this)
        startActivity(PairHostActivity.intent(this, startInManualMode = manual))
        finish()
    }

    private companion object {
        const val STEP = "step"
    }
}

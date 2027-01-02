package ai.bytepioneer.codexhost.android

import android.app.Activity
import android.content.Intent

/** Keep the app task rooted at a stable component, even when the launcher alias changes. */
internal open class LauncherActivity : Activity() {
    // Android 12 registers this activity for splash theme updates after onCreate returns.
    override fun onStart() {
        super.onStart()
        val icon = LauncherIcons.resolveForLaunch(this, intent.component)
        val main = Intent.makeMainActivity(icon.mainComponent(this))
        main.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        startActivity(main)
        finish()
    }
}

internal class WhiteLauncherActivity : LauncherActivity()
internal class WaveLauncherActivity : LauncherActivity()
internal class MidnightLauncherActivity : LauncherActivity()

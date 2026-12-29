package ai.bytepioneer.codexhost.android

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle

/** Keep the app task rooted at a stable component, even when the launcher alias changes. */
internal class LauncherActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        LauncherIcons.repair(this, intent.component)
        val main = Intent.makeMainActivity(ComponentName(this, ComputersActivity::class.java))
        main.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        startActivity(main)
        finish()
    }
}

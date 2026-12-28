package ai.bytepioneer.codexhost.android

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.annotation.DrawableRes
import androidx.annotation.MainThread
import androidx.annotation.StringRes

internal enum class LauncherIcon(val alias: String, @StringRes val title: Int, @DrawableRes val icon: Int) {
    CLASSIC("HostListActivity", R.string.launcher_icon_obsidian, R.mipmap.ic_launcher),
    WHITE("LauncherOtterWhite", R.string.launcher_icon_white, R.mipmap.ic_launcher_otter_white),
    WAVE("LauncherOtterWave", R.string.launcher_icon_wave, R.mipmap.ic_launcher_otter_wave),
    MIDNIGHT("LauncherOtterMidnight", R.string.launcher_icon_midnight, R.mipmap.ic_launcher_otter_midnight),
    ;

    // The manifest's class prefix is independent of an applicationId suffix.
    fun component(context: Context) = ComponentName(context, "ai.bytepioneer.codexhost.android.$alias")

    val enabledByDefault get() = this == CLASSIC

    fun setting(enabled: Boolean): Int = when {
        enabled == enabledByDefault -> PackageManager.COMPONENT_ENABLED_STATE_DEFAULT
        enabled -> PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        else -> PackageManager.COMPONENT_ENABLED_STATE_DISABLED
    }
}

/** PackageManager owns this device's choice, independently of pairings and WebView storage. */
@MainThread
internal object LauncherIcons {
    fun active(context: Context): List<LauncherIcon> = LauncherIcon.entries.filter { icon ->
        when (context.packageManager.getComponentEnabledSetting(icon.component(context))) {
            PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> icon.enabledByDefault
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
            else -> false
        }
    }

    // A pre-33 process can stop between the two writes. Keep the entry the user launched.
    fun repair(context: Context, launched: ComponentName?) {
        runCatching {
            val enabled = active(context)
            if (enabled.size != 1) {
                val keep = enabled.find { it.component(context) == launched }
                select(context, keep ?: enabled.firstOrNull() ?: LauncherIcon.CLASSIC)
            }
        }
    }

    fun select(context: Context, target: LauncherIcon) {
        val manager = context.packageManager
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            selectSequentially(target, { active(context) }) { icon, state ->
                manager.setComponentEnabledSetting(icon.component(context), state, PackageManager.DONT_KILL_APP)
            }
            return
        }
        val enabled = active(context)
        val changes = buildList {
            if (target !in enabled) add(target)
            addAll(enabled - target)
        }
        if (changes.isEmpty()) return
        manager.setComponentEnabledSettings(changes.map { icon ->
            PackageManager.ComponentEnabledSetting(
                icon.component(context), icon.setting(icon == target), PackageManager.DONT_KILL_APP,
            )
        })
        check(active(context).singleOrNull() == target)
    }

    // Older systems can only change one component at a time.
    internal fun selectSequentially(
        target: LauncherIcon,
        active: () -> List<LauncherIcon>,
        write: (LauncherIcon, Int) -> Unit,
    ) {
        val previous = active()
        try {
            if (target !in previous) write(target, target.setting(true))
            for (old in previous - target) {
                check(target in active())
                write(old, old.setting(false))
            }
            check(active().singleOrNull() == target)
        } catch (failure: RuntimeException) {
            // Undo only a newly added entry, and only if an original still works.
            if (target !in previous) runCatching {
                val remaining = active()
                if (target in remaining && remaining.any { it in previous }) {
                    write(target, target.setting(false))
                }
            }
            throw failure
        }
    }
}

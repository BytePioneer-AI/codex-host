package ai.bytepioneer.codexhost.android

import android.content.pm.PackageManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class LauncherIconsTest {
    private val enabled = mutableSetOf(LauncherIcon.CLASSIC)

    private fun write(icon: LauncherIcon, state: Int) {
        val visible = when (state) {
            PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> icon == LauncherIcon.CLASSIC
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED -> false
            else -> error("Unexpected component state")
        }
        if (visible) enabled.add(icon) else enabled.remove(icon)
        check(enabled.isNotEmpty()) { "The app lost its last launcher entry" }
    }

    @Test
    fun sequentialSwitchKeepsALauncherAcrossChangesAndRepairsInterruptedSwitches() {
        for (target in listOf(LauncherIcon.WAVE, LauncherIcon.WHITE, LauncherIcon.CLASSIC)) {
            LauncherIcons.selectSequentially(target, enabled::toList, ::write)
            assertEquals(setOf(target), enabled)
        }
        enabled.add(LauncherIcon.MIDNIGHT)
        LauncherIcons.selectSequentially(LauncherIcon.MIDNIGHT, enabled::toList, ::write)
        assertEquals(setOf(LauncherIcon.MIDNIGHT), enabled)
    }

    @Test
    fun ignoredEnableLeavesTheOriginalEntryAvailable() {
        assertThrows(IllegalStateException::class.java) {
            LauncherIcons.selectSequentially(LauncherIcon.WAVE, enabled::toList) { icon, state ->
                if (icon != LauncherIcon.WAVE) write(icon, state)
            }
        }
        assertEquals(setOf(LauncherIcon.CLASSIC), enabled)
    }

    @Test
    fun rejectedRemovalRestoresTheOriginalSingleEntry() {
        assertThrows(SecurityException::class.java) {
            LauncherIcons.selectSequentially(LauncherIcon.WAVE, enabled::toList) { icon, state ->
                if (icon == LauncherIcon.CLASSIC) throw SecurityException()
                write(icon, state)
            }
        }
        assertEquals(setOf(LauncherIcon.CLASSIC), enabled)
    }

    @Test
    fun failureAfterRemovalCannotDisableTheLastWorkingEntry() {
        assertThrows(SecurityException::class.java) {
            LauncherIcons.selectSequentially(LauncherIcon.WAVE, enabled::toList) { icon, state ->
                write(icon, state)
                if (icon == LauncherIcon.CLASSIC) throw SecurityException()
            }
        }
        assertEquals(setOf(LauncherIcon.WAVE), enabled)
    }
}

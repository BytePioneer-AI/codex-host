package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebChromeThemeTest {
    @Test
    fun parsesHexAndRgbColorsForDarkAndLightSystemBars() {
        val darkRgb = WebChromeThemeParser.parse("rgb(21, 21, 23)")
        assertEquals(WebChromeTheme(0xFF151517.toInt(), lightSystemBars = false), darkRgb)

        val customDarkHex = WebChromeThemeParser.parse("#0a0a0c")
        assertEquals(WebChromeTheme(0xFF0A0A0C.toInt(), lightSystemBars = false), customDarkHex)

        val lightHexShort = WebChromeThemeParser.parse("#fff")
        assertEquals(WebChromeTheme(0xFFFFFFFF.toInt(), lightSystemBars = true), lightHexShort)

        val lightCss4SpaceRgb = WebChromeThemeParser.parse("rgb(246 247 249 / 1)")
        assertEquals(WebChromeTheme(0xFFF6F7F9.toInt(), lightSystemBars = true), lightCss4SpaceRgb)
    }

    @Test
    fun fallsBackToDarkOrLightDefaultsWhenColorIsTransparentOrMissing() {
        val transparentWithDarkHint = WebChromeThemeParser.parse("rgba(0, 0, 0, 0)", darkHint = true)
        assertEquals(
            WebChromeTheme(WebChromeThemeParser.DEFAULT_DARK_BACKGROUND, lightSystemBars = false),
            transparentWithDarkHint,
        )

        val blankWithLightHint = WebChromeThemeParser.parse("   ", darkHint = false)
        assertEquals(
            WebChromeTheme(WebChromeThemeParser.DEFAULT_LIGHT_BACKGROUND, lightSystemBars = true),
            blankWithLightHint,
        )

        assertNull(WebChromeThemeParser.parse("transparent", darkHint = null))
        assertNull(WebChromeThemeParser.parse("not-a-color", darkHint = null))
    }

    @Test
    fun compositesSemiTransparentColorsOntoFallbackBackdrop() {
        val compositedOnDark = WebChromeThemeParser.parse("rgba(255, 255, 255, 0.2)", darkHint = true)
        assertEquals(0xFF444445.toInt(), compositedOnDark?.backgroundColor)
        assertFalse(compositedOnDark!!.lightSystemBars)

        val compositedOnLight = WebChromeThemeParser.parse("rgba(0, 0, 0, 20%)", darkHint = false)
        assertEquals(0xFFCCCCCC.toInt(), compositedOnLight?.backgroundColor)
        assertTrue(compositedOnLight!!.lightSystemBars)
    }

    @Test
    fun derivesIconContrastFromColorLuminanceRatherThanHintAlone() {
        val brightSurfaceWithDarkHint = WebChromeThemeParser.parse("#f5f5f5", darkHint = true)
        assertEquals(0xFFF5F5F5.toInt(), brightSurfaceWithDarkHint?.backgroundColor)
        assertTrue(brightSurfaceWithDarkHint!!.lightSystemBars)

        val darkSurfaceWithLightHint = WebChromeThemeParser.parse("#101218", darkHint = false)
        assertEquals(0xFF101218.toInt(), darkSurfaceWithLightHint?.backgroundColor)
        assertFalse(darkSurfaceWithLightHint!!.lightSystemBars)
    }

    @Test
    fun themeSyncScriptIgnoresIframesBeforeMarkingInstalledOrCallingBridge() {
        val script = WebChromeThemeSyncScript.SCRIPT
        val topGuardIndex = script.indexOf("if (window.top !== window) return;")
        val installedFlagIndex = script.indexOf("__codexhostAndroidThemeSyncInstalled")
        val bridgeCallIndex = script.indexOf("updateSystemBarsTheme")

        assertTrue("Expected top-window guard in theme sync script", topGuardIndex >= 0)
        assertTrue("Expected top-window guard before installed flag", topGuardIndex < installedFlagIndex)
        assertTrue("Expected top-window guard before bridge call", topGuardIndex < bridgeCallIndex)
    }

    @Test
    fun themeSyncScriptSkipsTitleOnlyHeadMutations() {
        val script = WebChromeThemeSyncScript.SCRIPT
        assertTrue("Expected title-only mutation filter", script.contains("isTitleOnlyMutation"))
        assertTrue("Expected observer to route through mutation filter", script.contains("new MutationObserver(onMutations)"))
    }

    @Test
    fun discardsStaleWebViewThemeCallbacksAcrossHostSwitchAndReconnect() {
        val state = WebChromeThemeSessionState()
        val oldDarkTheme = WebChromeTheme(0xFF151517.toInt(), lightSystemBars = false)
        val staleTheme = WebChromeTheme(0xFF0A0A0C.toInt(), lightSystemBars = false)
        val newLightTheme = WebChromeTheme(0xFFFFFFFF.toInt(), lightSystemBars = true)

        val gen1 = state.beginSession()
        assertEquals(oldDarkTheme, state.onThemeReported(gen1, oldDarkTheme, coverVisible = false))
        assertTrue(state.hasAppliedTheme)

        // Switching hosts closes the old WebView and resets chrome to native before creating a new WebView.
        state.invalidateSession()
        assertTrue(state.resetToNative())
        assertFalse(state.hasAppliedTheme)
        assertNull(state.onThemeReported(gen1, staleTheme, coverVisible = true))

        val gen2 = state.beginSession()
        // Late callback posted from the replaced WebView must not pollute pending or applied state.
        assertNull(state.onThemeReported(gen1, staleTheme, coverVisible = true))
        assertNull(state.onThemeReported(gen1, staleTheme, coverVisible = false))
        assertNull(state.onPageCommitVisible(gen2))
        assertFalse(state.hasAppliedTheme)

        // Active WebView queues while cover is visible and applies once when the page commits visible.
        assertNull(state.onThemeReported(gen2, newLightTheme, coverVisible = true))
        assertFalse(state.hasAppliedTheme)
        assertEquals(newLightTheme, state.onPageCommitVisible(gen2))
        assertTrue(state.hasAppliedTheme)
        // Pending theme is cleared after commit and identical subsequent reports are deduped.
        assertNull(state.onPageCommitVisible(gen2))
        assertNull(state.onThemeReported(gen2, newLightTheme, coverVisible = false))
    }

    @Test
    fun usesPageBackgroundForLightNavigationBarOnApi26Through28WithoutContrastInversion() {
        val lightCanvas = 0xFFFFFFFF.toInt()
        val darkCanvas = 0xFF151517.toInt()

        for (sdkInt in listOf(26, 27, 28)) {
            assertTrue(SystemBarAppearancePolicy.supportsLightNavigationBarIcons(sdkInt))
            assertEquals(
                SystemBarWindowColors(
                    statusBarColor = SystemBarAppearancePolicy.TRANSPARENT_COLOR,
                    navigationBarColor = lightCanvas,
                ),
                SystemBarAppearancePolicy.resolveLegacyWindowColors(
                    sdkInt = sdkInt,
                    lightSystemBars = true,
                    backgroundColor = lightCanvas,
                ),
            )
            assertEquals(
                SystemBarWindowColors(
                    statusBarColor = SystemBarAppearancePolicy.TRANSPARENT_COLOR,
                    navigationBarColor = darkCanvas,
                ),
                SystemBarAppearancePolicy.resolveLegacyWindowColors(
                    sdkInt = sdkInt,
                    lightSystemBars = false,
                    backgroundColor = darkCanvas,
                ),
            )
        }

        // Pre-API 26 fallback keeps dark scrim behind white nav icons on light pages.
        assertFalse(SystemBarAppearancePolicy.supportsLightNavigationBarIcons(25))
        assertEquals(
            SystemBarWindowColors(
                statusBarColor = SystemBarAppearancePolicy.TRANSPARENT_COLOR,
                navigationBarColor = SystemBarAppearancePolicy.LEGACY_LIGHT_NAV_SCRIM,
            ),
            SystemBarAppearancePolicy.resolveLegacyWindowColors(
                sdkInt = 25,
                lightSystemBars = true,
                backgroundColor = lightCanvas,
            ),
        )

        // API 29+ relies on edge-to-edge transparent bars with contrast enforcement disabled.
        assertNull(
            SystemBarAppearancePolicy.resolveLegacyWindowColors(
                sdkInt = 29,
                lightSystemBars = true,
                backgroundColor = lightCanvas,
            ),
        )
        assertNull(
            SystemBarAppearancePolicy.resolveLegacyWindowColors(
                sdkInt = 26,
                lightSystemBars = true,
                backgroundColor = null,
            ),
        )
    }
}

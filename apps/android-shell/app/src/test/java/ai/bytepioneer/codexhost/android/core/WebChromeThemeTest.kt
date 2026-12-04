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
}

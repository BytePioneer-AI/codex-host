package ai.bytepioneer.codexhost.android.core

import kotlin.math.pow
import kotlin.math.roundToInt

internal data class WebChromeTheme(
    val backgroundColor: Int,
    val lightSystemBars: Boolean,
)

internal object WebChromeThemeParser {
    const val DEFAULT_LIGHT_BACKGROUND: Int = 0xFFFFFFFF.toInt()
    const val DEFAULT_DARK_BACKGROUND: Int = 0xFF151517.toInt()
    private const val LIGHT_SYSTEM_BARS_LUMINANCE_THRESHOLD: Double = 0.179

    private val HEX_COLOR_REGEX = Regex("^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
    private val RGB_COMMA_REGEX = Regex(
        "^rgba?\\(\\s*([^,\\s/]+)\\s*,\\s*([^,\\s/]+)\\s*,\\s*([^,\\s/]+)(?:\\s*,\\s*([^,\\s/]+))?\\s*\\)$",
        RegexOption.IGNORE_CASE,
    )
    private val RGB_SPACE_REGEX = Regex(
        "^rgba?\\(\\s*([^,\\s/]+)\\s+([^,\\s/]+)\\s+([^,\\s/]+)(?:\\s*/\\s*([^,\\s/]+))?\\s*\\)$",
        RegexOption.IGNORE_CASE,
    )

    fun parse(rawColor: String?, darkHint: Boolean? = null): WebChromeTheme? {
        val fallback = when (darkHint) {
            true -> DEFAULT_DARK_BACKGROUND
            false -> DEFAULT_LIGHT_BACKGROUND
            null -> null
        }
        val parsed = rawColor?.trim()?.takeIf { it.isNotEmpty() }?.let { parseCssColor(it, fallback) }
        val opaqueColor = parsed ?: fallback ?: return null
        return WebChromeTheme(
            backgroundColor = opaqueColor,
            lightSystemBars = relativeLuminance(opaqueColor) > LIGHT_SYSTEM_BARS_LUMINANCE_THRESHOLD,
        )
    }

    internal fun relativeLuminance(opaqueColor: Int): Double {
        val r = linearizeChannel((opaqueColor ushr 16) and 0xFF)
        val g = linearizeChannel((opaqueColor ushr 8) and 0xFF)
        val b = linearizeChannel(opaqueColor and 0xFF)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    private fun linearizeChannel(channel: Int): Double {
        val normalized = channel / 255.0
        return if (normalized <= 0.03928) {
            normalized / 12.92
        } else {
            ((normalized + 0.055) / 1.055).pow(2.4)
        }
    }

    private fun parseCssColor(input: String, fallbackBackground: Int?): Int? {
        if (input.equals("transparent", ignoreCase = true)) return null
        parseHexColor(input)?.let { return flattenToOpaque(it, fallbackBackground) }
        parseRgbColor(input)?.let { return flattenToOpaque(it, fallbackBackground) }
        return null
    }

    private fun parseHexColor(input: String): Int? {
        val digits = HEX_COLOR_REGEX.matchEntire(input)?.groupValues?.get(1) ?: return null
        return when (digits.length) {
            3 -> {
                val r = expandNibble(digits[0])
                val g = expandNibble(digits[1])
                val b = expandNibble(digits[2])
                packArgb(0xFF, r, g, b)
            }
            4 -> {
                val r = expandNibble(digits[0])
                val g = expandNibble(digits[1])
                val b = expandNibble(digits[2])
                val a = expandNibble(digits[3])
                packArgb(a, r, g, b)
            }
            6 -> {
                val rgb = digits.toIntOrNull(16) ?: return null
                (0xFF shl 24) or rgb
            }
            8 -> {
                val r = digits.substring(0, 2).toIntOrNull(16) ?: return null
                val g = digits.substring(2, 4).toIntOrNull(16) ?: return null
                val b = digits.substring(4, 6).toIntOrNull(16) ?: return null
                val a = digits.substring(6, 8).toIntOrNull(16) ?: return null
                packArgb(a, r, g, b)
            }
            else -> null
        }
    }

    private fun parseRgbColor(input: String): Int? {
        val match = RGB_COMMA_REGEX.matchEntire(input) ?: RGB_SPACE_REGEX.matchEntire(input) ?: return null
        val r = parseRgbChannel(match.groupValues[1]) ?: return null
        val g = parseRgbChannel(match.groupValues[2]) ?: return null
        val b = parseRgbChannel(match.groupValues[3]) ?: return null
        val alphaRaw = match.groupValues[4]
        val a = if (alphaRaw.isEmpty()) 0xFF else parseAlphaChannel(alphaRaw) ?: return null
        return packArgb(a, r, g, b)
    }

    private fun parseRgbChannel(token: String): Int? {
        val value = if (token.endsWith("%")) {
            val pct = token.dropLast(1).toDoubleOrNull() ?: return null
            if (!pct.isFinite()) return null
            (pct / 100.0 * 255.0).roundToInt()
        } else {
            val num = token.toDoubleOrNull() ?: return null
            if (!num.isFinite()) return null
            num.roundToInt()
        }
        return value.coerceIn(0, 255)
    }

    private fun parseAlphaChannel(token: String): Int? {
        val alpha = if (token.endsWith("%")) {
            val pct = token.dropLast(1).toDoubleOrNull() ?: return null
            if (!pct.isFinite()) return null
            pct / 100.0
        } else {
            val num = token.toDoubleOrNull() ?: return null
            if (!num.isFinite()) return null
            num
        }
        return (alpha.coerceIn(0.0, 1.0) * 255.0).roundToInt()
    }

    private fun flattenToOpaque(argb: Int, fallbackBackground: Int?): Int? {
        val alpha = (argb ushr 24) and 0xFF
        if (alpha == 0) return null
        if (alpha == 0xFF) return argb
        val backdrop = fallbackBackground ?: DEFAULT_LIGHT_BACKGROUND
        val a = alpha / 255.0
        val inv = 1.0 - a
        val r = (((argb ushr 16) and 0xFF) * a + ((backdrop ushr 16) and 0xFF) * inv).roundToInt().coerceIn(0, 255)
        val g = (((argb ushr 8) and 0xFF) * a + ((backdrop ushr 8) and 0xFF) * inv).roundToInt().coerceIn(0, 255)
        val b = ((argb and 0xFF) * a + (backdrop and 0xFF) * inv).roundToInt().coerceIn(0, 255)
        return packArgb(0xFF, r, g, b)
    }

    private fun expandNibble(hexChar: Char): Int {
        val digit = hexChar.digitToInt(16)
        return (digit shl 4) or digit
    }

    private fun packArgb(a: Int, r: Int, g: Int, b: Int): Int =
        ((a and 0xFF) shl 24) or ((r and 0xFF) shl 16) or ((g and 0xFF) shl 8) or (b and 0xFF)
}

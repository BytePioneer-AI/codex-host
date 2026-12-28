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

internal data class SystemBarWindowColors(
    val statusBarColor: Int,
    val navigationBarColor: Int,
)

internal object SystemBarAppearancePolicy {
    const val API_O: Int = 26
    const val API_Q: Int = 29
    const val TRANSPARENT_COLOR: Int = 0x00000000
    const val LEGACY_LIGHT_NAV_SCRIM: Int = 0x801B1B1B.toInt()

    fun supportsLightNavigationBarIcons(sdkInt: Int): Boolean = sdkInt >= API_O

    fun resolveLegacyWindowColors(
        sdkInt: Int,
        lightSystemBars: Boolean,
        backgroundColor: Int?,
    ): SystemBarWindowColors? {
        if (sdkInt >= API_Q || backgroundColor == null) return null
        val navigationBarColor = if (supportsLightNavigationBarIcons(sdkInt) || !lightSystemBars) {
            backgroundColor
        } else {
            LEGACY_LIGHT_NAV_SCRIM
        }
        return SystemBarWindowColors(
            statusBarColor = TRANSPARENT_COLOR,
            navigationBarColor = navigationBarColor,
        )
    }
}

internal class WebChromeThemeSessionState {
    private var nextGeneration: Long = 0L
    private var activeGeneration: Long? = null
    private var pendingTheme: WebChromeTheme? = null
    private var appliedTheme: WebChromeTheme? = null

    val hasAppliedTheme: Boolean
        get() = appliedTheme != null

    fun beginSession(): Long {
        nextGeneration += 1L
        activeGeneration = nextGeneration
        pendingTheme = null
        return nextGeneration
    }

    fun invalidateSession() {
        activeGeneration = null
        pendingTheme = null
    }

    fun onThemeReported(
        generation: Long,
        theme: WebChromeTheme,
        coverVisible: Boolean,
    ): WebChromeTheme? {
        if (activeGeneration != generation) return null
        if (coverVisible) {
            pendingTheme = theme
            return null
        }
        pendingTheme = null
        if (appliedTheme == theme) return null
        appliedTheme = theme
        return theme
    }

    fun onPageCommitVisible(generation: Long): WebChromeTheme? {
        if (activeGeneration != generation) return null
        val pending = pendingTheme ?: return null
        pendingTheme = null
        if (appliedTheme == pending) return null
        appliedTheme = pending
        return pending
    }

    fun resetToNative(): Boolean {
        pendingTheme = null
        if (appliedTheme == null) return false
        appliedTheme = null
        return true
    }
}

internal object WebChromeThemeSyncScript {
    // Mirror the top-level Web UI canvas background and dark/light state into the Android shell
    // so edge-to-edge status and navigation bar insets match in-app dark mode and custom themes.
    val SCRIPT: String = """
        (function () {
          if (window.top !== window) return;
          if (window.__codexhostAndroidThemeSyncInstalled) return;
          window.__codexhostAndroidThemeSyncInstalled = true;

          var lastPayload = "";
          var scheduled = false;

          function isVisibleColor(color) {
            if (!color) return false;
            var trimmed = String(color).trim();
            if (!trimmed || trimmed.toLowerCase() === "transparent") return false;
            var match = trimmed.match(/^rgba?\(\s*[\d.]+%?(?:[\s,]+[\d.]+%?){2}(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
            if (!match || match[1] === undefined) return true;
            var alpha = match[1].endsWith("%") ? parseFloat(match[1]) / 100 : parseFloat(match[1]);
            return !isNaN(alpha) && alpha > 0;
          }

          function readMetaThemeColor() {
            var head = document.head;
            if (!head) return "";
            var metas = head.querySelectorAll('meta[name="theme-color"]');
            for (var i = 0; i < metas.length; i++) {
              var meta = metas[i];
              var media = meta.getAttribute("media");
              if (media && typeof window.matchMedia === "function" && !window.matchMedia(media).matches) {
                continue;
              }
              var content = (meta.getAttribute("content") || "").trim();
              if (isVisibleColor(content)) return content;
            }
            return "";
          }

          function detectDark() {
            var root = document.documentElement;
            var body = document.body;
            if (body && body.hasAttribute("data-ds-dark-theme")) return true;
            var source = root && root.getAttribute("data-ds-theme-source");
            if (source === "dark") return true;
            if (source === "light") return false;
            var dataTheme = root && root.getAttribute("data-theme");
            if (dataTheme === "dark") return true;
            if (dataTheme === "light") return false;
            if (body && document.getElementById("root")) return false;
            return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
          }

          function readBackgroundColor() {
            try {
              var body = document.body;
              if (body) {
                var bodyBg = window.getComputedStyle(body).backgroundColor;
                if (isVisibleColor(bodyBg)) return bodyBg;
              }
              var root = document.documentElement;
              if (root) {
                var rootBg = window.getComputedStyle(root).backgroundColor;
                if (isVisibleColor(rootBg)) return rootBg;
              }
            } catch (_e) {}
            return readMetaThemeColor();
          }

          function syncNow() {
            scheduled = false;
            var bridge = window.__codexhostAndroidHostSwitcher;
            if (!bridge || typeof bridge.updateSystemBarsTheme !== "function") return;
            var color = readBackgroundColor();
            var dark = detectDark();
            var key = color + "|" + (dark ? "1" : "0");
            if (key === lastPayload) return;
            lastPayload = key;
            try {
              bridge.updateSystemBarsTheme(color, dark);
            } catch (_e) {
              lastPayload = "";
            }
          }

          function scheduleSync() {
            if (scheduled) return;
            scheduled = true;
            if (typeof window.requestAnimationFrame === "function") {
              window.requestAnimationFrame(syncNow);
            } else {
              window.setTimeout(syncNow, 16);
            }
          }

          function isTitleOnlyMutation(record) {
            var target = record && record.target;
            if (!target) return false;
            if (target.nodeName === "TITLE") return true;
            return !!(target.parentNode && target.parentNode.nodeName === "TITLE");
          }

          function onMutations(records) {
            if (records && records.length) {
              var relevant = false;
              for (var i = 0; i < records.length; i++) {
                if (!isTitleOnlyMutation(records[i])) {
                  relevant = true;
                  break;
                }
              }
              if (!relevant) return;
            }
            scheduleSync();
          }

          function attachObservers() {
            var root = document.documentElement;
            if (!root || typeof MutationObserver !== "function") {
              scheduleSync();
              return;
            }
            var observer = new MutationObserver(onMutations);
            observer.observe(root, {
              attributes: true,
              attributeFilter: ["style", "class", "data-ds-theme-source", "data-theme"]
            });
            var observedBody = null;
            var observedHead = null;
            function observeBody() {
              if (document.body && document.body !== observedBody) {
                observedBody = document.body;
                observer.observe(observedBody, {
                  attributes: true,
                  attributeFilter: ["style", "class", "data-ds-dark-theme"]
                });
              }
            }
            function observeHead() {
              if (document.head && document.head !== observedHead) {
                observedHead = document.head;
                observer.observe(observedHead, {
                  childList: true,
                  subtree: true,
                  characterData: true,
                  attributes: true,
                  attributeFilter: ["content", "media"]
                });
              }
            }
            observeHead();
            observeBody();
            if (!observedBody || !observedHead) {
              var docObserver = new MutationObserver(function () {
                observeHead();
                observeBody();
                if (observedHead && observedBody) docObserver.disconnect();
                scheduleSync();
              });
              docObserver.observe(root, { childList: true });
            }
            document.addEventListener("load", function (event) {
              var target = event && event.target;
              if (target && target.tagName === "LINK") scheduleSync();
            }, true);
            if (typeof window.matchMedia === "function") {
              var mq = window.matchMedia("(prefers-color-scheme: dark)");
              if (typeof mq.addEventListener === "function") {
                mq.addEventListener("change", scheduleSync);
              } else if (typeof mq.addListener === "function") {
                mq.addListener(scheduleSync);
              }
            }
            window.addEventListener("load", scheduleSync, { once: true });
            scheduleSync();
          }

          if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", attachObservers, { once: true });
          } else {
            attachObservers();
          }
        })();
    """.trimIndent()
}

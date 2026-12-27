package ai.bytepioneer.codexhost.android.core

internal object SessionRendererPolicy {
    /**
     * Android may reclaim a backgrounded WebView renderer more aggressively when its priority is
     * waived while the WebView is not visible. The default keeps that memory-friendly waiver; the
     * opt-in background keep-alive setting refuses it so short app switches do not reload the page.
     */
    fun waivedWhenNotVisible(keepAliveInBackground: Boolean): Boolean = !keepAliveInBackground
}

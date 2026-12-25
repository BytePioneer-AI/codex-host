package ai.bytepioneer.codexhost.android.core

internal object OnboardingPolicy {
    fun shouldLaunchOnStartup(hasCompleted: Boolean, hostCount: Int) = !hasCompleted && hostCount == 0

    fun shouldMarkImplicitlyCompleted(hasCompleted: Boolean, hostCount: Int) = !hasCompleted && hostCount > 0

    enum class Step {
        WELCOME, CONNECT;

        fun next(): Step? = if (this == WELCOME) CONNECT else null
        fun previous(): Step? = if (this == CONNECT) WELCOME else null
    }
}

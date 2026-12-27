package ai.bytepioneer.codexhost.android.core

import ai.bytepioneer.codexhost.android.core.OnboardingPolicy.Step
import org.junit.Assert.*
import org.junit.Test

class OnboardingPolicyTest {
    @Test fun onlyAnUnfinishedEmptyListLaunchesTheGuide() {
        assertTrue(OnboardingPolicy.shouldLaunchOnStartup(false, 0))
        assertFalse(OnboardingPolicy.shouldMarkImplicitlyCompleted(false, 0))
        assertFalse(OnboardingPolicy.shouldLaunchOnStartup(false, 1))
        assertTrue(OnboardingPolicy.shouldMarkImplicitlyCompleted(false, 1))
    }

    @Test fun removingTheLastComputerDoesNotRestartOnboarding() {
        for (count in listOf(2, 0)) {
            assertFalse(OnboardingPolicy.shouldLaunchOnStartup(true, count))
            assertFalse(OnboardingPolicy.shouldMarkImplicitlyCompleted(true, count))
        }
    }

    @Test fun backReturnsToWelcomeThenLeavesTheGuide() {
        assertEquals(Step.CONNECT, Step.WELCOME.next())
        assertNull(Step.CONNECT.next())
        assertEquals(Step.WELCOME, Step.CONNECT.previous())
        assertNull(Step.WELCOME.previous())
    }
}

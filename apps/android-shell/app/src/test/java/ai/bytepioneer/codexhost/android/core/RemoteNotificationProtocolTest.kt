package ai.bytepioneer.codexhost.android.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteNotificationProtocolTest {
    @Test
    fun buildsWebSocketUrlsForHttpsHttpCustomPortsAndIpv6() {
        val httpsDefault = Origin.parse("https://codex.example.com")!!
        assertEquals("wss://codex.example.com/api/remote.mux", RemoteNotificationProtocol.buildMuxWebSocketUrl(httpsDefault))

        val httpLan = Origin.parse("http://192.168.1.20:3210")!!
        assertEquals("ws://192.168.1.20:3210/api/remote.mux", RemoteNotificationProtocol.buildMuxWebSocketUrl(httpLan))

        val ipv6 = Origin.parse("http://[::1]:8080")!!
        assertEquals("ws://[::1]:8080/api/remote.mux", RemoteNotificationProtocol.buildMuxWebSocketUrl(ipv6))
    }

    @Test
    fun buildsEncodedSessionDeepLinks() {
        val origin = Origin.parse("https://codex.example.com")!!
        assertEquals("https://codex.example.com/", RemoteNotificationProtocol.buildSessionDeepLink(origin, null))
        assertEquals("https://codex.example.com/", RemoteNotificationProtocol.buildSessionDeepLink(origin, "  "))
        assertEquals(
            "https://codex.example.com/?session=thread%2F123%20abc",
            RemoteNotificationProtocol.buildSessionDeepLink(origin, "thread/123 abc"),
        )
    }

    @Test
    fun parsesNotificationFramesAndIgnoresUnrelatedMessages() {
        val frame = """
            {
              "type": "item",
              "streamId": "android-bg-events",
              "value": {
                "type": "emit",
                "event": "codexhost/notification",
                "args": [
                  {
                    "kind": "turn",
                    "title": "Fix Android notifications",
                    "body": "已回复",
                    "tag": "sess-1",
                    "sessionId": "sess-1"
                  }
                ]
              }
            }
        """.trimIndent()

        assertEquals(
            RemoteNotificationMessage(
                kind = "turn",
                title = "Fix Android notifications",
                body = "已回复",
                tag = "sess-1",
                sessionId = "sess-1",
            ),
            RemoteNotificationProtocol.parseNotificationFrame(frame, "android-bg-events"),
        )

        assertNull(RemoteNotificationProtocol.parseNotificationFrame(frame, "other-stream"))
        assertNull(
            RemoteNotificationProtocol.parseNotificationFrame(
                """{"type":"pong","streamId":"hb"}""",
                "android-bg-events",
            ),
        )
        assertNull(
            RemoteNotificationProtocol.parseNotificationFrame(
                """{"type":"item","streamId":"android-bg-events","value":{"type":"emit","event":"other/event","args":[{"title":"x","body":"y"}]}}""",
                "android-bg-events",
            ),
        )
        assertNull(RemoteNotificationProtocol.parseNotificationFrame("not-json", "android-bg-events"))
    }

    @Test
    fun computesBoundedBackoffAndStopsRetryOnUnauthorizedStatus() {
        assertEquals(2_000L, RemoteNotificationProtocol.computeReconnectDelayMillis(0))
        assertEquals(4_000L, RemoteNotificationProtocol.computeReconnectDelayMillis(1))
        assertEquals(30_000L, RemoteNotificationProtocol.computeReconnectDelayMillis(99))

        assertTrue(RemoteNotificationProtocol.shouldStopRetryingForHttpStatus(401))
        assertTrue(RemoteNotificationProtocol.shouldStopRetryingForHttpStatus(403))
        assertFalse(RemoteNotificationProtocol.shouldStopRetryingForHttpStatus(503))
        assertFalse(RemoteNotificationProtocol.shouldStopRetryingForHttpStatus(null))
    }
}

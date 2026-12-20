package ai.bytepioneer.codexhost.android.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class DirectEventsTest {
    private val origin = Origin.parse("https://example.org:8443")!!
    private val frame = """{"type":"item","streamId":"notifications","value":{"type":"emit","event":"codexhost/notification","args":[{"kind":"turn","sessionId":"t","title":"Hello","body":"Done"}]}}"""

    @Test fun handshake() {
        val request = DirectEvents.request(origin, "fixture")
        assertEquals("https://example.org:8443/api/remote.mux", request.url.toString())
        assertEquals(origin.address, request.header("Origin"))
        assertEquals("Bearer fixture", request.header("Authorization"))
        assertEquals("\$events", Json.parseToJsonElement(DirectEvents.subscribe).jsonObject["endpoint"]?.jsonPrimitive?.content)
        assertEquals(DirectEvent.Ready, DirectEvents.parse("""{"type":"item","streamId":"notifications","value":{"type":"ready"}}"""))
    }

    @Test fun rejectsPublicPlaintextAndEmptyToken() {
        assertTrue(runCatching { DirectEvents.request(Origin.parse("http://example.org")!!, "test") }.isFailure)
        assertTrue(runCatching { DirectEvents.request(origin, "") }.isFailure)
        assertEquals("192.168.1.2", DirectEvents.request(Origin.parse("http://192.168.1.2")!!, "test").url.host)
    }

    @Test fun onlyTaskNotifications() {
        for (kind in listOf("turn", "error", "question", "approval")) {
            assertEquals(DirectEvent.Alert(kind, "Hello", "Done", "t", null), DirectEvents.parse(frame.replace("turn", kind)))
        }
        for (raw in listOf("x", "[]", frame.replace("notifications", "other"), frame.replace("turn", "test"),
            frame.replace("codexhost/notification", "api-session/status"), frame.replace("\"kind\":\"turn\"", "\"kind\":[]"))) {
            assertNull(DirectEvents.parse(raw))
        }
    }

    @Test fun encodedSessionAndRoomNeverChangeOrigin() {
        val url = DirectEvents.destination(origin, "a&room=b#c", null)
        assertEquals(setOf("session"), url.queryParameterNames)
        assertEquals("a&room=b#c", url.queryParameter("session"))
        assertEquals("example.org", url.host)
        assertEquals("r", DirectEvents.destination(origin, "s", "r").queryParameter("room"))
    }
}

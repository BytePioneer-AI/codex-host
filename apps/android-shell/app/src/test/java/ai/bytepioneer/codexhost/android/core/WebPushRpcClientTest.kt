package ai.bytepioneer.codexhost.android.core

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebPushRpcClientTest {
    @Test
    fun fetchesVapidConfigSubscribesTestsAndUnsubscribesOverBearerRpc() {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"type":"server-response","rpcId":"1","result":{"ok":true,"value":{"publicKey":"BTestVapidKey","subscriptions":0}}}"""),
            )
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"type":"server-response","rpcId":"2","result":{"ok":true,"value":{"subscribed":true,"subscriptions":1}}}"""),
            )
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"type":"server-response","rpcId":"3","result":{"ok":true,"value":{"sent":1}}}"""),
            )
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"type":"server-response","rpcId":"4","result":{"ok":true,"value":{"subscribed":false,"subscriptions":0}}}"""),
            )
            server.start()

            val origin = Origin.parse(server.url("/").toString())!!
            val client = WebPushRpcClient()

            assertEquals(WebPushConfigResult.Ready("BTestVapidKey"), client.fetchConfig(origin, "secret-token"))
            val configReq = server.takeRequest()
            assertEquals("/api/codexhost/pushConfig", configReq.path)
            assertEquals("Bearer secret-token", configReq.getHeader("Authorization"))
            assertNull(configReq.getHeader("Origin"))

            assertTrue(
                client.subscribe(
                    origin = origin,
                    token = "secret-token",
                    endpoint = "https://push.example.test/up/abc",
                    p256dh = "p256dh-key",
                    auth = "auth-secret",
                    userAgent = "codexhost-android/15 (UnifiedPush)",
                ),
            )
            val subReq = server.takeRequest()
            assertEquals("/api/codexhost/pushSubscribe", subReq.path)
            val subBody = subReq.body.readUtf8()
            assertTrue(subBody.contains("https://push.example.test/up/abc"))
            assertTrue(subBody.contains("p256dh-key"))
            assertTrue(subBody.contains("auth-secret"))

            assertTrue(client.sendTest(origin, "secret-token", "https://push.example.test/up/abc"))
            assertEquals("/api/codexhost/pushTest", server.takeRequest().path)

            assertTrue(client.unsubscribe(origin, "secret-token", "https://push.example.test/up/abc"))
            assertEquals("/api/codexhost/pushUnsubscribe", server.takeRequest().path)
        }
    }

    @Test
    fun reportsUnauthorizedAndParsesDecryptedPushPayloadJson() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(401).setBody("authentication required"))
            server.start()

            val origin = Origin.parse(server.url("/").toString())!!
            val client = WebPushRpcClient()
            assertEquals(WebPushConfigResult.Unauthorized, client.fetchConfig(origin, "expired-token"))
        }

        val parsed = WebPushRpcClient.parsePushMessageJson(
            """{"kind":"approval","title":"Deploy script","body":"待授权","tag":"sess-9","sessionId":"sess-9"}""",
        )
        assertEquals(
            RemoteNotificationMessage(
                kind = "approval",
                title = "Deploy script",
                body = "待授权",
                tag = "sess-9",
                sessionId = "sess-9",
            ),
            parsed,
        )
        assertNull(WebPushRpcClient.parsePushMessageJson("""{"kind":"turn"}"""))
        assertNull(WebPushRpcClient.parsePushMessageJson("not-json"))
        assertFalse(parsed == null)
    }
}

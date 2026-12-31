package ai.bytepioneer.codexhost.android.core

import java.io.ByteArrayInputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BuiltinWebShellLoaderTest {
    private val fakeAssets: Map<String, ByteArray> = mapOf(
        "webshell/index.html" to "<!doctype html><html><body>shell</body></html>".toByteArray(),
        "webshell/sw.js" to "self.addEventListener('fetch', () => {});".toByteArray(),
        "webshell/manifest.webmanifest" to """{"name":"CodexHost"}""".toByteArray(),
        "webshell/favicon.svg" to "<svg xmlns=\"http://www.w3.org/2000/svg\"/>".toByteArray(),
        "webshell/favicon.ico" to byteArrayOf(0x00, 0x00, 0x01, 0x00),
        "webshell/apple-touch-icon.png" to byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47),
        "webshell/icon-192.png" to byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47),
        "webshell/icon-512.png" to byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47),
        "webshell/cove-otter-day.webp" to "RIFFday".toByteArray(),
        "webshell/cove-otter-night.webp" to "RIFFnight".toByteArray(),
    )

    private fun newLoader(
        assets: Map<String, ByteArray> = fakeAssets,
        onOpen: (String) -> Unit = {},
    ): BuiltinWebShellLoader = BuiltinWebShellLoader { assetPath ->
        onOpen(assetPath)
        val bytes = assets[assetPath] ?: throw FileNotFoundException(assetPath)
        ByteArrayInputStream(bytes)
    }

    @Test fun `intercepts official app shell paths with expected MIME types and no-cache headers`() {
        val loader = newLoader()
        val cases = listOf(
            Triple("https://app.chost.dev/", "text/html", "UTF-8" to "text/html; charset=utf-8"),
            Triple("https://app.chost.dev", "text/html", "UTF-8" to "text/html; charset=utf-8"),
            Triple("https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=abc", "text/html", "UTF-8" to "text/html; charset=utf-8"),
            Triple("https://app.chost.dev/index.html", "text/html", "UTF-8" to "text/html; charset=utf-8"),
            Triple("https://APP.CHOST.DEV:443/index.html?v=1", "text/html", "UTF-8" to "text/html; charset=utf-8"),
            Triple("https://app.chost.dev/sw.js", "text/javascript", "UTF-8" to "text/javascript; charset=utf-8"),
            Triple("https://app.chost.dev/manifest.webmanifest", "application/manifest+json", "UTF-8" to "application/manifest+json; charset=utf-8"),
            Triple("https://app.chost.dev/favicon.svg", "image/svg+xml", "UTF-8" to "image/svg+xml; charset=utf-8"),
            Triple("https://app.chost.dev/favicon.ico", "image/x-icon", null to "image/x-icon"),
            Triple("https://app.chost.dev/apple-touch-icon.png", "image/png", null to "image/png"),
            Triple("https://app.chost.dev/icon-192.png", "image/png", null to "image/png"),
            Triple("https://app.chost.dev/icon-512.png", "image/png", null to "image/png"),
            Triple("https://app.chost.dev/cove-otter-day.webp", "image/webp", null to "image/webp"),
            Triple("https://app.chost.dev/cove-otter-night.webp", "image/webp", null to "image/webp"),
        )

        for ((url, expectedMime, expectedEncodingAndHeader) in cases) {
            val (expectedEncoding, expectedContentType) = expectedEncodingAndHeader
            val response = loader.load(url, method = "GET")
            assertNotNull("Expected hit for $url", response)
            response!!.use { res ->
                assertEquals("status for $url", 200, res.statusCode)
                assertEquals("reasonPhrase for $url", "OK", res.reasonPhrase)
                assertEquals("mimeType for $url", expectedMime, res.mimeType)
                assertEquals("encoding for $url", expectedEncoding, res.encoding)
                assertEquals("Content-Type for $url", expectedContentType, res.headers["Content-Type"])
                assertEquals("Cache-Control for $url", "no-cache", res.headers["Cache-Control"])
                assertNotNull("body for $url", res.body)
                assertTrue("non-empty body for $url", res.body!!.readBytes().isNotEmpty())
            }
        }
    }

    @Test fun `only the official shell favicon uses the current launcher PNG and falls back to Classic`() {
        val url = "https://app.chost.dev/favicon.svg"
        val png = fakeAssets.getValue("webshell/icon-192.png")
        var opens = 0
        val loader = BuiltinWebShellLoader(
            openLauncherPng = {
                opens++
                if (opens > 2) throw IOException("missing icon")
                ByteArrayInputStream(png)
            },
            openAsset = { ByteArrayInputStream(fakeAssets.getValue(it)) },
        )
        assertNull(loader.load("https://relay.example.com/favicon.svg"))
        assertNull(loader.load(url, "POST"))
        loader.load("https://app.chost.dev/icon-192.png")!!.close()
        assertEquals(0, opens)

        loader.load(url)!!.use {
            assertEquals("image/png", it.mimeType)
            assertEquals("image/png", it.headers["Content-Type"])
            assertEquals("no-store", it.headers["Cache-Control"])
            assertNull(it.encoding)
            assertTrue(png.contentEquals(it.body!!.readBytes()))
        }
        loader.load(url, "HEAD")!!.use {
            assertEquals("image/png", it.mimeType)
            assertNull(it.body)
        }
        loader.load(url)!!.use {
            assertEquals("image/svg+xml", it.mimeType)
            assertTrue(fakeAssets.getValue("webshell/favicon.svg").contentEquals(it.body!!.readBytes()))
        }
    }

    @Test fun `supports HEAD requests without leaking asset streams`() {
        val streamClosed = AtomicBoolean(false)
        val loader = BuiltinWebShellLoader { assetPath ->
            assertEquals("webshell/sw.js", assetPath)
            object : InputStream() {
                override fun read(): Int = -1
                override fun close() {
                    streamClosed.set(true)
                }
            }
        }

        val response = loader.load("https://app.chost.dev/sw.js", method = "head")
        assertNotNull(response)
        response!!
        assertEquals(200, response.statusCode)
        assertEquals("text/javascript", response.mimeType)
        assertEquals("UTF-8", response.encoding)
        assertEquals("text/javascript; charset=utf-8", response.headers["Content-Type"])
        assertEquals("no-cache", response.headers["Cache-Control"])
        assertNull(response.body)
        assertTrue("HEAD should close probed asset stream", streamClosed.get())
    }

    @Test fun `passes through non-shell paths foreign origins non-https and non-GET-HEAD methods`() {
        var openCount = 0
        val loader = newLoader(onOpen = { openCount++ })

        val passThroughUrls = listOf(
            // Official app.chost.dev non-shell endpoints
            "https://app.chost.dev/cdn/0.62.1/app.js",
            "https://app.chost.dev/cdn/0.62.1/assets/index.js",
            "https://app.chost.dev/v2/nodes.json",
            "https://app.chost.dev/v2/info",
            "https://app.chost.dev/healthz",
            "https://app.chost.dev/install.sh",
            "https://app.chost.dev/api/auth/status",
            "https://app.chost.dev/assets/main.js",
            // Path traversal / non-canonical / wrong case
            "https://app.chost.dev//index.html",
            "https://app.chost.dev/./index.html",
            "https://app.chost.dev/foo/../sw.js",
            "https://app.chost.dev/%73w.js",
            "https://app.chost.dev/sw.js/",
            "https://app.chost.dev/INDEX.HTML",
            // Non-HTTPS, non-443, userinfo, or foreign/self-hosted/LAN hosts
            "http://app.chost.dev/",
            "https://app.chost.dev:8443/",
            "https://user@app.chost.dev/",
            "https://ws.chost.dev/",
            "https://relay.example.com/",
            "https://relay.example.com/sw.js",
            "https://sub.app.chost.dev/",
            "https://app.chost.dev.evil.com/",
            "https://192.168.1.10:8443/",
            "http://127.0.0.1:4000/",
            "about:blank",
            "",
        )

        for (url in passThroughUrls) {
            assertNull("Expected pass-through for GET $url", loader.load(url, method = "GET"))
            assertNull("Expected pass-through for HEAD $url", loader.load(url, method = "HEAD"))
        }

        for (method in listOf("POST", "PUT", "DELETE", "PATCH", "OPTIONS", "")) {
            assertNull("Expected pass-through for $method /", loader.load("https://app.chost.dev/", method = method))
            assertNull("Expected pass-through for $method /sw.js", loader.load("https://app.chost.dev/sw.js", method = method))
        }

        assertEquals("Non-matching requests must never touch AssetManager", 0, openCount)
    }

    @Test fun `falls back gracefully to null when bundled asset is missing or unreadable`() {
        val missingLoader = newLoader(assets = fakeAssets - "webshell/index.html")
        assertNull(missingLoader.load("https://app.chost.dev/", method = "GET"))
        assertNull(missingLoader.load("https://app.chost.dev/index.html", method = "HEAD"))
        assertNotNull(missingLoader.load("https://app.chost.dev/sw.js", method = "GET"))

        val ioErrorLoader = BuiltinWebShellLoader { throw IOException("corrupt asset") }
        assertNull(ioErrorLoader.load("https://app.chost.dev/", method = "GET"))
        assertNull(ioErrorLoader.load("https://app.chost.dev/favicon.svg", method = "HEAD"))

        val nullStreamLoader = BuiltinWebShellLoader { null }
        assertNull(nullStreamLoader.load("https://app.chost.dev/sw.js", method = "GET"))
    }
}

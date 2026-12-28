package ai.bytepioneer.codexhost.android.core

import ai.bytepioneer.codexhost.android.PinnedWebResourceInterceptor
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.net.InetAddress
import java.net.ServerSocket
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.zip.GZIPOutputStream
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import okhttp3.Protocol
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PinnedWebResourceLoaderTest {
    @Test fun `loads pinned self-signed html and gzipped js over http2 with normalized headers and empty body handling`() {
        val certBundle = createSelfSignedCert(cn = "127.0.0.1")
        val pin = SpkiPinVerifier.computePin(certBundle.certificate)

        MockWebServer().use { server ->
            server.protocols = listOf(Protocol.HTTP_2, Protocol.HTTP_1_1)
            server.useHttps(certBundle.sslContext.socketFactory, false)
            server.start(InetAddress.getLoopbackAddress(), 0)

            val origin = Origin.parse("https://127.0.0.1:${server.port}")!!
            val loader = PinnedWebResourceLoader.forProfile(origin, pin)
            assertNotNull(loader)
            loader!!

            try {
                // 1. Main HTML document with charset splitting and empty HTTP/2 reasonPhrase fallback.
                server.enqueue(
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/html; charset=utf-8")
                        .addHeader("Cache-Control", "no-cache")
                        .addHeader("Content-Security-Policy", "default-src 'self'")
                        .addHeader("ETag", "\"v1\"")
                        .addHeader("Vary", "Accept-Encoding")
                        .addHeader("Vary", "Accept")
                        .setBody("<!doctype html><html><body>relay</body></html>"),
                )
                val htmlResult = loader.load("https://127.0.0.1:${server.port}/") as PinnedResourceResult.Success
                htmlResult.use { res ->
                    assertEquals(200, res.statusCode)
                    assertEquals("OK", res.reasonPhrase)
                    assertEquals("text/html", res.mimeType)
                    assertEquals("utf-8", res.encoding)
                    assertEquals("no-cache", res.headers.headerValue("Cache-Control"))
                    assertEquals("default-src 'self'", res.headers.headerValue("Content-Security-Policy"))
                    assertEquals("\"v1\"", res.headers.headerValue("ETag"))
                    assertEquals("Accept-Encoding, Accept", res.headers.headerValue("Vary"))
                    assertEquals(
                        "<!doctype html><html><body>relay</body></html>",
                        res.body!!.bufferedReader(Charsets.UTF_8).readText(),
                    )
                }

                // 2. Gzipped JS subresource: OkHttp manages Accept-Encoding: gzip and decompresses transparently.
                val jsSource = "console.log('pinned-relay-boot');"
                val gzBytes = gzipBytes(jsSource.toByteArray(Charsets.UTF_8))
                server.enqueue(
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/javascript; charset=\"UTF-8\"")
                        .addHeader("Content-Encoding", "gzip")
                        .addHeader("Content-Length", gzBytes.size.toString())
                        .setBody(Buffer().write(gzBytes)),
                )
                val jsResult = loader.load(
                    rawUrl = "https://127.0.0.1:${server.port}/boot.js",
                    method = "GET",
                    requestHeaders = mapOf("Accept-Encoding" to "br, gzip"),
                ) as PinnedResourceResult.Success
                jsResult.use { res ->
                    assertEquals(200, res.statusCode)
                    assertEquals("OK", res.reasonPhrase)
                    assertEquals("text/javascript", res.mimeType)
                    assertEquals("UTF-8", res.encoding)
                    assertFalse(res.headers.keys.any { it.equals("Content-Encoding", ignoreCase = true) })
                    assertFalse(res.headers.keys.any { it.equals("Content-Length", ignoreCase = true) })
                    assertEquals(jsSource, res.body!!.bufferedReader(Charsets.UTF_8).readText())
                }
                val jsReq = server.takeRequest() // HTML
                assertEquals("/", jsReq.path)
                val secondReq = server.takeRequest() // JS
                assertEquals("/boot.js", secondReq.path)
                assertEquals("gzip", secondReq.getHeader("Accept-Encoding"))

                // 3. HEAD, 204, and 304 return null body and non-empty reasonPhrase without leaking streams.
                server.enqueue(
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/javascript; charset=utf-8")
                        .addHeader("Content-Length", "999"),
                )
                val headRes = loader.load("https://127.0.0.1:${server.port}/sw.js", method = "HEAD") as PinnedResourceResult.Success
                assertEquals(200, headRes.statusCode)
                assertEquals("OK", headRes.reasonPhrase)
                assertNull(headRes.body)

                server.enqueue(MockResponse().setResponseCode(204))
                val noContentRes = loader.load("https://127.0.0.1:${server.port}/healthz") as PinnedResourceResult.Success
                assertEquals(204, noContentRes.statusCode)
                assertEquals("No Content", noContentRes.reasonPhrase)
                assertNull(noContentRes.body)

                server.enqueue(MockResponse().setResponseCode(304).addHeader("ETag", "\"v1\""))
                val notModRes = loader.load(
                    rawUrl = "https://127.0.0.1:${server.port}/",
                    requestHeaders = mapOf("If-None-Match" to "\"v1\""),
                ) as PinnedResourceResult.Success
                assertEquals(304, notModRes.statusCode)
                assertEquals("Not Modified", notModRes.reasonPhrase)
                assertNull(notModRes.body)
            } finally {
                loader.destroy()
            }
        }
    }

    @Test fun `rejects mismatched SPKI pin and expired self-signed certificate as TLS_UNTRUSTED`() {
        val certServer = createSelfSignedCert(cn = "127.0.0.1")
        val certExpected = createSelfSignedCert(cn = "127.0.0.1")
        val wrongExpectedPin = SpkiPinVerifier.computePin(certExpected.certificate)

        MockWebServer().use { server ->
            server.useHttps(certServer.sslContext.socketFactory, false)
            server.start(InetAddress.getLoopbackAddress(), 0)
            server.enqueue(MockResponse().setBody("should never be read"))

            val origin = Origin.parse("https://127.0.0.1:${server.port}")!!
            val loader = PinnedWebResourceLoader(origin, wrongExpectedPin)
            try {
                val failure = loader.load("https://127.0.0.1:${server.port}/")
                assertEquals(PinnedResourceResult.Failure(PinnedResourceFailure.TLS_UNTRUSTED), failure)
            } finally {
                loader.destroy()
            }
        }

        val now = System.currentTimeMillis()
        val expiredBundle = createSelfSignedCert(
            cn = "127.0.0.1",
            notBefore = Date(now - 7200_000L),
            notAfter = Date(now - 3600_000L),
        )
        val expiredPin = SpkiPinVerifier.computePin(expiredBundle.certificate)
        MockWebServer().use { expiredServer ->
            expiredServer.useHttps(expiredBundle.sslContext.socketFactory, false)
            expiredServer.start(InetAddress.getLoopbackAddress(), 0)
            expiredServer.enqueue(MockResponse().setBody("expired"))

            val origin = Origin.parse("https://127.0.0.1:${expiredServer.port}")!!
            val loader = PinnedWebResourceLoader(origin, expiredPin)
            try {
                val failure = loader.load("https://127.0.0.1:${expiredServer.port}/")
                assertEquals(PinnedResourceResult.Failure(PinnedResourceFailure.TLS_UNTRUSTED), failure)
            } finally {
                loader.destroy()
            }
        }
    }

    @Test fun `does not intercept unpinned profiles official origins or non-relay origins`() {
        val certBundle = createSelfSignedCert(cn = "127.0.0.1")
        val pin = SpkiPinVerifier.computePin(certBundle.certificate)
        val selfOrigin = Origin.parse("https://203.0.113.10:18443")!!

        assertNull(PinnedWebResourceLoader.forProfile(selfOrigin, null))
        assertNull(PinnedWebResourceLoader.forProfile(selfOrigin, "invalid-pin"))
        assertNull(PinnedWebResourceLoader.forProfile(Origin.parse("https://ws.chost.dev"), pin))
        assertNull(PinnedWebResourceLoader.forProfile(Origin.parse("https://sg1.n.chost.dev"), pin))
        assertNull(PinnedWebResourceLoader.forProfile(Origin.parse("http://127.0.0.1:8080"), pin))
        assertNull(PinnedWebResourceLoader.forProfile(null, pin))

        val loader = PinnedWebResourceLoader(selfOrigin, pin)
        try {
            assertFalse(loader.shouldIntercept("https://app.chost.dev/"))
            assertFalse(loader.shouldIntercept("https://evil.example/boot.js"))
            assertFalse(loader.shouldIntercept("http://203.0.113.10:18443/"))
            assertFalse(loader.shouldIntercept("blob:https://203.0.113.10:18443/123"))
            assertNull(loader.load("https://app.chost.dev/"))
            assertNull(loader.load("https://evil.example/boot.js"))
            assertTrue(loader.shouldIntercept("https://203.0.113.10:18443/sw.js"))
        } finally {
            loader.destroy()
        }
    }

    @Test fun `does not follow cross-origin redirects`() {
        val certBundle = createSelfSignedCert(cn = "127.0.0.1")
        val pin = SpkiPinVerifier.computePin(certBundle.certificate)

        MockWebServer().use { targetServer ->
            targetServer.start(InetAddress.getLoopbackAddress(), 0)
            targetServer.enqueue(MockResponse().setBody("foreign"))

            MockWebServer().use { pinnedServer ->
                pinnedServer.useHttps(certBundle.sslContext.socketFactory, false)
                pinnedServer.start(InetAddress.getLoopbackAddress(), 0)
                pinnedServer.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", targetServer.url("/stolen").toString()),
                )

                val origin = Origin.parse("https://127.0.0.1:${pinnedServer.port}")!!
                val loader = PinnedWebResourceLoader(origin, pin)
                try {
                    val result = loader.load("https://127.0.0.1:${pinnedServer.port}/redirect") as PinnedResourceResult.Success
                    result.use { res ->
                        assertEquals(302, res.statusCode)
                        assertEquals("Found", res.reasonPhrase)
                        assertEquals(targetServer.url("/stolen").toString(), res.headers.headerValue("Location"))
                    }
                    assertEquals(1, pinnedServer.requestCount)
                    assertEquals(0, targetServer.requestCount)

                    // Scheme downgrade to same host:port http:// is also blocked and never followed.
                    pinnedServer.enqueue(
                        MockResponse()
                            .setResponseCode(302)
                            .addHeader("Location", "http://127.0.0.1:${pinnedServer.port}/downgrade"),
                    )
                    val downgradeResult = loader.load("https://127.0.0.1:${pinnedServer.port}/downgrade-check") as PinnedResourceResult.Success
                    downgradeResult.use { res ->
                        assertEquals(302, res.statusCode)
                    }
                    assertEquals(2, pinnedServer.requestCount)
                } finally {
                    loader.destroy()
                }
            }
        }
    }

    @Test fun `follows same-origin 3xx redirects up to 3 hops and rejects redirect loops`() {
        val certBundle = createSelfSignedCert(cn = "127.0.0.1")
        val pin = SpkiPinVerifier.computePin(certBundle.certificate)

        MockWebServer().use { server ->
            server.useHttps(certBundle.sslContext.socketFactory, false)
            server.start(InetAddress.getLoopbackAddress(), 0)

            val origin = Origin.parse("https://127.0.0.1:${server.port}")!!
            val loader = PinnedWebResourceLoader(origin, pin)
            try {
                // 1. Single same-origin redirect (/relay -> /relay/) succeeds.
                server.enqueue(MockResponse().setResponseCode(301).addHeader("Location", "/relay/"))
                server.enqueue(
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/html; charset=utf-8")
                        .setBody("<html>ok</html>"),
                )
                val singleHop = loader.load("https://127.0.0.1:${server.port}/relay") as PinnedResourceResult.Success
                singleHop.use { res ->
                    assertEquals(200, res.statusCode)
                    assertEquals("text/html", res.mimeType)
                    assertEquals("<html>ok</html>", res.body!!.bufferedReader(Charsets.UTF_8).readText())
                }
                assertEquals("/relay", server.takeRequest().path)
                assertEquals("/relay/", server.takeRequest().path)

                // 2. 303 redirect converts HEAD to GET and 3 hops succeed.
                server.enqueue(MockResponse().setResponseCode(303).addHeader("Location", "/hop1"))
                server.enqueue(MockResponse().setResponseCode(307).addHeader("Location", "/hop2"))
                server.enqueue(MockResponse().setResponseCode(308).addHeader("Location", "/hop3"))
                server.enqueue(
                    MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/plain; charset=utf-8")
                        .setBody("final-hop"),
                )
                val multiHop = loader.load("https://127.0.0.1:${server.port}/start", method = "HEAD") as PinnedResourceResult.Success
                multiHop.use { res ->
                    assertEquals(200, res.statusCode)
                    assertEquals("final-hop", res.body!!.bufferedReader(Charsets.UTF_8).readText())
                }
                val r0 = server.takeRequest()
                val r1 = server.takeRequest()
                val r2 = server.takeRequest()
                val r3 = server.takeRequest()
                assertEquals("HEAD", r0.method)
                assertEquals("GET", r1.method)
                assertEquals("/hop1", r1.path)
                assertEquals("/hop2", r2.path)
                assertEquals("/hop3", r3.path)

                // 3. More than 3 same-origin redirects fails with NETWORK_ERROR after 4 total round-trips.
                for (i in 1..5) {
                    server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "/loop/$i"))
                }
                val tooMany = loader.load("https://127.0.0.1:${server.port}/loop/0")
                assertEquals(PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR), tooMany)
                assertEquals(10, server.requestCount)
            } finally {
                loader.destroy()
            }
        }
    }

    @Test fun `handles unsupported methods locally unreachable host as NETWORK_ERROR and destroy cancellation`() {
        val certBundle = createSelfSignedCert(cn = "127.0.0.1")
        val pin = SpkiPinVerifier.computePin(certBundle.certificate)

        val closedPort = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { it.localPort }
        val unreachableOrigin = Origin.parse("https://127.0.0.1:$closedPort")!!
        val loader = PinnedWebResourceLoader(unreachableOrigin, pin)

        // Unsupported methods on pinned origin return 405 locally without touching network.
        val postResult = loader.load("https://127.0.0.1:$closedPort/api", method = "POST") as PinnedResourceResult.Success
        assertEquals(405, postResult.statusCode)
        assertEquals("GET, HEAD", postResult.headers.headerValue("Allow"))
        assertNull(postResult.body)

        // Unreachable port maps to NETWORK_ERROR.
        val netFailure = loader.load("https://127.0.0.1:$closedPort/")
        assertEquals(PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR), netFailure)

        // Destroyed loader cancels subsequent requests cleanly.
        loader.destroy()
        assertTrue(loader.isDestroyed())
        assertEquals(
            PinnedResourceResult.Failure(PinnedResourceFailure.CANCELLED),
            loader.load("https://127.0.0.1:$closedPort/"),
        )
    }

    @Test fun `normalizes content type and http2 reason phrases cleanly`() {
        assertEquals(
            ParsedContentType("text/html", "utf-8"),
            PinnedWebResourceLoader.parseContentType("Text/HTML; charset=utf-8"),
        )
        assertEquals(
            ParsedContentType("application/manifest+json", "UTF-8"),
            PinnedWebResourceLoader.parseContentType("application/manifest+json; charset=\"UTF-8\""),
        )
        assertEquals(
            ParsedContentType("image/webp", null),
            PinnedWebResourceLoader.parseContentType("image/webp"),
        )
        assertEquals(
            ParsedContentType(null, null),
            PinnedWebResourceLoader.parseContentType(null),
        )

        assertEquals("OK", PinnedWebResourceLoader.normalizeReasonPhrase("", 200))
        assertEquals("OK", PinnedWebResourceLoader.normalizeReasonPhrase("   ", 200))
        assertEquals("Not Modified", PinnedWebResourceLoader.normalizeReasonPhrase("", 304))
        assertEquals("Bad Gateway", PinnedWebResourceLoader.normalizeReasonPhrase("非ASCII", 502))
        assertEquals("Custom OK", PinnedWebResourceLoader.normalizeReasonPhrase("Custom OK", 200))
    }

    @Test fun `presents client certificate when pinned origin requires mTLS`() {
        val clientBundle = createSelfSignedCert(cn = "android-client")
        val serverBundle = createSelfSignedCert(cn = "127.0.0.1", trustedClientCert = clientBundle.certificate)
        val pin = SpkiPinVerifier.computePin(serverBundle.certificate)

        MockWebServer().use { server ->
            server.useHttps(serverBundle.sslContext.socketFactory, false)
            server.requireClientAuth()
            server.start(InetAddress.getLoopbackAddress(), 0)
            server.enqueue(MockResponse().setResponseCode(200).setBody("mtls-ok"))

            val origin = Origin.parse("https://127.0.0.1:${server.port}")!!
            val loaderWithoutCert = PinnedWebResourceLoader.forProfile(origin, pin)!!
            try {
                val failure = loaderWithoutCert.load("https://127.0.0.1:${server.port}/")
                assertTrue(
                    "Expected TLS_UNTRUSTED or NETWORK_ERROR without client cert, got $failure",
                    failure == PinnedResourceResult.Failure(PinnedResourceFailure.TLS_UNTRUSTED) ||
                        failure == PinnedResourceResult.Failure(PinnedResourceFailure.NETWORK_ERROR),
                )
            } finally {
                loaderWithoutCert.destroy()
            }

            val clientKeyManager = RelayClientKeyManager(
                origin,
                clientBundle.keyPair.private,
                arrayOf(clientBundle.certificate),
            )
            val loaderWithCert = PinnedWebResourceLoader.forProfile(origin, pin, clientKeyManager)!!
            try {
                val result = loaderWithCert.load("https://127.0.0.1:${server.port}/") as PinnedResourceResult.Success
                result.use { res ->
                    assertEquals(200, res.statusCode)
                    assertEquals("mtls-ok", res.body!!.bufferedReader(Charsets.UTF_8).readText())
                }
            } finally {
                loaderWithCert.destroy()
            }
        }
    }

    @Test fun `preserves If-Range while stripping hop-by-hop and 304 conditional headers and avoids comma-joining Set-Cookie`() {
        val certBundle = createSelfSignedCert(cn = "127.0.0.1")
        val pin = SpkiPinVerifier.computePin(certBundle.certificate)

        val filtered = PinnedWebResourceInterceptor.filterConditionalHeaders(
            mapOf(
                "Range" to "bytes=0-15",
                "If-Range" to "\"etag-v1\"",
                "If-None-Match" to "\"etag-v1\"",
                "If-Modified-Since" to "Wed, 21 Oct 2026 07:28:00 GMT",
                "If-Match" to "\"etag-v1\"",
                "If-Unmodified-Since" to "Wed, 21 Oct 2026 07:28:00 GMT",
                "Accept" to "*/*",
            ),
        )
        assertEquals(
            mapOf(
                "Range" to "bytes=0-15",
                "If-Range" to "\"etag-v1\"",
                "Accept" to "*/*",
            ),
            filtered,
        )

        MockWebServer().use { server ->
            server.useHttps(certBundle.sslContext.socketFactory, false)
            server.start(InetAddress.getLoopbackAddress(), 0)

            val origin = Origin.parse("https://127.0.0.1:${server.port}")!!
            val loader = PinnedWebResourceLoader(origin, pin)
            try {
                server.enqueue(
                    MockResponse()
                        .setResponseCode(206)
                        .addHeader("Content-Type", "application/octet-stream")
                        .addHeader("Content-Range", "bytes 0-3/8")
                        .addHeader("Set-Cookie", "sid=alpha; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/")
                        .addHeader("Set-Cookie", "pref=dark; Expires=Thu, 22 Oct 2026 07:28:00 GMT; Path=/")
                        .addHeader("Vary", "Accept-Encoding")
                        .addHeader("Vary", "Range")
                        .setBody("abcd"),
                )

                val result = loader.load(
                    rawUrl = "https://127.0.0.1:${server.port}/asset.bin",
                    method = "GET",
                    requestHeaders = mapOf(
                        "Range" to "bytes=0-3",
                        "If-Range" to "\"etag-v1\"",
                        "Connection" to "keep-alive",
                        "Upgrade" to "h2c",
                        "Transfer-Encoding" to "chunked",
                    ),
                ) as PinnedResourceResult.Success
                result.use { res ->
                    assertEquals(206, res.statusCode)
                    assertEquals("Partial Content", res.reasonPhrase)
                    assertEquals("abcd", res.body!!.bufferedReader(Charsets.UTF_8).readText())
                    assertEquals("Accept-Encoding, Range", res.headers.headerValue("Vary"))
                    val setCookie = res.headers.headerValue("Set-Cookie")
                    assertEquals(
                        "sid=alpha; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/",
                        setCookie,
                    )
                    assertFalse(setCookie!!.contains("pref=dark"))
                }

                val recorded = server.takeRequest()
                assertEquals("bytes=0-3", recorded.getHeader("Range"))
                assertEquals("\"etag-v1\"", recorded.getHeader("If-Range"))
                assertNull(recorded.getHeader("Upgrade"))
                assertNull(recorded.getHeader("Transfer-Encoding"))
            } finally {
                loader.destroy()
            }
        }
    }

    private fun Map<String, String>.headerValue(name: String): String? =
        entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
    private data class SelfSignedCertBundle(
        val keyPair: KeyPair,
        val certificate: X509Certificate,
        val sslContext: SSLContext,
    )

    private fun gzipBytes(raw: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(raw) }
        return out.toByteArray()
    }

    private fun createSelfSignedCert(
        cn: String,
        notBefore: Date = Date(System.currentTimeMillis() - 3600_000L),
        notAfter: Date = Date(System.currentTimeMillis() + 86_400_000L),
        trustedClientCert: X509Certificate? = null,
    ): SelfSignedCertBundle {
        val keyPair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
        }.generateKeyPair()

        val ecdsaSha256AlgId = derSequence(
            byteArrayOf(0x06, 0x08, 0x2A, 0x86.toByte(), 0x48, 0xCE.toByte(), 0x3D, 0x04, 0x03, 0x02),
        )
        val name = derSequence(
            derSet(
                derSequence(
                    byteArrayOf(0x06, 0x03, 0x55, 0x04, 0x03),
                    derUtf8String(cn),
                ),
            ),
        )
        val tbs = derSequence(
            derExplicit(0, derInteger(BigInteger.valueOf(2))), // v3
            derInteger(BigInteger(63, SecureRandom()).max(BigInteger.ONE)),
            ecdsaSha256AlgId,
            name,
            derSequence(derUtcTime(notBefore), derUtcTime(notAfter)),
            name,
            keyPair.public.encoded,
        )

        val signatureBytes = Signature.getInstance("SHA256withECDSA").apply {
            initSign(keyPair.private)
            update(tbs)
        }.sign()

        val certDer = derSequence(tbs, ecdsaSha256AlgId, derBitString(signatureBytes))
        val certificate = CertificateFactory.getInstance("X.509")
            .generateCertificate(ByteArrayInputStream(certDer)) as X509Certificate

        val keyStore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setKeyEntry("server", keyPair.private, charArrayOf(), arrayOf(certificate))
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(keyStore, charArrayOf())
        }
        val trustManagers = trustedClientCert?.let { clientCert ->
            val trustStore = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
                load(null, null)
                setCertificateEntry("client", clientCert)
            }
            TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
                init(trustStore)
            }.trustManagers
        }
        val sslContext = SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, trustManagers, SecureRandom())
        }
        return SelfSignedCertBundle(keyPair, certificate, sslContext)
    }

    private fun derTag(tag: Int, content: ByteArray): ByteArray {
        val len = content.size
        val lenBytes = if (len < 128) {
            byteArrayOf(len.toByte())
        } else {
            val raw = BigInteger.valueOf(len.toLong()).toByteArray()
            val trimmed = if (raw.size > 1 && raw[0] == 0.toByte()) raw.copyOfRange(1, raw.size) else raw
            byteArrayOf((0x80 or trimmed.size).toByte()) + trimmed
        }
        return byteArrayOf(tag.toByte()) + lenBytes + content
    }

    private fun derSequence(vararg parts: ByteArray): ByteArray = derTag(0x30, concat(*parts))
    private fun derSet(vararg parts: ByteArray): ByteArray = derTag(0x31, concat(*parts))
    private fun derInteger(value: BigInteger): ByteArray = derTag(0x02, value.toByteArray())
    private fun derBitString(bytes: ByteArray): ByteArray = derTag(0x03, byteArrayOf(0x00) + bytes)
    private fun derUtf8String(text: String): ByteArray = derTag(0x0C, text.toByteArray(Charsets.UTF_8))
    private fun derExplicit(index: Int, inner: ByteArray): ByteArray = derTag(0xA0 or index, inner)

    private fun derUtcTime(date: Date): ByteArray {
        val fmt = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return derTag(0x17, fmt.format(date).toByteArray(Charsets.US_ASCII))
    }

    private fun concat(vararg parts: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        for (part in parts) out.write(part)
        return out.toByteArray()
    }
}

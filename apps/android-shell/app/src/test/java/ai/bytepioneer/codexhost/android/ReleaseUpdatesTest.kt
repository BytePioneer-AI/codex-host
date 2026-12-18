package ai.bytepioneer.codexhost.android

import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ReleaseUpdatesTest {
    @Test
    fun parsesReleaseDigestAndComparesVersions() {
        assertTrue(ReleaseUpdates.isNewer("v0.25.0", "0.24.0"))
        assertTrue(ReleaseUpdates.isNewer("v0.24.0", "0.24.0-rc.1"))
        assertFalse(ReleaseUpdates.isNewer("v0.24.0", "0.24.0"))
        assertFalse(ReleaseUpdates.isNewer("v0.23.9", "0.24.0"))

        val hex = "a".repeat(64)
        assertEquals(hex, ReleaseUpdates.parseSha256Digest("sha256:${hex.uppercase()}"))
        assertNull(ReleaseUpdates.parseSha256Digest("md5:1234"))
        assertNull(ReleaseUpdates.parseSha256Digest(null))
    }

    @Test
    fun restrictsDownloadsToTrustedStaticGithubCnbAndR2HttpsHosts() {
        assertTrue(ReleaseUpdates.isAllowedDownloadUrl("https://github.com/BytePioneer-AI/codex-host/releases/download/v0.25.0/codexhost-0.25.0-android.apk".toHttpUrl()))
        assertTrue(ReleaseUpdates.isAllowedDownloadUrl("https://objects.githubusercontent.com/github-production-release-asset/123".toHttpUrl()))
        assertTrue(ReleaseUpdates.isAllowedDownloadUrl("https://release-assets.githubusercontent.com/asset.apk".toHttpUrl()))
        assertTrue(ReleaseUpdates.isAllowedDownloadUrl("https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.25.0/codexhost-0.25.0-android.apk".toHttpUrl()))
        assertTrue(ReleaseUpdates.isAllowedDownloadUrl("https://asset.cnb.cool/blobs/asset.apk".toHttpUrl()))
        assertTrue(ReleaseUpdates.isAllowedDownloadUrl("https://dl.chost.dev/releases/v0.25.0/codexhost-0.25.0-android.apk".toHttpUrl()))
        assertTrue(ReleaseUpdates.isAllowedR2Url("https://dl.chost.dev/releases/latest/release-manifest.json".toHttpUrl()))
        assertFalse(ReleaseUpdates.isAllowedR2Url("http://dl.chost.dev/releases/latest/release-manifest.json".toHttpUrl()))
        assertFalse(ReleaseUpdates.isAllowedDownloadUrl("https://api.github.com/repos/BytePioneer-AI/codex-host/releases/latest".toHttpUrl()))
        assertFalse(ReleaseUpdates.isAllowedDownloadUrl("http://github.com/a.apk".toHttpUrl()))
        assertFalse(ReleaseUpdates.isAllowedDownloadUrl("https://evil.example.com/a.apk".toHttpUrl()))
        assertFalse(ReleaseUpdates.isAllowedDownloadUrl("https://github.com:8443/a.apk".toHttpUrl()))
    }

    @Test
    fun checksStaticManifestWithRedirectsAndDualSourceFallback() {
        val digest = "0123456789abcdef".repeat(4)
        val manifestBody = """
            {
              "schemaVersion": 1,
              "tagName": "v0.25.0",
              "version": "0.25.0",
              "prerelease": false,
              "assets": [
                {
                  "name": "codexhost-0.25.0-android.apk",
                  "size": 1024,
                  "sha256": "$digest"
                }
              ]
            }
        """.trimIndent()

        MockWebServer().use { githubServer ->
            MockWebServer().use { cnbServer ->
                githubServer.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", githubServer.url("/cdn/release-manifest.json").toString()),
                )
                githubServer.enqueue(MockResponse().setBody(manifestBody))
                cnbServer.enqueue(MockResponse().setResponseCode(503))

                val client = OkHttpClient.Builder().followRedirects(false).build()
                val available = ReleaseUpdates.checkDualManifests(
                    installed = "0.24.0",
                    githubManifestUrl = githubServer.url("/latest/download/release-manifest.json").toString(),
                    cnbManifestUrl = cnbServer.url("/cnb/release-manifest.json").toString(),
                    client = client,
                    validateGitHubUrl = { true },
                    validateCnbUrl = { true },
                    freshnessWaitMs = 200,
                )
                assertNotNull(available)
                assertEquals("v0.25.0", available!!.version)
                assertEquals(digest, available.apkSha256)
                assertEquals(
                    "https://github.com/BytePioneer-AI/codex-host/releases/download/v0.25.0/codexhost-0.25.0-android.apk",
                    available.apkUrl,
                )
                assertEquals(
                    listOf(
                        "https://dl.chost.dev/releases/v0.25.0/codexhost-0.25.0-android.apk",
                        "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.25.0/codexhost-0.25.0-android.apk",
                    ),
                    available.alternateApkUrls,
                )

                // When GitHub fails and CNB succeeds, CNB becomes primary with R2 & GitHub as alternates.
                githubServer.enqueue(MockResponse().setResponseCode(503))
                cnbServer.enqueue(MockResponse().setBody(manifestBody))
                val cnbAvailable = ReleaseUpdates.checkDualManifests(
                    installed = "0.24.0",
                    githubManifestUrl = githubServer.url("/latest/download/release-manifest.json").toString(),
                    cnbManifestUrl = cnbServer.url("/cnb/release-manifest.json").toString(),
                    client = client,
                    validateGitHubUrl = { true },
                    validateCnbUrl = { true },
                    freshnessWaitMs = 200,
                )
                assertNotNull(cnbAvailable)
                assertEquals(
                    "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.25.0/codexhost-0.25.0-android.apk",
                    cnbAvailable!!.apkUrl,
                )
                assertEquals(
                    listOf(
                        "https://dl.chost.dev/releases/v0.25.0/codexhost-0.25.0-android.apk",
                        "https://github.com/BytePioneer-AI/codex-host/releases/download/v0.25.0/codexhost-0.25.0-android.apk",
                    ),
                    cnbAvailable.alternateApkUrls,
                )

                // When both GitHub and CNB fail, R2 succeeds as primary with CNB & GitHub as alternates.
                MockWebServer().use { r2Server ->
                    githubServer.enqueue(MockResponse().setResponseCode(503))
                    cnbServer.enqueue(MockResponse().setResponseCode(503))
                    r2Server.enqueue(MockResponse().setBody(manifestBody))
                    val r2Available = ReleaseUpdates.checkDualManifests(
                        installed = "0.24.0",
                        githubManifestUrl = githubServer.url("/latest/download/release-manifest.json").toString(),
                        cnbManifestUrl = cnbServer.url("/cnb/release-manifest.json").toString(),
                        r2ManifestUrl = r2Server.url("/releases/latest/release-manifest.json").toString(),
                        client = client,
                        validateGitHubUrl = { true },
                        validateCnbUrl = { true },
                        validateR2Url = { true },
                        freshnessWaitMs = 200,
                    )
                    assertNotNull(r2Available)
                    assertEquals(
                        "https://dl.chost.dev/releases/v0.25.0/codexhost-0.25.0-android.apk",
                        r2Available!!.apkUrl,
                    )
                    assertEquals(
                        listOf(
                            "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.25.0/codexhost-0.25.0-android.apk",
                            "https://github.com/BytePioneer-AI/codex-host/releases/download/v0.25.0/codexhost-0.25.0-android.apk",
                        ),
                        r2Available.alternateApkUrls,
                    )
                }
            }
        }
    }

    @Test
    fun throwsTimeoutInsteadOfNullWhenDiscoveryTimesOutAndReturnsNullOnlyOnExplicit404() {
        MockWebServer().use { githubServer ->
            MockWebServer().use { cnbServer ->
                val client = OkHttpClient.Builder()
                    .followRedirects(false)
                    .callTimeout(5, TimeUnit.SECONDS)
                    .readTimeout(5, TimeUnit.SECONDS)
                    .build()

                // 1. Both sources hang beyond overallTimeoutMs -> throws IOException instead of returning null.
                githubServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
                cnbServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
                try {
                    ReleaseUpdates.checkDualManifests(
                        installed = "0.24.0",
                        githubManifestUrl = githubServer.url("/latest/download/release-manifest.json").toString(),
                        cnbManifestUrl = cnbServer.url("/cnb/release-manifest.json").toString(),
                        client = client,
                        validateGitHubUrl = { true },
                        validateCnbUrl = { true },
                        freshnessWaitMs = 50,
                        overallTimeoutMs = 150,
                    )
                    fail("Expected IOException when both sources time out")
                } catch (error: IOException) {
                    assertTrue(error.message?.contains("timed out") == true)
                }

                // 2. One source explicitly returns 404 and the other hangs beyond overallTimeoutMs -> throws IOException.
                githubServer.enqueue(MockResponse().setResponseCode(404))
                cnbServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
                try {
                    ReleaseUpdates.checkDualManifests(
                        installed = "0.24.0",
                        githubManifestUrl = githubServer.url("/latest/download/release-manifest.json").toString(),
                        cnbManifestUrl = cnbServer.url("/cnb/release-manifest.json").toString(),
                        client = client,
                        validateGitHubUrl = { true },
                        validateCnbUrl = { true },
                        freshnessWaitMs = 50,
                        overallTimeoutMs = 150,
                    )
                    fail("Expected IOException when one source returns 404 and the other times out")
                } catch (error: IOException) {
                    assertTrue(error.message?.contains("timed out") == true)
                }

                // 3. Both sources explicitly settle as null (404) -> returns null.
                githubServer.enqueue(MockResponse().setResponseCode(404))
                cnbServer.enqueue(MockResponse().setResponseCode(404))
                val neitherAvailable = ReleaseUpdates.checkDualManifests(
                    installed = "0.24.0",
                    githubManifestUrl = githubServer.url("/latest/download/release-manifest.json").toString(),
                    cnbManifestUrl = cnbServer.url("/cnb/release-manifest.json").toString(),
                    client = client,
                    validateGitHubUrl = { true },
                    validateCnbUrl = { true },
                    freshnessWaitMs = 50,
                    overallTimeoutMs = 1_000,
                )
                assertNull(neitherAvailable)
            }
        }
    }

    @Test
    fun downloadsApkVerifiesRequiredSha256AndFallsBackToMirror() {
        val payload = "codexhost-apk-payload-bytes".toByteArray()
        val expectedSha = MessageDigest.getInstance("SHA-256")
            .digest(payload)
            .joinToString("") { "%02x".format(it) }
        val tempDir = File(System.getProperty("java.io.tmpdir"), "codexhost-update-test-${System.nanoTime()}")
        try {
            MockWebServer().use { server ->
                // Primary fails, alternate succeeds after redirect.
                server.enqueue(MockResponse().setResponseCode(502))
                server.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", server.url("/cdn/app.apk").toString()),
                )
                server.enqueue(MockResponse().setBody(String(payload)))

                var lastDownloaded = 0L
                val target = File(tempDir, "codexhost-0.25.0.apk")
                val file = ReleaseUpdates.downloadApk(
                    url = server.url("/primary/app.apk").toString(),
                    expectedSha256 = expectedSha,
                    destination = target,
                    onProgress = { downloaded, _ -> lastDownloaded = downloaded },
                    client = OkHttpClient.Builder().followRedirects(false).build(),
                    validateUrl = { true },
                    alternateUrls = listOf(server.url("/mirror/app.apk").toString()),
                )
                assertArrayEquals(payload, file.readBytes())
                assertEquals(payload.size.toLong(), lastDownloaded)

                // Missing SHA-256 must fail closed.
                try {
                    ReleaseUpdates.downloadApk(
                        url = server.url("/download/no-sha.apk").toString(),
                        expectedSha256 = null,
                        destination = File(tempDir, "no-sha.apk"),
                        onProgress = { _, _ -> },
                        client = OkHttpClient.Builder().followRedirects(false).build(),
                        validateUrl = { true },
                    )
                    fail("Expected ChecksumMismatchException for missing SHA-256")
                } catch (_: ReleaseUpdates.ChecksumMismatchException) {
                    assertFalse(File(tempDir, "no-sha.apk").exists())
                }

                // Corrupted payload must fail and clean up.
                server.enqueue(MockResponse().setBody("corrupted-bytes"))
                try {
                    ReleaseUpdates.downloadApk(
                        url = server.url("/download/bad.apk").toString(),
                        expectedSha256 = expectedSha,
                        destination = File(tempDir, "bad.apk"),
                        onProgress = { _, _ -> },
                        client = OkHttpClient.Builder().followRedirects(false).build(),
                        validateUrl = { true },
                    )
                    fail("Expected ChecksumMismatchException")
                } catch (_: ReleaseUpdates.ChecksumMismatchException) {
                    assertFalse(File(tempDir, "bad.apk").exists())
                }
            }
        } finally {
            tempDir.deleteRecursively()
        }
    }
}

package ai.bytepioneer.codexhost.android

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

internal object ReleaseUpdates {
    private const val OFFICIAL_REPO = "BytePioneer-AI/codex-host"
    private const val REPOSITORY = "/$OFFICIAL_REPO/releases"
    internal const val GITHUB_LATEST_MANIFEST_URL =
        "https://github.com$REPOSITORY/latest/download/release-manifest.json"
    internal const val CNB_LATEST_MANIFEST_URL =
        "https://cnb.cool/$OFFICIAL_REPO/-/releases/latest/download/release-manifest.json"
    internal const val R2_LATEST_MANIFEST_URL =
        "https://dl.chost.dev/releases/latest/release-manifest.json"
    private const val MAX_MANIFEST_BYTES = 512L * 1024L
    private const val MAX_APK_BYTES = 100L * 1024L * 1024L
    private const val MAX_REDIRECTS = 5
    private const val FRESHNESS_WAIT_MS = 1_500L
    private const val OVERALL_DISCOVERY_TIMEOUT_MS = 15_000L

    internal enum class Source(val tieBreakRank: Int) {
        GITHUB(2),
        R2(1),
        CNB(0),
    }

    internal data class ManifestMirror(
        val source: Source,
        val manifestUrl: String,
        val validateUrl: (HttpUrl) -> Boolean,
    )

    private val allowedGitHubHosts = setOf(
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
    )

    private val allowedCnbHosts = setOf(
        "cnb.cool",
        "asset.cnb.cool",
    )

    private val allowedR2Hosts = setOf(
        "dl.chost.dev",
    )

    private val ALLOWED_DOWNLOAD_HOSTS = allowedGitHubHosts + allowedCnbHosts + allowedR2Hosts

    private val fallbackDownloadOrder = listOf(Source.R2, Source.CNB, Source.GITHUB)

    private val defaultManifestMirrors = listOf(
        ManifestMirror(Source.GITHUB, GITHUB_LATEST_MANIFEST_URL, ::isAllowedGitHubUrl),
        ManifestMirror(Source.R2, R2_LATEST_MANIFEST_URL, ::isAllowedR2Url),
        ManifestMirror(Source.CNB, CNB_LATEST_MANIFEST_URL, ::isAllowedCnbUrl),
    )

    private val manifestClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .callTimeout(15, TimeUnit.SECONDS)
        .build()

    private val downloadClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .callTimeout(5, TimeUnit.MINUTES)
        .build()

    private val json = Json { ignoreUnknownKeys = true }
    private val stableTag = Regex("v?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)")
    private val sha256Pattern = Regex("sha256:([0-9a-fA-F]{64})")
    private val rawSha256Hex = Regex("[0-9a-fA-F]{64}")
    private val safeAssetName = Regex("[A-Za-z0-9._-]+")
    private val redirectCodes = setOf(301, 302, 303, 307, 308)

    @Serializable
    private data class ManifestAsset(
        val name: String,
        val size: Long,
        val sha256: String,
    )

    @Serializable
    private data class ReleaseManifest(
        val schemaVersion: Int,
        val tagName: String,
        val version: String,
        val prerelease: Boolean = true,
        val assets: List<ManifestAsset> = emptyList(),
    )

    private data class DiscoveredManifest(
        val source: Source,
        val tagName: String,
        val version: String,
        val apkName: String?,
        val apkSha256: String?,
    )

    class Available(
        val version: String,
        val apkUrl: String?,
        val apkSha256: String?,
        val releaseUrl: String,
        val alternateApkUrls: List<String> = emptyList(),
    )

    class ChecksumMismatchException : IOException("APK checksum verification failed")

    fun check(installed: String): Available? = checkManifests(
        installed = installed,
        mirrors = defaultManifestMirrors,
        client = manifestClient,
    )

    internal fun checkFromEndpoint(
        installed: String,
        endpointUrl: String,
        client: OkHttpClient = manifestClient,
        source: Source = Source.GITHUB,
        validateUrl: (HttpUrl) -> Boolean = { true },
    ): Available? {
        val manifest = fetchManifest(endpointUrl, source, client, validateUrl) ?: return null
        return toAvailable(installed, manifest, candidates = listOf(manifest))
    }

    internal fun checkManifests(
        installed: String,
        mirrors: List<ManifestMirror>,
        client: OkHttpClient = manifestClient,
        freshnessWaitMs: Long = FRESHNESS_WAIT_MS,
        overallTimeoutMs: Long = OVERALL_DISCOVERY_TIMEOUT_MS,
    ): Available? {
        if (mirrors.isEmpty()) return null
        val executor = Executors.newFixedThreadPool(mirrors.size)
        try {
            val futures = mirrors.map { mirror ->
                executor.submit(Callable {
                    runCatching { fetchManifest(mirror.manifestUrl, mirror.source, client, mirror.validateUrl) }
                })
            }

            val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(overallTimeoutMs)
            val results = MutableList<Result<DiscoveredManifest?>?>(mirrors.size) { null }
            var firstSuccessNanos: Long? = null

            while (System.nanoTime() < deadlineNanos) {
                var completedCount = 0
                for (index in futures.indices) {
                    if (results[index] == null && futures[index].isDone) {
                        val settled = runCatching { futures[index].get() }.getOrElse { Result.failure(it) }
                        results[index] = settled
                        if (settled.getOrNull() != null && firstSuccessNanos == null) {
                            firstSuccessNanos = System.nanoTime()
                        }
                    }
                    if (results[index] != null) completedCount += 1
                }
                if (completedCount == futures.size) break
                if (firstSuccessNanos != null) {
                    val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - firstSuccessNanos)
                    if (elapsedMs >= freshnessWaitMs) break
                }
                Thread.sleep(20)
            }

            for (future in futures) {
                future.cancel(true)
            }

            val manifests = results.mapNotNull { it?.getOrNull() }

            if (manifests.isEmpty()) {
                val firstError = results.firstNotNullOfOrNull { it?.exceptionOrNull() }
                if (firstError != null) {
                    throw (firstError as? IOException ?: IOException(firstError.message, firstError))
                }
                if (results.any { it == null }) {
                    throw IOException("Release discovery timed out")
                }
                return null
            }

            val winner = manifests.maxWith(
                Comparator<DiscoveredManifest> { left, right ->
                    val cmp = compareStableVersions(left.version, right.version)
                    if (cmp != 0) cmp else left.source.tieBreakRank.compareTo(right.source.tieBreakRank)
                },
            )
            return toAvailable(installed, winner, manifests)
        } finally {
            executor.shutdownNow()
        }
    }

    internal fun checkDualManifests(
        installed: String,
        githubManifestUrl: String,
        cnbManifestUrl: String,
        r2ManifestUrl: String? = null,
        client: OkHttpClient = manifestClient,
        validateGitHubUrl: (HttpUrl) -> Boolean = ::isAllowedGitHubUrl,
        validateCnbUrl: (HttpUrl) -> Boolean = ::isAllowedCnbUrl,
        validateR2Url: (HttpUrl) -> Boolean = ::isAllowedR2Url,
        freshnessWaitMs: Long = FRESHNESS_WAIT_MS,
        overallTimeoutMs: Long = OVERALL_DISCOVERY_TIMEOUT_MS,
    ): Available? {
        val mirrors = buildList {
            add(ManifestMirror(Source.GITHUB, githubManifestUrl, validateGitHubUrl))
            if (r2ManifestUrl != null) {
                add(ManifestMirror(Source.R2, r2ManifestUrl, validateR2Url))
            }
            add(ManifestMirror(Source.CNB, cnbManifestUrl, validateCnbUrl))
        }
        return checkManifests(
            installed = installed,
            mirrors = mirrors,
            client = client,
            freshnessWaitMs = freshnessWaitMs,
            overallTimeoutMs = overallTimeoutMs,
        )
    }

    internal fun apkDownloadUrl(source: Source, tagName: String, apkName: String): String = when (source) {
        Source.GITHUB -> "https://github.com$REPOSITORY/download/$tagName/$apkName"
        Source.R2 -> "https://dl.chost.dev/releases/$tagName/$apkName"
        Source.CNB -> "https://cnb.cool/$OFFICIAL_REPO/-/releases/download/$tagName/$apkName"
    }

    private fun toAvailable(
        installed: String,
        winner: DiscoveredManifest,
        candidates: List<DiscoveredManifest>,
    ): Available? {
        if (!isNewer(winner.tagName, installed)) return null
        val apkName = winner.apkName
        val apkSha256 = winner.apkSha256
        val shaConflict = apkName != null && apkSha256 != null && candidates.any { other ->
            other !== winner &&
                other.version == winner.version &&
                other.apkName == apkName &&
                other.apkSha256 != null &&
                !other.apkSha256.equals(apkSha256, ignoreCase = true)
        }

        val primaryUrl: String?
        val alternates: List<String>
        if (apkName != null && apkSha256 != null) {
            primaryUrl = apkDownloadUrl(winner.source, winner.tagName, apkName)
            alternates = if (shaConflict) {
                emptyList()
            } else {
                fallbackDownloadOrder
                    .filter { it != winner.source }
                    .map { apkDownloadUrl(it, winner.tagName, apkName) }
            }
        } else {
            primaryUrl = null
            alternates = emptyList()
        }

        return Available(
            version = winner.tagName,
            apkUrl = primaryUrl,
            apkSha256 = apkSha256,
            releaseUrl = "https://github.com$REPOSITORY/tag/${winner.tagName}",
            alternateApkUrls = alternates,
        )
    }

    private fun fetchManifest(
        endpointUrl: String,
        source: Source,
        client: OkHttpClient,
        validateUrl: (HttpUrl) -> Boolean,
    ): DiscoveredManifest? {
        executeWithSafeRedirects(
            url = endpointUrl,
            client = client,
            validateUrl = validateUrl,
            headers = mapOf(
                "Accept" to "application/json",
                "User-Agent" to "codexhost-android-updater",
            ),
        ).use { response ->
            if (response.code == 404) return null
            if (!response.isSuccessful) {
                throw IOException("Release manifest unavailable (${response.code})")
            }
            val body = response.body ?: throw IOException("Empty release manifest response")
            val contentLength = body.contentLength()
            if (contentLength > MAX_MANIFEST_BYTES) {
                throw IOException("Release manifest exceeds maximum size")
            }
            val rawText = readBoundedUtf8(body.byteStream(), MAX_MANIFEST_BYTES)
            val manifest = json.decodeFromString<ReleaseManifest>(rawText)
            return validateManifest(manifest, source)
        }
    }

    private fun validateManifest(manifest: ReleaseManifest, source: Source): DiscoveredManifest {
        if (manifest.schemaVersion != 1 || manifest.prerelease) {
            throw IOException("Unsupported release manifest")
        }
        if (!manifest.tagName.startsWith("v") || manifest.tagName != "v${manifest.version}") {
            throw IOException("Release manifest tagName/version mismatch")
        }
        if (stableTag.matchEntire(manifest.version) == null) {
            throw IOException("Invalid release manifest version")
        }
        val expectedApkName = "codexhost-${manifest.version}-android.apk"
        val validAssets = manifest.assets.filter { asset ->
            safeAssetName.matches(asset.name) &&
                asset.name.endsWith(".apk", ignoreCase = true) &&
                asset.size in 1..MAX_APK_BYTES &&
                rawSha256Hex.matches(asset.sha256)
        }
        val chosen = validAssets.firstOrNull { it.name == expectedApkName }
            ?: validAssets.firstOrNull()
        return DiscoveredManifest(
            source = source,
            tagName = manifest.tagName,
            version = manifest.version,
            apkName = chosen?.name,
            apkSha256 = chosen?.sha256?.lowercase(),
        )
    }

    private fun executeWithSafeRedirects(
        url: String,
        client: OkHttpClient,
        validateUrl: (HttpUrl) -> Boolean,
        headers: Map<String, String> = emptyMap(),
    ): Response {
        var currentUrl = url.toHttpUrlOrNull() ?: throw IOException("Invalid update URL")
        if (!validateUrl(currentUrl)) throw IOException("Untrusted update URL")

        var redirects = 0
        while (true) {
            val builder = Request.Builder().url(currentUrl)
            for ((k, v) in headers) {
                builder.header(k, v)
            }
            val response = client.newCall(builder.build()).execute()
            if (response.code in redirectCodes) {
                val location = response.header("Location")
                response.close()
                if (location.isNullOrBlank()) throw IOException("Redirect missing Location")
                redirects += 1
                if (redirects > MAX_REDIRECTS) throw IOException("Too many redirects")
                val nextUrl = currentUrl.resolve(location)
                    ?: throw IOException("Invalid redirect URL")
                if (!validateUrl(nextUrl)) throw IOException("Untrusted redirect host")
                currentUrl = nextUrl
                continue
            }
            return response
        }
    }

    private fun readBoundedUtf8(input: java.io.InputStream, maxBytes: Long): String {
        val output = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(8 * 1024)
        var total = 0L
        input.use { stream ->
            while (true) {
                val read = stream.read(buffer)
                if (read == -1) break
                total += read
                if (total > maxBytes) {
                    throw IOException("Release manifest exceeds maximum size")
                }
                output.write(buffer, 0, read)
            }
        }
        return output.toString(Charsets.UTF_8.name())
    }

    internal fun downloadApk(
        url: String,
        expectedSha256: String?,
        destination: File,
        onProgress: (downloaded: Long, total: Long) -> Unit,
        client: OkHttpClient = downloadClient,
        validateUrl: (HttpUrl) -> Boolean = ::isAllowedDownloadUrl,
        alternateUrls: List<String> = emptyList(),
    ): File {
        val normalizedSha = expectedSha256?.trim()?.lowercase()?.takeIf { rawSha256Hex.matches(it) }
            ?: throw ChecksumMismatchException()

        val candidates = buildList {
            add(url)
            for (alt in alternateUrls) {
                if (alt != url) add(alt)
            }
        }

        var lastError: Throwable? = null
        for (candidateUrl in candidates) {
            try {
                return downloadSingleApk(
                    url = candidateUrl,
                    expectedSha256 = normalizedSha,
                    destination = destination,
                    onProgress = onProgress,
                    client = client,
                    validateUrl = validateUrl,
                )
            } catch (error: Throwable) {
                lastError = error
            }
        }
        throw (lastError ?: IOException("APK download failed"))
    }

    private fun downloadSingleApk(
        url: String,
        expectedSha256: String,
        destination: File,
        onProgress: (downloaded: Long, total: Long) -> Unit,
        client: OkHttpClient,
        validateUrl: (HttpUrl) -> Boolean,
    ): File {
        executeWithSafeRedirects(url = url, client = client, validateUrl = validateUrl).use { response ->
            if (!response.isSuccessful) {
                throw IOException("APK download failed (${response.code})")
            }
            val body = response.body ?: throw IOException("Empty APK response")
            val totalBytes = body.contentLength()
            if (totalBytes > MAX_APK_BYTES) throw IOException("APK exceeds maximum allowed size")

            destination.parentFile?.mkdirs()
            val tempFile = File(destination.parentFile, "${destination.name}.part")
            tempFile.delete()
            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            try {
                body.byteStream().use { input ->
                    FileOutputStream(tempFile).use { output ->
                        val buffer = ByteArray(16 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read == -1) break
                            downloaded += read
                            if (downloaded > MAX_APK_BYTES) {
                                throw IOException("APK exceeds maximum allowed size")
                            }
                            digest.update(buffer, 0, read)
                            output.write(buffer, 0, read)
                            onProgress(downloaded, totalBytes)
                        }
                        output.flush()
                    }
                }
                val actual = digest.digest().joinToString("") { "%02x".format(it) }
                if (!actual.equals(expectedSha256, ignoreCase = true)) {
                    throw ChecksumMismatchException()
                }
                if (destination.exists()) destination.delete()
                if (!tempFile.renameTo(destination)) {
                    tempFile.copyTo(destination, overwrite = true)
                    tempFile.delete()
                }
                return destination
            } catch (error: Throwable) {
                tempFile.delete()
                throw error
            }
        }
    }

    private fun isAllowedHostUrl(url: HttpUrl, allowedHosts: Set<String>): Boolean =
        url.isHttps &&
            url.port == 443 &&
            url.username.isEmpty() &&
            url.password.isEmpty() &&
            url.host.lowercase() in allowedHosts

    internal fun isAllowedGitHubUrl(url: HttpUrl): Boolean =
        isAllowedHostUrl(url, allowedGitHubHosts)

    internal fun isAllowedCnbUrl(url: HttpUrl): Boolean =
        isAllowedHostUrl(url, allowedCnbHosts)

    internal fun isAllowedR2Url(url: HttpUrl): Boolean =
        isAllowedHostUrl(url, allowedR2Hosts)

    internal fun isAllowedDownloadUrl(url: HttpUrl): Boolean =
        isAllowedHostUrl(url, ALLOWED_DOWNLOAD_HOSTS)

    internal fun parseSha256Digest(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        return sha256Pattern.matchEntire(raw.trim())?.groupValues?.get(1)?.lowercase()
    }

    private fun compareStableVersions(left: String, right: String): Int {
        val leftParts = stableTag.matchEntire(left)?.groupValues?.drop(1)?.map(String::toBigInteger) ?: return 0
        val rightParts = stableTag.matchEntire(right)?.groupValues?.drop(1)?.map(String::toBigInteger) ?: return 0
        for ((a, b) in leftParts.zip(rightParts)) {
            val cmp = a.compareTo(b)
            if (cmp != 0) return cmp
        }
        return 0
    }

    internal fun isNewer(latest: String, installed: String): Boolean {
        val next = stableTag.matchEntire(latest)?.groupValues?.drop(1)?.map(String::toBigInteger) ?: return false
        val current = stableTag.matchEntire(installed.substringBefore('-'))?.groupValues?.drop(1)
            ?.map(String::toBigInteger) ?: return false
        return next.zip(current).firstOrNull { (a, b) -> a != b }?.let { (a, b) -> a > b } ?: ('-' in installed)
    }
}

package ai.bytepioneer.codexhost.android.core

import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

internal interface AccountSessionStorage {
    fun loadSession(): AccountSession?
    fun saveSession(session: AccountSession)
    fun clearSession()
    fun getOrCreateMobileDeviceId(): String
}

internal open class AccountApiException(
    message: String,
    val httpStatus: Int? = null,
    cause: Throwable? = null,
) : Exception(message, cause)

internal class AccountNotSignedInException : AccountApiException("Not signed in to a CodexHost account")

internal class AccountAuthExpiredException(
    message: String = "Account session expired",
) : AccountApiException(message, httpStatus = 401)

internal sealed interface DeviceLoginPollResult {
    data object Pending : DeviceLoginPollResult
    data object SlowDown : DeviceLoginPollResult
    data object Expired : DeviceLoginPollResult
    data object Denied : DeviceLoginPollResult
    data class Approved(val session: AccountSession) : DeviceLoginPollResult
}

internal enum class DevicePairErrorCode {
    REJECTED,
    EXPIRED,
    FAILED,
    AUTH_EXPIRED,
    NETWORK,
}

internal class DevicePairException(
    val code: DevicePairErrorCode,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

internal sealed interface PairProgress {
    data object Connecting : PairProgress
    data class Verifying(val sasCode: String) : PairProgress
}

internal data class PairCompletedResult(
    val requestId: String,
    val sasCode: String,
    val payload: PairPeerSharePayload,
)

internal sealed interface RelayPairAttemptResult {
    data class Approved(val response: RelayAccountPairResponse) : RelayPairAttemptResult
    data class Rejected(val message: String?) : RelayPairAttemptResult
    data object Unavailable : RelayPairAttemptResult
}

internal class AccountApiClient(
    private val storage: AccountSessionStorage,
    baseUrl: String = DEFAULT_ACCOUNT_SERVICE_URL,
    relayBaseUrl: String = DEFAULT_RELAY_V2_URL,
    private val httpClient: OkHttpClient = defaultHttpClient,
    private val allowInsecureRelayHttpForTesting: Boolean = false,
) {
    private val normalizedBaseUrl = baseUrl.trimEnd('/')
    private val normalizedRelayBaseUrl = relayBaseUrl.trimEnd('/')
    private val refreshLock = Any()
    private val sessionLock = Any()
    private var sessionEpoch: Long = 0L

    fun currentSession(): AccountSession? = storage.loadSession()

    fun mobileDeviceId(): String = storage.getOrCreateMobileDeviceId()

    fun startDeviceLogin(
        clientName: String,
        clientKind: String = "android",
    ): DeviceLoginStart {
        val body = buildJsonObject {
            put("clientKind", clientKind)
            put("clientName", clientName.ifBlank { "CodexHost Android" })
        }.toString()
        val request = Request.Builder()
            .url("$normalizedBaseUrl/v1/device/start")
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        execute(request).use { response ->
            if (!response.isSuccessful) {
                throw AccountApiException(
                    readServerError(response, "Failed to start sign-in"),
                    httpStatus = response.code,
                )
            }
            val text = response.body?.string().orEmpty()
            return runCatching { AccountJson.decodeFromString<DeviceLoginStart>(text) }
                .getOrElse { throw AccountApiException("Invalid device login response", cause = it) }
        }
    }

    fun pollDeviceLogin(deviceCode: String): DeviceLoginPollResult {
        val body = buildJsonObject {
            put("deviceCode", deviceCode)
        }.toString()
        val request = Request.Builder()
            .url("$normalizedBaseUrl/v1/device/poll")
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        execute(request).use { response ->
            if (response.code == 400 || response.code == 404 || response.code == 410) {
                return DeviceLoginPollResult.Expired
            }
            if (!response.isSuccessful) {
                return DeviceLoginPollResult.Pending
            }
            val text = response.body?.string().orEmpty()
            val parsed = runCatching {
                AccountJson.decodeFromString<DeviceLoginPollResponse>(text)
            }.getOrNull() ?: return DeviceLoginPollResult.Pending

            return when (parsed.status) {
                "pending" -> DeviceLoginPollResult.Pending
                "slow_down" -> DeviceLoginPollResult.SlowDown
                "expired" -> DeviceLoginPollResult.Expired
                "denied" -> DeviceLoginPollResult.Denied
                "approved" -> {
                    val accessToken = parsed.accessToken?.takeIf { it.isNotBlank() }
                    val refreshToken = parsed.refreshToken?.takeIf { it.isNotBlank() }
                    val user = parsed.user
                    if (accessToken == null || refreshToken == null || user == null) {
                        throw AccountApiException("Incomplete sign-in response from account service")
                    }
                    val session = AccountSession(
                        accessToken = accessToken,
                        refreshToken = refreshToken,
                        relayToken = parsed.relayToken?.takeIf { it.isNotBlank() },
                        user = user,
                    )
                    synchronized(sessionLock) {
                        sessionEpoch += 1L
                        storage.saveSession(session)
                    }
                    DeviceLoginPollResult.Approved(session)
                }
                else -> DeviceLoginPollResult.Pending
            }
        }
    }

    fun refreshSession(failedAccessToken: String? = null): AccountSession =
        refreshSessionWithEpoch(failedAccessToken = failedAccessToken, expectedEpoch = null)

    private fun refreshSessionWithEpoch(
        failedAccessToken: String?,
        expectedEpoch: Long?,
    ): AccountSession {
        var staleRefreshedSession: AccountSession? = null
        val refreshed: AccountSession? = synchronized(refreshLock) {
            val (epoch, current) = synchronized(sessionLock) {
                if (expectedEpoch != null && sessionEpoch != expectedEpoch) {
                    throw AccountNotSignedInException()
                }
                val loaded = storage.loadSession() ?: throw AccountNotSignedInException()
                sessionEpoch to loaded
            }
            // Another thread already refreshed while we were waiting on the lock.
            if (failedAccessToken != null && current.accessToken != failedAccessToken) {
                current
            } else {
                val body = buildJsonObject {
                    put("refreshToken", current.refreshToken)
                }.toString()
                val request = Request.Builder()
                    .url("$normalizedBaseUrl/v1/auth/refresh")
                    .post(body.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
                execute(request).use { response ->
                    if (response.code == 400 || response.code == 401 || response.code == 403) {
                        synchronized(sessionLock) {
                            if (sessionEpoch == epoch) {
                                storage.clearSession()
                            }
                        }
                        throw AccountAuthExpiredException(
                            readServerError(response, "Account session expired"),
                        )
                    }
                    if (!response.isSuccessful) {
                        throw AccountApiException(
                            readServerError(response, "Failed to refresh session"),
                            httpStatus = response.code,
                        )
                    }
                    val text = response.body?.string().orEmpty()
                    val parsed = runCatching {
                        AccountJson.decodeFromString<AuthRefreshResponse>(text)
                    }.getOrElse {
                        throw AccountApiException("Invalid token refresh response", cause = it)
                    }
                    if (parsed.accessToken.isBlank() || parsed.refreshToken.isBlank()) {
                        throw AccountApiException("Incomplete token refresh response")
                    }
                    val updated = AccountSession(
                        accessToken = parsed.accessToken,
                        refreshToken = parsed.refreshToken,
                        relayToken = parsed.relayToken?.takeIf { it.isNotBlank() } ?: current.relayToken,
                        user = parsed.user ?: current.user,
                    )
                    val saved = synchronized(sessionLock) {
                        if (sessionEpoch == epoch) {
                            storage.saveSession(updated)
                            true
                        } else {
                            false
                        }
                    }
                    if (saved) {
                        updated
                    } else {
                        staleRefreshedSession = updated
                        null
                    }
                }
            }
        }
        staleRefreshedSession?.let { stale ->
            revokeSessionBestEffort(stale)
            throw AccountNotSignedInException()
        }
        return refreshed ?: throw AccountNotSignedInException()
    }

    fun logout() {
        val current = synchronized(sessionLock) {
            sessionEpoch += 1L
            val loaded = storage.loadSession()
            storage.clearSession()
            loaded
        }
        if (current == null) return
        revokeSessionBestEffort(current)
    }

    private fun revokeSessionBestEffort(session: AccountSession) {
        runCatching {
            val body = buildJsonObject {
                put("refreshToken", session.refreshToken)
            }.toString()
            val request = Request.Builder()
                .url("$normalizedBaseUrl/v1/auth/logout")
                .header("Authorization", "Bearer ${session.accessToken}")
                .post(body.toRequestBody(JSON_MEDIA_TYPE))
                .build()
            httpClient.newCall(request).execute().close()
        }
    }

    fun ensureRelayToken(forceRefresh: Boolean = false): String? {
        val (epoch, current) = synchronized(sessionLock) {
            val loaded = storage.loadSession() ?: return null
            sessionEpoch to loaded
        }
        if (!forceRefresh && !current.relayToken.isNullOrBlank()) {
            return current.relayToken
        }
        return runCatching {
            executeAuthorized { token ->
                Request.Builder()
                    .url("$normalizedBaseUrl/v1/relay-token")
                    .header("Authorization", "Bearer $token")
                    .post("{}".toRequestBody(JSON_MEDIA_TYPE))
                    .build()
            }.use { response ->
                if (!response.isSuccessful) return@use current.relayToken
                val parsed = AccountJson.decodeFromString<RelayTokenResponse>(
                    response.body?.string().orEmpty(),
                )
                val fresh = parsed.relayToken.trim().takeIf { it.isNotEmpty() } ?: return@use current.relayToken
                synchronized(sessionLock) {
                    if (sessionEpoch == epoch) {
                        val latest = storage.loadSession()
                        if (latest != null) {
                            storage.saveSession(latest.copy(relayToken = fresh))
                        }
                    }
                }
                fresh
            }
        }.getOrElse { current.relayToken }
    }

    private fun isTrustedOfficialRelayHost(host: String): Boolean {
        val lower = host.lowercase()
        if (lower == "ws.chost.dev") return true
        val suffix = ".n.chost.dev"
        if (!lower.endsWith(suffix)) return false
        val label = lower.removeSuffix(suffix)
        if (label.isEmpty() || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
            return false
        }
        return label.all { ch -> ch in 'a'..'z' || ch in '0'..'9' || ch == '-' }
    }

    private fun isAllowedRelayBaseUrl(rawUrl: String): Boolean {
        val parsed = rawUrl.toHttpUrlOrNull() ?: return false
        if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return false
        if (parsed.isHttps && parsed.port == 443 && isTrustedOfficialRelayHost(parsed.host)) {
            return true
        }
        val configured = normalizedRelayBaseUrl.toHttpUrlOrNull()
        if (configured != null &&
            parsed.scheme == configured.scheme &&
            parsed.host.equals(configured.host, ignoreCase = true) &&
            parsed.port == configured.port
        ) {
            if (parsed.isHttps) return true
            if (allowInsecureRelayHttpForTesting && parsed.scheme == "http") return true
        }
        return false
    }

    private fun executeRelayWithTokenRetry(
        targetBase: String,
        buildRequest: (relayToken: String) -> Request,
    ): Response? {
        if (!isAllowedRelayBaseUrl(targetBase)) return null
        val initialToken = synchronized(sessionLock) {
            storage.loadSession()?.relayToken?.trim()?.takeIf { it.isNotEmpty() }
        } ?: ensureRelayToken()?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val first = runCatching { execute(buildRequest(initialToken)) }.getOrNull() ?: return null
        if (first.code != 401) return first
        first.close()
        val refreshed = ensureRelayToken(forceRefresh = true) ?: return null
        if (refreshed == initialToken) return null
        return runCatching { execute(buildRequest(refreshed)) }.getOrNull()
    }

    fun fetchRelayOnlineHosts(): List<RelayOnlineHost>? {
        val response = executeRelayWithTokenRetry(normalizedRelayBaseUrl) { token ->
            Request.Builder()
                .url("$normalizedRelayBaseUrl/v2/account/hosts")
                .header("Authorization", "Bearer $token")
                .get()
                .build()
        } ?: return null
        return response.use { res ->
            if (!res.isSuccessful) return@use null
            val text = res.body?.string().orEmpty()
            runCatching {
                AccountJson.decodeFromString<RelayAccountHostsResponse>(text).hosts
            }.getOrNull()
        }
    }

    fun sendRelayPairRequest(
        relayBaseUrlOverride: String?,
        hostId: String,
        requestId: String,
        fromDeviceId: String,
        fromName: String,
        initiatorPubKey: String,
        fromPlatform: String = "android",
    ): RelayPairAttemptResult {
        val cleanHostId = hostId.trim()
        if (cleanHostId.isEmpty()) return RelayPairAttemptResult.Unavailable
        val targetBase = relayBaseUrlOverride?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
            ?: normalizedRelayBaseUrl
        val body = buildJsonObject {
            put("requestId", requestId)
            put("fromDeviceId", fromDeviceId)
            put("fromName", fromName.ifBlank { "CodexHost Android" })
            put("fromPlatform", fromPlatform)
            put("fromPublicKey", initiatorPubKey)
        }.toString()

        val response = executeRelayWithTokenRetry(targetBase) { token ->
            Request.Builder()
                .url("$targetBase/v2/account/pair/${encodePathSegment(cleanHostId)}")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA_TYPE))
                .build()
        } ?: return RelayPairAttemptResult.Unavailable

        return response.use { res ->
            val text = res.body?.string().orEmpty()
            val parsed = runCatching {
                AccountJson.decodeFromString<RelayAccountPairResponse>(text)
            }.getOrNull()
            if (res.code == 403 && (parsed?.code == "rejected" || parsed?.code == "suppressed")) {
                return@use RelayPairAttemptResult.Rejected(parsed.error)
            }
            if (res.isSuccessful &&
                parsed != null &&
                parsed.ok &&
                !parsed.toPublicKey.isNullOrBlank() &&
                !parsed.bToACiphertext.isNullOrBlank()
            ) {
                RelayPairAttemptResult.Approved(parsed)
            } else {
                RelayPairAttemptResult.Unavailable
            }
        }
    }

    fun listDevices(): List<AccountDevice> {
        val selfDeviceId = storage.getOrCreateMobileDeviceId()
        val relayHosts = fetchRelayOnlineHosts()
        val directoryDevices = try {
            executeAuthorized { token ->
                Request.Builder()
                    .url("$normalizedBaseUrl/v1/devices")
                    .header("Authorization", "Bearer $token")
                    .get()
                    .build()
            }.use { response ->
                if (!response.isSuccessful) {
                    throw AccountApiException(
                        readServerError(response, "Failed to load account devices"),
                        httpStatus = response.code,
                    )
                }
                val text = response.body?.string().orEmpty()
                val parsed = runCatching {
                    AccountJson.decodeFromString<AccountDevicesResponse>(text)
                }.getOrElse {
                    throw AccountApiException("Invalid devices list response", cause = it)
                }
                parsed.devices
            }
        } catch (error: AccountAuthExpiredException) {
            throw error
        } catch (error: AccountNotSignedInException) {
            throw error
        } catch (error: AccountApiException) {
            if (relayHosts != null) emptyList() else throw error
        }

        return mergeRelayOnlineHostsWithDirectory(
            directoryDevices = directoryDevices,
            relayHosts = relayHosts,
            defaultRelayBaseUrl = normalizedRelayBaseUrl,
        ).filter { it.deviceId != selfDeviceId }
    }

    fun createPairRequest(
        fromDeviceId: String,
        fromName: String,
        toDeviceId: String,
        initiatorPubKey: String,
        fromPlatform: String = "android",
    ): PairRequestRecord {
        val body = buildJsonObject {
            put("fromDeviceId", fromDeviceId)
            put("fromName", fromName.ifBlank { "CodexHost Android" })
            put("fromPlatform", fromPlatform)
            put("toDeviceId", toDeviceId)
            put("initiatorPubKey", initiatorPubKey)
        }.toString()
        executeAuthorized { token ->
            Request.Builder()
                .url("$normalizedBaseUrl/v1/devices/pair-requests")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA_TYPE))
                .build()
        }.use { response ->
            if (!response.isSuccessful) {
                throw AccountApiException(
                    readServerError(response, "Failed to start device pairing"),
                    httpStatus = response.code,
                )
            }
            return parsePairRequestResponse(response.body?.string().orEmpty())
                ?: throw AccountApiException("Invalid pair-request response")
        }
    }

    fun getPairRequest(requestId: String): PairRequestRecord? {
        executeAuthorized { token ->
            Request.Builder()
                .url("$normalizedBaseUrl/v1/devices/pair-requests/${encodePathSegment(requestId)}")
                .header("Authorization", "Bearer $token")
                .get()
                .build()
        }.use { response ->
            if (response.code == 404 || response.code == 410) {
                return null
            }
            if (!response.isSuccessful) {
                throw AccountApiException(
                    readServerError(response, "Failed to poll device pairing"),
                    httpStatus = response.code,
                )
            }
            return parsePairRequestResponse(response.body?.string().orEmpty())
        }
    }

    fun finalizePairRequest(requestId: String, fromDeviceId: String) {
        val body = buildJsonObject {
            put("deviceId", fromDeviceId)
            put("initiatorShareUnavailable", true)
        }.toString()
        executeAuthorized { token ->
            Request.Builder()
                .url("$normalizedBaseUrl/v1/devices/pair-requests/${encodePathSegment(requestId)}/finalize")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA_TYPE))
                .build()
        }.use { response ->
            if (!response.isSuccessful) {
                throw AccountApiException(
                    readServerError(response, "Failed to finalize device pairing"),
                    httpStatus = response.code,
                )
            }
        }
    }

    fun rejectPairRequestBestEffort(requestId: String, fromDeviceId: String) {
        runCatching {
            val body = buildJsonObject {
                put("deviceId", fromDeviceId)
            }.toString()
            executeAuthorized { token ->
                Request.Builder()
                    .url("$normalizedBaseUrl/v1/devices/pair-requests/${encodePathSegment(requestId)}/reject")
                    .header("Authorization", "Bearer $token")
                    .post(body.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
            }.close()
        }
    }

    private fun executeAuthorized(buildRequest: (accessToken: String) -> Request): Response {
        val (epoch, session) = synchronized(sessionLock) {
            val loaded = storage.loadSession() ?: throw AccountNotSignedInException()
            sessionEpoch to loaded
        }
        val firstResponse = execute(buildRequest(session.accessToken))
        if (firstResponse.code != 401) {
            return firstResponse
        }
        firstResponse.close()
        val refreshed = refreshSessionWithEpoch(
            failedAccessToken = session.accessToken,
            expectedEpoch = epoch,
        )
        val retryResponse = execute(buildRequest(refreshed.accessToken))
        if (retryResponse.code == 401) {
            retryResponse.close()
            synchronized(sessionLock) {
                if (sessionEpoch == epoch && storage.loadSession()?.accessToken == refreshed.accessToken) {
                    storage.clearSession()
                }
            }
            throw AccountAuthExpiredException()
        }
        return retryResponse
    }

    private fun execute(request: Request): Response = try {
        httpClient.newCall(request).execute()
    } catch (error: IOException) {
        throw AccountApiException("Network request failed", cause = error)
    }

    private fun parsePairRequestResponse(text: String): PairRequestRecord? {
        if (text.isBlank()) return null
        val wrapped = runCatching {
            AccountJson.decodeFromString<PairRequestEnvelope>(text).request
        }.getOrNull()
        if (wrapped != null && wrapped.resolvedId.isNotEmpty()) {
            return wrapped
        }
        val direct = runCatching {
            AccountJson.decodeFromString<PairRequestRecord>(text)
        }.getOrNull()
        return direct?.takeIf { it.resolvedId.isNotEmpty() }
    }

    private fun readServerError(response: Response, fallback: String): String {
        val bodyText = runCatching { response.body?.string().orEmpty() }.getOrDefault("")
        if (bodyText.isNotBlank()) {
            val json = runCatching { AccountJson.parseToJsonElement(bodyText) as? JsonObject }.getOrNull()
            val error = (json?.get("error") as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            if (!error.isNullOrEmpty()) return error
            val message = (json?.get("message") as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            if (!message.isNullOrEmpty()) return message
        }
        return "$fallback (HTTP ${response.code})"
    }

    private fun encodePathSegment(segment: String): String =
        URLEncoder.encode(segment, "UTF-8").replace("+", "%20")

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        private val defaultHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .callTimeout(25, TimeUnit.SECONDS)
                .build()
        }
    }
}

internal class AccountDevicePairer(
    private val api: AccountApiClient,
    private val nowMillis: () -> Long = { System.currentTimeMillis() },
) {
    suspend fun pairWithDevice(
        targetDeviceId: String,
        fromName: String,
        targetRelayHostId: String? = null,
        targetRelayUrl: String? = null,
        supportsRelayAccountPair: Boolean = false,
        pollIntervalMs: Long = DEFAULT_POLL_INTERVAL_MS,
        timeoutMs: Long = DEFAULT_TIMEOUT_MS,
        onProgress: ((PairProgress) -> Unit)? = null,
    ): PairCompletedResult {
        val fromDeviceId = api.mobileDeviceId()
        val keyPair = DevicePairCrypto.generateEphemeralKeyPair()
        onProgress?.invoke(PairProgress.Connecting)

        if (supportsRelayAccountPair && !targetRelayHostId.isNullOrBlank()) {
            val fastRequestId = "rpair_${java.util.UUID.randomUUID().toString().replace("-", "")}"
            val fastAttempt = withContext(Dispatchers.IO) {
                api.sendRelayPairRequest(
                    relayBaseUrlOverride = targetRelayUrl,
                    hostId = targetRelayHostId,
                    requestId = fastRequestId,
                    fromDeviceId = fromDeviceId,
                    fromName = fromName,
                    initiatorPubKey = keyPair.publicKeyBase64Url,
                )
            }
            when (fastAttempt) {
                is RelayPairAttemptResult.Rejected -> {
                    throw DevicePairException(
                        DevicePairErrorCode.REJECTED,
                        fastAttempt.message ?: "Pairing request was rejected",
                    )
                }
                is RelayPairAttemptResult.Approved -> {
                    val resp = fastAttempt.response
                    val reportedToDeviceId = resp.toDeviceId?.trim().orEmpty()
                    val expectStrictDeviceId = targetDeviceId.isNotEmpty() && targetDeviceId != targetRelayHostId
                    if (expectStrictDeviceId && reportedToDeviceId.isNotEmpty() && reportedToDeviceId != targetDeviceId) {
                        throw DevicePairException(
                            DevicePairErrorCode.FAILED,
                            "Pairing response deviceId does not match target device",
                        )
                    }
                    val resolvedToDeviceId = if (expectStrictDeviceId) {
                        targetDeviceId
                    } else {
                        reportedToDeviceId.ifEmpty { targetDeviceId }
                    }
                    val keys = DevicePairCrypto.deriveSessionKeys(
                        ownPrivateKey = keyPair.privateKey,
                        peerPublicKeyBase64Url = resp.toPublicKey.orEmpty(),
                        requestId = fastRequestId,
                        fromDeviceId = fromDeviceId,
                        toDeviceId = resolvedToDeviceId,
                    )
                    try {
                        onProgress?.invoke(PairProgress.Verifying(keys.sasCode))
                        val payload = DevicePairCrypto.decryptPeerShareEnvelope(
                            key = keys.keyBtoA,
                            ciphertextBase64Url = resp.bToACiphertext.orEmpty(),
                            requestId = fastRequestId,
                            fromDeviceId = fromDeviceId,
                            toDeviceId = resolvedToDeviceId,
                            direction = "b2a",
                        )
                        return PairCompletedResult(
                            requestId = fastRequestId,
                            sasCode = keys.sasCode,
                            payload = payload,
                        )
                    } catch (error: Exception) {
                        throw DevicePairException(
                            DevicePairErrorCode.FAILED,
                            "Failed to decrypt peer share payload",
                            error,
                        )
                    } finally {
                        keys.clear()
                    }
                }
                RelayPairAttemptResult.Unavailable -> Unit
            }
        }

        val created = try {
            withContext(Dispatchers.IO) {
                api.createPairRequest(
                    fromDeviceId = fromDeviceId,
                    fromName = fromName,
                    toDeviceId = targetDeviceId,
                    initiatorPubKey = keyPair.publicKeyBase64Url,
                )
            }
        } catch (error: AccountAuthExpiredException) {
            throw DevicePairException(DevicePairErrorCode.AUTH_EXPIRED, error.message ?: "Session expired", error)
        } catch (error: AccountApiException) {
            throw DevicePairException(DevicePairErrorCode.NETWORK, error.message ?: "Failed to start pairing", error)
        }

        val requestId = created.resolvedId
        if (requestId.isBlank()) {
            throw DevicePairException(DevicePairErrorCode.FAILED, "Missing pair request ID")
        }

        val deadline = nowMillis() + timeoutMs
        var derived: DerivedPairSessionKeys? = null
        var completed = false

        try {
            while (nowMillis() < deadline) {
                val record = try {
                    withContext(Dispatchers.IO) { api.getPairRequest(requestId) }
                } catch (error: AccountAuthExpiredException) {
                    throw DevicePairException(
                        DevicePairErrorCode.AUTH_EXPIRED,
                        error.message ?: "Session expired",
                        error,
                    )
                } catch (error: AccountApiException) {
                    if (error.httpStatus != null && error.httpStatus in 400..499) {
                        throw DevicePairException(
                            DevicePairErrorCode.FAILED,
                            error.message ?: "Pairing request failed",
                            error,
                        )
                    }
                    delay(pollIntervalMs)
                    continue
                }

                if (record == null) {
                    throw DevicePairException(DevicePairErrorCode.EXPIRED, "Pairing request expired")
                }

                when (record.status) {
                    "pending" -> Unit
                    "verifying" -> {
                        val responderPubKey = record.responderPubKey
                        if (derived == null && !responderPubKey.isNullOrBlank()) {
                            val keys = DevicePairCrypto.deriveSessionKeys(
                                ownPrivateKey = keyPair.privateKey,
                                peerPublicKeyBase64Url = responderPubKey,
                                requestId = requestId,
                                fromDeviceId = fromDeviceId,
                                toDeviceId = targetDeviceId,
                            )
                            derived = keys
                            onProgress?.invoke(PairProgress.Verifying(keys.sasCode))
                        }
                    }
                    "approved", "completed" -> {
                        val responderPubKey = record.responderPubKey
                        val keys = derived ?: run {
                            if (responderPubKey.isNullOrBlank()) {
                                throw DevicePairException(
                                    DevicePairErrorCode.FAILED,
                                    "Missing responder public key",
                                )
                            }
                            DevicePairCrypto.deriveSessionKeys(
                                ownPrivateKey = keyPair.privateKey,
                                peerPublicKeyBase64Url = responderPubKey,
                                requestId = requestId,
                                fromDeviceId = fromDeviceId,
                                toDeviceId = targetDeviceId,
                            ).also { derived = it }
                        }
                        val ciphertext = record.responderCiphertext
                        if (ciphertext.isNullOrBlank()) {
                            throw DevicePairException(
                                DevicePairErrorCode.FAILED,
                                "Missing encrypted share payload from target device",
                            )
                        }
                        val payload = try {
                            DevicePairCrypto.decryptPeerShareEnvelope(
                                key = keys.keyBtoA,
                                ciphertextBase64Url = ciphertext,
                                requestId = requestId,
                                fromDeviceId = fromDeviceId,
                                toDeviceId = targetDeviceId,
                                direction = "b2a",
                            )
                        } catch (error: Exception) {
                            throw DevicePairException(
                                DevicePairErrorCode.FAILED,
                                "Failed to decrypt peer share payload",
                                error,
                            )
                        }
                        if (record.status == "approved") {
                            try {
                                withContext(Dispatchers.IO) {
                                    api.finalizePairRequest(requestId, fromDeviceId)
                                }
                            } catch (error: AccountAuthExpiredException) {
                                throw DevicePairException(
                                    DevicePairErrorCode.AUTH_EXPIRED,
                                    error.message ?: "Session expired",
                                    error,
                                )
                            } catch (error: AccountApiException) {
                                throw DevicePairException(
                                    DevicePairErrorCode.NETWORK,
                                    error.message ?: "Failed to finalize pairing",
                                    error,
                                )
                            }
                        }
                        completed = true
                        return PairCompletedResult(
                            requestId = requestId,
                            sasCode = keys.sasCode,
                            payload = payload,
                        )
                    }
                    "rejected" -> throw DevicePairException(
                        DevicePairErrorCode.REJECTED,
                        "Pairing request was rejected",
                    )
                    "expired" -> throw DevicePairException(
                        DevicePairErrorCode.EXPIRED,
                        "Pairing request expired",
                    )
                    "failed" -> throw DevicePairException(
                        DevicePairErrorCode.FAILED,
                        "Device pairing failed",
                    )
                }

                val remaining = deadline - nowMillis()
                if (remaining <= 0L) break
                delay(minOf(pollIntervalMs, remaining))
            }

            throw DevicePairException(DevicePairErrorCode.EXPIRED, "Device pairing timed out")
        } catch (cancelled: CancellationException) {
            withContext(NonCancellable + Dispatchers.IO) {
                api.rejectPairRequestBestEffort(requestId, fromDeviceId)
            }
            throw cancelled
        } finally {
            derived?.clear()
            if (!completed) {
                // Best-effort cleanup is already performed on cancellation; server TTL handles timeouts.
            }
        }
    }

    companion object {
        const val DEFAULT_POLL_INTERVAL_MS = 800L
        const val DEFAULT_TIMEOUT_MS = 35_000L
    }
}

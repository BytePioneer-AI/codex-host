package ai.bytepioneer.codexhost.android.core

import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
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
    HOST_UNREACHABLE,
    HOST_KEY_MISSING,
    NO_ENTRY,
    HOST_SIGNATURE_INVALID,
    REJECTED,
    TICKET_INVALID,
    AUTH_EXPIRED,
    NETWORK,
    FAILED,
}

internal class DevicePairException(
    val code: DevicePairErrorCode,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

internal class AccountApiClient(
    private val storage: AccountSessionStorage,
    baseUrl: String = DEFAULT_ACCOUNT_SERVICE_URL,
    private val httpClient: OkHttpClient = defaultHttpClient,
) {
    private val normalizedBaseUrl = baseUrl.trimEnd('/')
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

    /**
     * Loads the account's computer directory directly from `GET /v1/devices`.
     * Performs zero Relay probing and does not merge or synthesize cloud online status.
     */
    fun listDevices(): List<AccountDevice> {
        val selfDeviceId = storage.getOrCreateMobileDeviceId()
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
            return parsed.devices.filter { it.deviceId != selfDeviceId }
        }
    }

    /**
     * Mints a 60-second single-target Ed25519 connect ticket from the account service.
     * The general account `accessToken` is ONLY sent here and never forwarded to a relay or LAN host.
     */
    fun requestConnectTicket(
        deviceId: String,
        clientName: String? = null,
        clientPlatform: String = "android",
    ): ConnectTicketResponse {
        val cleanDeviceId = deviceId.trim()
        require(cleanDeviceId.isNotEmpty()) { "Target deviceId must not be empty" }
        val cleanClientName = clientName?.trim()?.takeIf { it.isNotEmpty() }
        val body = buildJsonObject {
            put("clientDeviceId", storage.getOrCreateMobileDeviceId())
            if (cleanClientName != null) {
                put("clientName", cleanClientName)
            }
            put("clientPlatform", clientPlatform)
        }.toString()

        executeAuthorized { token ->
            Request.Builder()
                .url("$normalizedBaseUrl/v1/devices/${encodePathSegment(cleanDeviceId)}/connect-ticket")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA_TYPE))
                .build()
        }.use { response ->
            if (!response.isSuccessful) {
                throw AccountApiException(
                    readServerError(response, "Failed to issue connect ticket"),
                    httpStatus = response.code,
                )
            }
            val text = response.body?.string().orEmpty()
            val parsed = runCatching {
                AccountJson.decodeFromString<ConnectTicketResponse>(text)
            }.getOrElse {
                throw AccountApiException("Invalid connect ticket response", cause = it)
            }
            if (parsed.ticket.isBlank()) {
                throw AccountApiException("Incomplete connect ticket response")
            }
            if (parsed.targetDeviceId.isNotBlank() && parsed.targetDeviceId != cleanDeviceId) {
                throw AccountApiException("Connect ticket targetDeviceId mismatch")
            }
            return parsed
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

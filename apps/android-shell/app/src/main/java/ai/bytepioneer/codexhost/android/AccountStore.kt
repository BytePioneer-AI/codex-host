package ai.bytepioneer.codexhost.android

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import ai.bytepioneer.codexhost.android.core.AccountApiClient
import ai.bytepioneer.codexhost.android.core.AccountDevice
import ai.bytepioneer.codexhost.android.core.AccountDevicePairer
import ai.bytepioneer.codexhost.android.core.AccountJson
import ai.bytepioneer.codexhost.android.core.AccountSession
import ai.bytepioneer.codexhost.android.core.AccountSessionStorage
import java.util.UUID
import kotlinx.serialization.Serializable

@Suppress("DEPRECATION") // EncryptedSharedPreferences is intentionally backed by a Keystore MasterKey.
internal class AccountStore private constructor(context: Context) : AccountSessionStorage {
    private val lock = Any()
    private val prefs = EncryptedSharedPreferences.create(
        context.applicationContext,
        PREFS_NAME,
        MasterKey.Builder(context.applicationContext).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    val apiClient: AccountApiClient by lazy { AccountApiClient(storage = this) }
    val pairer: AccountDevicePairer by lazy { AccountDevicePairer(api = apiClient) }

    override fun loadSession(): AccountSession? = synchronized(lock) {
        val raw = prefs.getString(KEY_SESSION, null) ?: return@synchronized null
        runCatching { AccountJson.decodeFromString(AccountSession.serializer(), raw) }.getOrNull()
    }

    override fun saveSession(session: AccountSession) {
        synchronized(lock) {
            val encoded = AccountJson.encodeToString(AccountSession.serializer(), session)
            check(prefs.edit().putString(KEY_SESSION, encoded).commit())
            // Ensure a persistent mobileDeviceId exists as soon as the user signs in.
            ensureMobileDeviceIdLocked()
        }
    }

    override fun clearSession() {
        synchronized(lock) {
            check(prefs.edit().remove(KEY_SESSION).remove(KEY_DEVICES_CACHE).commit())
        }
    }

    override fun loadCachedDevices(userId: String): List<AccountDevice> = synchronized(lock) {
        val trimmed = userId.trim()
        if (trimmed.isEmpty()) return@synchronized emptyList()
        val raw = prefs.getString(KEY_DEVICES_CACHE, null) ?: return@synchronized emptyList()
        val snapshot = runCatching {
            AccountJson.decodeFromString(CachedDevicesSnapshot.serializer(), raw)
        }.getOrNull() ?: return@synchronized emptyList()
        if (snapshot.userId != trimmed) emptyList() else snapshot.devices
    }

    override fun saveCachedDevices(userId: String, devices: List<AccountDevice>) {
        val trimmed = userId.trim()
        if (trimmed.isEmpty()) return
        synchronized(lock) {
            val encoded = AccountJson.encodeToString(
                CachedDevicesSnapshot.serializer(),
                CachedDevicesSnapshot(userId = trimmed, devices = devices),
            )
            prefs.edit().putString(KEY_DEVICES_CACHE, encoded).apply()
        }
    }

    override fun clearCachedDevices() {
        synchronized(lock) {
            prefs.edit().remove(KEY_DEVICES_CACHE).apply()
        }
    }

    override fun getOrCreateMobileDeviceId(): String = synchronized(lock) {
        ensureMobileDeviceIdLocked()
    }

    private fun ensureMobileDeviceIdLocked(): String {
        val existing = prefs.getString(KEY_MOBILE_DEVICE_ID, null)?.takeIf { it.isNotBlank() }
        if (existing != null) return existing
        val generated = "mob_android_${UUID.randomUUID().toString().replace("-", "").take(20)}"
        check(prefs.edit().putString(KEY_MOBILE_DEVICE_ID, generated).commit())
        return generated
    }

    @Serializable
    private data class CachedDevicesSnapshot(
        val userId: String,
        val devices: List<AccountDevice> = emptyList(),
    )

    companion object {
        private const val PREFS_NAME = "codexhost_account"
        private const val KEY_SESSION = "account_session_v1"
        private const val KEY_MOBILE_DEVICE_ID = "mobile_device_id_v1"
        private const val KEY_DEVICES_CACHE = "account_devices_cache_v1"

        @Volatile
        private var instance: AccountStore? = null

        fun getInstance(context: Context): AccountStore =
            instance ?: synchronized(this) {
                instance ?: AccountStore(context.applicationContext).also { instance = it }
            }
    }
}

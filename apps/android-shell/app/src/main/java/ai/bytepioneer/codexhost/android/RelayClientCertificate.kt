package ai.bytepioneer.codexhost.android

import android.app.Activity
import android.security.KeyChain
import android.security.KeyChainException
import android.webkit.ClientCertRequest
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

internal class RelayClientCertificate(val privateKey: PrivateKey, val chain: Array<X509Certificate>)

internal suspend fun chooseRelayClientCertificate(
    activity: Activity,
    request: ClientCertRequest,
): RelayClientCertificate? = chooseRelayClientCertificate(
    activity = activity,
    keyTypes = request.keyTypes,
    principals = request.principals,
    host = request.host,
    port = request.port,
)

internal suspend fun chooseRelayClientCertificate(
    activity: Activity,
    keyTypes: Array<String>?,
    principals: Array<Principal>?,
    host: String?,
    port: Int,
): RelayClientCertificate? {
    val context = activity.applicationContext
    return try {
        val alias = suspendCancellableCoroutine<String?> { continuation ->
            KeyChain.choosePrivateKeyAlias(
                activity,
                { continuation.resume(it) },
                keyTypes,
                principals,
                host,
                port,
                null,
            )
        } ?: return null
        withContext(Dispatchers.IO) {
            val key = KeyChain.getPrivateKey(context, alias) ?: return@withContext null
            val chain = KeyChain.getCertificateChain(context, alias)
            if (chain.isNullOrEmpty()) null else RelayClientCertificate(key, chain)
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: KeyChainException) {
        null
    } catch (_: InterruptedException) {
        null
    } catch (_: RuntimeException) {
        // The system chooser or the selected credential may no longer be available.
        null
    }
}

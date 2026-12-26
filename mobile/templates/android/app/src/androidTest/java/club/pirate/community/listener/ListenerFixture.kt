package club.pirate.community.listener

import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import okhttp3.*
import org.json.JSONObject
import org.junit.Assert.assertThrows

private const val HOST = "listener.test"
private const val ORIGIN = "https://$HOST:8443"

private fun Bundle.bytes(key: String): ByteArray {
    val encoded = requireNotNull(getString(key)) { "Missing instrumentation argument $key" }
    return Base64.getUrlDecoder().decode(encoded)
}

internal class ListenerFixture(args: Bundle) {
    private val target = InstrumentationRegistry.getInstrumentation().targetContext
    private val expected = JSONObject(args.bytes("e2eScenarioB64").decodeToString(throwOnInvalidSequence = true))
    private val id = Regex("0x[0-9a-f]{64}")
    val firstId = expected.getString("firstId")
    val firstTitle = expected.getString("firstTitle")
    val olderTitle = expected.getString("olderTitle")
    val cursor = expected.getString("cursor")
    val initialCount = expected.getInt("initialCount")
    val addedCount = expected.getInt("addedCount")
    val durationMs = expected.getLong("durationMs")
    val community = Community.bundled(
        target.assets.open("community-app-config.json").bufferedReader().use { it.readText() },
        target.packageName, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE
    )

    init {
        require(BuildConfig.DEBUG && target.packageName == "club.pirate.e2e.listener")
        require(community.origin == ORIGIN && firstId.matches(id) && cursor.matches(id))
        require(firstTitle.isNotBlank() && olderTitle.isNotBlank() && firstTitle != olderTitle)
        require(initialCount > 0 && addedCount in 1..20 && durationMs >= 180_000)
    }

    private val root = CertificateFactory.getInstance("X.509")
        .generateCertificate(args.bytes("e2eCaDerB64").inputStream()) as X509Certificate
    private val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
        root.checkValidity()
        require(root.basicConstraints >= 0)
        init(KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setCertificateEntry("fixture", root)
        })
    }.trustManagers.filterIsInstance<X509TrustManager>().single()
    private val sockets = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory

    // Change only the network route. OkHttp still verifies the canonical host and TLS name.
    private fun routed(client: OkHttpClient) = client.newBuilder().proxy(Proxy.NO_PROXY)
        .dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                if (hostname != HOST) throw UnknownHostException("Unexpected fixture host")
                return listOf(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)))
            }
        })

    fun checkSystemTrustRefusesServer() {
        val ordinary = routed(listenerHttp(community)).callTimeout(10, TimeUnit.SECONDS).build()
        val request = Request.Builder().url("$ORIGIN/.well-known/pirate-client.json").build()
        assertThrows(SSLHandshakeException::class.java) {
            ordinary.newCall(request).execute().close()
        }
    }

    fun connect(pin: Community, client: OkHttpClient): OkHttpClient {
        require(pin == community)
        return routed(client).sslSocketFactory(sockets, trust).build()
    }
}

package club.pirate.community.listener

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Process
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.media3.common.util.UnstableApi
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import java.io.File
import java.security.KeyFactory
import java.security.KeyStore
import java.security.PrivateKey
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.crypto.SecretKey
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.junit.*
import org.junit.runner.RunWith

// The operator runs these methods separately against one mounted fixture, retaining app data.
@UnstableApi
@RunWith(AndroidJUnit4::class)
class MobileAuthTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val harness = InstrumentationRegistry.getInstrumentation()
    private val context = harness.targetContext
    private val args = InstrumentationRegistry.getArguments()
    private val fixture = ListenerFixture(args)
    private val pid = File(context.noBackupFilesDir, "journey-process")
    private val grant = File(context.noBackupFilesDir, "mobile-session")
    private val events = CopyOnWriteArrayList<String>()
    private val outgoing = LinkedBlockingQueue<Intent>()
    private val tabs = object : Instrumentation.ActivityMonitor() {
        override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
            if (intent.action != Intent.ACTION_VIEW || intent.component != null) return null
            outgoing.offer(intent)
            return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
        }
    }

    @Before fun install() {
        check(fixture.community.signIn)
        harness.addMonitor(tabs)
        DebugTransport.configure = { pin, base ->
            fixture.connect(pin, base).newBuilder().addNetworkInterceptor { chain ->
                val req = chain.request()
                check(req.header("Cookie") == null)
                val path = req.url.encodedPath
                if (!path.startsWith("/api/mobile/")) {
                    check(req.header("Authorization") == null && req.header("DPoP") == null)
                }
                val response = chain.proceed(req)
                if (path.startsWith("/api/mobile/")) events += path.substringAfterLast('/') + response.code
                response
            }.build()
        }
    }

    @After fun reset() {
        DebugTransport.configure = null
        harness.removeMonitor(tabs)
        outgoing.clear()
    }

    private fun visible(label: String) {
        ui.waitUntil("Expected $label", 25_000) {
            ui.onAllNodesWithText(label).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        ui.onNodeWithText(label).assertIsDisplayed()
    }

    private fun tap(label: String) {
        visible(label)
        ui.onNodeWithText(label).performClick()
    }

    private fun shot(name: String) {
        val root = File(requireNotNull(args.getString("additionalTestOutputDir")))
        check(root.isDirectory || root.mkdirs())
        val pixels = ui.onRoot().captureToImage().asAndroidBitmap()
        File(root, "auth-$name.png").outputStream().use {
            check(pixels.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }

    private fun browser(action: String, beforeReturn: () -> Unit = {}) {
        tap("Sign in with MOSS")
        val intent = checkNotNull(outgoing.poll(25, TimeUnit.SECONDS)) { "No Custom Tab launched" }
        check(intent.hasExtra(CustomTabsIntent.EXTRA_SESSION))
        val origin = fixture.community.origin
        val url = requireNotNull(intent.dataString)
        val tx = url.removePrefix("$origin/mobile/auth?tx=")
        check(url != tx && tx.matches(Regex("[a-f0-9]{64}")))
        visible("Waiting for MOSS")

        // Only the local host holds the disposable signer and browser cookie.
        val driver = fixture.connect(fixture.community, OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build())
        val request = Request.Builder().url("$origin/__e2e__/mobile/browser")
            .post(JSONObject().put("transactionId", tx).put("action", action)
                .toString().toRequestBody("application/json".toMediaType())).build()
        val callback = driver.newCall(request).execute().use {
            check(it.code == 200) { "Fixture browser HTTP ${it.code}" }
            JSONObject(requireNotNull(it.body).string()).getString("redirectUri")
        }
        check(callback.startsWith("$origin/mobile/callback?"))
        beforeReturn()
        context.startActivity(Intent(context, MobileCallbackActivity::class.java)
            .setAction(Intent.ACTION_VIEW).setData(Uri.parse(callback)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun verifyStorage() {
        check(android.os.Build.VERSION.SDK_INT >= 31)
        val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val signing = keys.getKey("mobile-proof", null) as PrivateKey
        val info = KeyFactory.getInstance("EC", "AndroidKeyStore").getKeySpec(signing, KeyInfo::class.java)
        check(info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ||
            info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX)
        val encryption = keys.getKey("mobile-store", null) as SecretKey
        check(encryption.algorithm == "AES" && encryption.encoded == null && signing.encoded == null)
        check(grant.isFile && grant.length() > 32)
        check(!Regex("[0-9a-f]{64}").containsMatchIn(grant.readBytes().decodeToString()))
    }

    @Test fun signInAndRotate() {
        check(!grant.exists())
        pid.writeText(Process.myPid().toString())
        val activity = ActivityScenario.launch(MainActivity::class.java)
        visible(fixture.firstTitle)
        browser("cancel")
        visible("Sign-in cancelled.")
        check(!grant.exists())
        shot("01-cancelled")
        browser("approve") { activity.close() }
        visible("Signed in")
        verifyStorage()
        shot("02-signed-in")
        val original = grant.readBytes()
        tap("Check session")
        ui.waitUntil("Rotated grant", 25_000) { events.count { it == "session200" } == 2 }
        visible("Signed in")
        check(events == listOf("start200", "start200", "token200", "session200", "session401", "token200", "session200"))
        verifyStorage()
        check(!original.contentEquals(grant.readBytes()))
        shot("03-rotated")
    }

    @Test fun restoreAndRevoke() {
        check(pid.readText() != Process.myPid().toString()) { "Expected a fresh process" }
        check(pid.delete())
        verifyStorage()
        ActivityScenario.launch(MainActivity::class.java).use {
            visible("Signed in")
            check(events == listOf("token200", "session200"))
            shot("04-restored")
            tap("Sign out")
            visible("Signed out.")
            check(events.last() == "logout204" && !grant.exists())
            shot("05-logout")
            browser("approve")
            visible("Signed in")
            tap("Check session")
            visible("Session ended. Sign in again.")
            check(events.takeLast(5) == listOf("start200", "token200", "session200", "session401", "token400"))
            check(!grant.exists())
            shot("06-revoked")
            val model = ui.runOnUiThread {
                val current = ActivityLifecycleMonitorRegistry.getInstance()
                    .getActivitiesInStage(Stage.RESUMED).filterIsInstance<MainActivity>().single()
                ViewModelProvider(current)[ListenerModel::class.java]
            }
            visible(fixture.firstTitle)
            ui.onNodeWithContentDescription("Play ${fixture.firstTitle}").performClick()
            ui.waitUntil("Signed-out audio progresses", 25_000) {
                ui.runOnUiThread { model.audible && !model.buffering && model.position() >= 750 }
            }
            shot("07-playback")
            ui.onNodeWithContentDescription("Stop playback").performClick()
        }
    }
}

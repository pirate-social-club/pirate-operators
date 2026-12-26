package club.pirate.community.listener

import android.app.Application
import android.content.ComponentName
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSessionService
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.LooperMode
import org.robolectric.shadows.ShadowDialog

@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w411dp-h877dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@LooperMode(LooperMode.Mode.PAUSED)
class ListenerScreenTest {
    private val post = "0x" + "a".repeat(64)
    private val app get() = ApplicationProvider.getApplicationContext<Application>()
    private val pin get() = app.bundledCommunity()
    private val calls = AtomicInteger()
    @Volatile private var answer: String? = null
    private val features = """"schema":"pirate.community-capabilities/1","signIn":true,"membership":false"""

    private val unavailable = AtomicBoolean()
    private val older = AtomicInteger()
    private val data by lazy {
        Json.parseToJsonElement(
                requireNotNull(javaClass.getResourceAsStream("/wire-vectors.json"))
                    .bufferedReader()
                    .use { it.readText() }
            )
            .jsonObject
    }

    @get:Rule(order = 0)
    val binding: ExternalResource =
        object : ExternalResource() {
            private val service by lazy { Robolectric.buildService(PlaybackService::class.java) }

            override fun before() {
                val app = ApplicationProvider.getApplicationContext<Application>()
                MobileSession.resetForTests()
                File(app.noBackupFilesDir, "mobile-session").delete()
                File(app.noBackupFilesDir, "mobile-study-state").delete()
                check(app.getSharedPreferences("listener-saves-v1", 0).edit().clear().commit())
                DebugTransport.configure = { pin, client ->
                    fun body(group: String) =
                        data
                            .getValue(group)
                            .jsonArray[0]
                            .jsonObject
                            .getValue("body")
                            .toString()
                            .replace("https://alpha.example.club", pin.origin)
                            .replace("0x" + "1".repeat(64), pin.id)
                    client
                        .newBuilder()
                        .addInterceptor { chain ->
                            val request = chain.request()
                            // The first song and the community have an image. The second
                            // song exercises the missing-cover path in the same journey.
                            if (
                                request.url.encodedPath.endsWith("/artwork") ||
                                    request.url.encodedPath == "/api/public/community/avatar.jpg"
                            ) {
                                val image =
                                    app.resources
                                        .openRawResource(R.drawable.ic_launcher_foreground_bitmap)
                                        .use { it.readBytes() }
                                return@addInterceptor Response.Builder()
                                    .request(request)
                                    .code(200)
                                    .protocol(Protocol.HTTP_1_1)
                                    .message("artwork")
                                    .body(image.toResponseBody())
                                    .build()
                            }
                            val (status, content) =
                                when (request.url.encodedPath) {
                                    "/.well-known/pirate-client.json" ->
                                        200 to body("bootstrapCases")
                                    "/api/capabilities/opening" -> {
                                        assertEquals("GET", request.method)
                                        assertNull(request.header("Cookie"))
                                        assertNull(request.header("Authorization"))
                                        assertNull(request.url.encodedQuery)
                                        calls.incrementAndGet()
                                        answer?.let { 200 to it } ?: (503 to "{}")
                                    }
                                    "/api/public/community" -> 200 to body("communityCases")
                                    "/api/public/authors" -> 200 to body("authorsCases")
                                    "/api/public/songs" ->
                                        if (older.incrementAndGet() == 1) 503 to "{}"
                                        else 200 to body("songPageCases")
                                    "/api/public/posts/0x" + "a".repeat(64) ->
                                        200 to body("linkedSongCases")
                                    "/api/public/posts/0x" + "c".repeat(64) ->
                                        if (unavailable.getAndSet(false)) 503 to "{}"
                                        else
                                            200 to
                                                body("linkedSongCases")
                                                    .replace("a".repeat(64), "c".repeat(64))
                                                    .replace("Linked Song", "Third Song")
                                    else -> 404 to "{}"
                                }
                            Response.Builder()
                                .request(request)
                                .code(status)
                                .protocol(Protocol.HTTP_1_1)
                                .message("fixture")
                                .body(content.toResponseBody())
                                .build()
                        }
                        .build()
                }
                val target = ComponentName(app, PlaybackService::class.java)
                val intent = Intent(MediaSessionService.SERVICE_INTERFACE).setComponent(target)
                shadowOf(app)
                    .setComponentNameAndServiceForBindService(
                        target,
                        requireNotNull(service.create().get().onBind(intent)),
                    )
            }

            override fun after() {
                service.destroy()
                DebugTransport.configure = null
                MobileSession.resetForTests()
            }
        }
    @get:Rule(order = 1) val ui = createAndroidComposeRule<MainActivity>()

    private fun tap(label: String) =
        ui.onNodeWithContentDescription(label).assertIsDisplayed().performClick()

    private fun click(text: String) = ui.onNodeWithText(text).assertIsDisplayed().performClick()

    private fun awaitText(text: String) {
        ui.waitUntil(timeoutMillis = 10_000) {
            ui.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithText(text).assertIsDisplayed()
    }

    private fun capture(name: String, dialog: Boolean = false) {
        val image =
            ui.runOnIdle {
                val view = if (dialog) requireNotNull(ShadowDialog.getLatestDialog()?.window).decorView
                    else ui.activity.window.decorView
                Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also {
                    view.draw(Canvas(it))
                }
            }
        val folder = File("build/reports/listener").apply { mkdirs() }
        File(folder, "$name.png").outputStream().use {
            check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }

    @Test
    fun homeSwipeDetailAndCommunity() {
        awaitText("First Song")
        ui.onNodeWithContentDescription("Play First Song").assertIsDisplayed()
        capture("home")
        ui.onNodeWithContentDescription("Song feed").performTouchInput { swipeUp() }
        awaitText("Second Song")
        ui.onNodeWithContentDescription("Song feed").performTouchInput { swipeDown() }
        awaitText("First Song")
        check(
            ui.runOnIdle {
                ViewModelProvider(ui.activity)[ListenerModel::class.java].library.playing == null
            }
        )
        click("First Song")
        awaitText("Linked Song")
        capture("detail")
        tap("Back to songs")
        tap("Community")
        ui.onNodeWithText(ui.activity.getString(R.string.community_name)).assertIsDisplayed()
        capture("community")
        click("Songs")
        ui.onNodeWithText("Second Song").assertIsDisplayed()
        click("About")
        ui.onNodeWithText("Privacy policy").assertIsDisplayed()
        ui.onNodeWithText("Support").assertIsDisplayed()
        tap("Home")
        awaitText("Linked Song")
    }

    @Test
    fun savesAndSearchSurviveNavigationAndActivityRecreation() {
        awaitText("First Song")
        tap("Save First Song")
        tap("Your songs")
        awaitText("Find a song")
        capture("library")
        click("Saved")
        ui.onNodeWithText("Second Song").assertDoesNotExist()
        val input = ui.onNode(hasSetTextAction())
        input.performTextInput("Second")
        awaitText("No songs found")
        input.performTextClearance()
        input.performTextInput("fiRsT")
        ui.activityRule.scenario.recreate()
        ui.onNodeWithText("fiRsT").assertIsDisplayed()
        awaitText("First Song")
        tap("Clear search")
        tap("Home")
        tap("Your songs")
        ui.onNodeWithText("Second Song").assertDoesNotExist()
        val app = ui.activity.application
        val pin = app.bundledCommunity()
        val id = "0x" + "a".repeat(64)
        check(SavedSongs(app, pin).contains(id))
        check(!SavedSongs(app, pin.copy(origin = "https://other.example.club")).contains(id))
        check(!SavedSongs(app, pin.copy(id = "0x" + "d".repeat(64))).contains(id))
        tap("Remove First Song from saved")
        awaitText("No saved songs yet")
        check(!SavedSongs(app, pin).contains(id))
        click("All")
        awaitText("Second Song")
    }

    @Test
    fun recoverOlderSavesWithFreshVerificationAndRetry() {
        awaitText("First Song")
        val app = ui.activity.application
        // Simulate the IDs a previous launch saved on an older page.
        val saved = SavedSongs(app, app.bundledCommunity())
        val olderId = "0x" + "c".repeat(64)
        val removed = "0x" + "d".repeat(64)
        saved.set(olderId, true)
        saved.set(removed, true)
        unavailable.set(true)
        tap("Your songs")
        click("Saved")
        awaitText("Songs are still updating.")
        check(SavedSongs(app, app.bundledCommunity()).contains(olderId))
        click("Retry")
        awaitText("Third Song")
        ui.onNodeWithText("First Song").assertDoesNotExist()
        check(!SavedSongs(app, app.bundledCommunity()).contains(removed))
        tap("Remove Third Song from saved")
        awaitText("No saved songs yet")
    }

    @Test
    @Config(qualifiers = "en-rUS-w320dp-h568dp-320dpi")
    fun retryAndWithdrawalFromCompactLibrary() {
        awaitText("First Song")
        tap("Your songs")
        tap("Save Second Song")
        ui.onNodeWithText("Load older songs").performScrollTo().performClick()
        awaitText("Songs are still updating.")
        click("Retry")
        awaitText("Third Song")
        check(older.get() == 2)
        click("Second Song")
        awaitText("This song is no longer available.")
        ui.onNodeWithText("Second Song").assertDoesNotExist()
        click("Saved")
        awaitText("No saved songs yet")
        capture("withdrawn")
    }

    private fun awaitAccountSettled() {
        if (!pin.signIn) return
        val session = MobileSession.get(app, pin)
        ui.waitUntil(timeoutMillis = 8_000) {
            shadowOf(Looper.getMainLooper()).idle()
            !session.status.value.busy
        }
        ui.waitForIdle()
    }

    private fun awaitSheetClosed() {
        ui.waitUntil(timeoutMillis = 8_000) {
            shadowOf(Looper.getMainLooper()).idle()
            ui.onAllNodesWithContentDescription("Close activities").fetchSemanticsNodes().isEmpty()
        }
        ui.waitForIdle()
    }

    private fun waitFor(label: String) {
        try {
            ui.waitUntil(timeoutMillis = 8_000) {
                shadowOf(Looper.getMainLooper()).idle()
                ui.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: Throwable) {
            val tree = runCatching { ui.onAllNodes(isRoot()).printToString() }.getOrElse { "tree-error: $it" }
            throw AssertionError("Timed out waiting for '$label' (calls=${calls.get()}). Roots:\n$tree", e)
        }
        ui.waitForIdle()
    }

    private fun waitForActivityRow(label: String) {
        val errors = listOf(
            "Couldn’t load activities.",
            "Couldn’t verify this community’s activities.",
            "No activities are available for this song.",
        )
        try {
            ui.waitUntil(timeoutMillis = 8_000) {
                shadowOf(Looper.getMainLooper()).idle()
                for (err in errors) {
                    if (ui.onAllNodesWithText(err, substring = true).fetchSemanticsNodes().isNotEmpty()) {
                        throw AssertionError("Activities sheet entered error state '$err' while waiting for '$label'")
                    }
                }
                ui.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: AssertionError) {
            throw e
        } catch (e: Throwable) {
            val tree = runCatching { ui.onAllNodes(isRoot()).printToString() }.getOrElse { "tree-error: $it" }
            throw AssertionError("Timed out waiting for activity '$label' (calls=${calls.get()}). Roots:\n$tree", e)
        }
        ui.waitForIdle()
    }

    private fun practice() {
        awaitAccountSettled()
        awaitSheetClosed()
        waitFor("First Song")
        val beforeCalls = calls.get()
        ui.onNodeWithText("Practice").assertIsDisplayed().performClick()
        ui.waitUntil(timeoutMillis = 8_000) {
            shadowOf(Looper.getMainLooper()).idle()
            ui.onAllNodesWithContentDescription("Close activities").fetchSemanticsNodes().isNotEmpty()
        }
        ui.waitUntil(timeoutMillis = 8_000) {
            shadowOf(Looper.getMainLooper()).idle()
            calls.get() > beforeCalls
        }
        ui.waitForIdle()
    }

    private fun open(label: String, path: String) {
        waitForActivityRow(label)
        ui.onNodeWithText(label).performScrollTo().performClick()
        awaitSheetClosed()
        val intent = requireNotNull(shadowOf(app).nextStartedActivity)
        assertEquals(Intent.ACTION_VIEW, intent.action)
        assertEquals(pin.origin + path, intent.dataString)
        assertTrue(intent.extras == null || intent.extras!!.isEmpty)
        assertTrue(intent.hasCategory(Intent.CATEGORY_BROWSABLE))
    }

    @Test fun userChoosesOnlyCanonicalCommunityActivities() {
        answer = """{$features,"study":true,"learningServiceMode":"internal","rewardsPage":true,
            "dance":{"version":"pirate.dance-capability/2","captureProfile":"private-v2",
            "communityId":"${pin.id}","media":{"version":"pirate.community-media/1","purpose":"private-review","policyVersion":"pirate.dance-private/1","maximumBytes":12345}},
            "url":"https://other.example/"}"""
        waitFor("First Song")
        assertEquals(0, calls.get())
        practice()
        waitForActivityRow("Study")
        capture("practice", dialog = true)
        open("Study", "/?study=$post")
        practice()
        open("Karaoke", "/?sing=$post")
        practice()
        open("Dance", "/dance/${pin.id}/posts/$post")
        practice()
        open("Rewards", "/wallet")
        assertEquals(4, calls.get())
    }

    @Test fun retryRechecksAvailabilityAndKeepsUnavailableActionsHidden() {
        practice()
        waitFor("Retry")
        answer = """{$features,"communityId":"0x${"9".repeat(64)}","study":true}"""
        ui.onNodeWithText("Retry").performClick()
        waitFor("Couldn’t verify this community’s activities.")
        assertEquals(2, calls.get())
        ui.onNodeWithText("Study").assertDoesNotExist()
        answer = """{$features,"study":false,"learningServiceMode":"internal","songsWithoutKaraoke":["$post"],
            "dance":{"version":"pirate.dance-capability/2","captureProfile":"private-v2","communityId":"${pin.id}"},
            "danceSongs":{"off":[],"unsupported":["$post"]}}"""
        ui.onNodeWithText("Retry").performClick()
        waitFor("No activities are available for this song.")
        for (label in listOf("Study", "Karaoke", "Dance", "Rewards")) {
            ui.onNodeWithText(label).assertDoesNotExist()
        }
        ui.onNodeWithContentDescription("Close activities").performClick()
        awaitSheetClosed()
        waitFor("First Song")
        assertEquals(3, calls.get())
        assertNull(shadowOf(app).nextStartedActivity)
    }
}

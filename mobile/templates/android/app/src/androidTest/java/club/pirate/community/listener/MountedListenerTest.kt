package club.pirate.community.listener

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationManager
import android.graphics.Bitmap
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.SystemClock
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.media3.common.util.UnstableApi
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlin.math.abs
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@UnstableApi
@RunWith(AndroidJUnit4::class)
class MountedListenerTest {
    // Install test trust and check the target before any activity can start.
    @get:Rule val ui = createEmptyComposeRule()
    private lateinit var model: ListenerModel
    private lateinit var fixture: ListenerFixture
    private lateinit var output: File

    @Test fun signedOutListener() {
        val args = InstrumentationRegistry.getArguments()
        fixture = ListenerFixture(args)
        output = File(requireNotNull(args.getString("additionalTestOutputDir")) {
            "Run connectedDebugAndroidTest with additional test output enabled"
        })
        check(output.isDirectory || output.mkdirs())
        fixture.checkSystemTrustRefusesServer()
        DebugTransport.configure = fixture::connect
        try {
            ActivityScenario.launch(MainActivity::class.java).use { activity ->
                activity.onActivity { model = ViewModelProvider(it)[ListenerModel::class.java] }
                openAndPlay()
                openDetailAndReturn()
                backgroundControls(activity)
                seek(fixture.durationMs / 2, "03-middle")
                seek(fixture.durationMs - 10_000, "04-tail")
                seek(2_000, null)
                val from = active()
                ui.onNodeWithContentDescription("Expand player").performClick()
                ui.onNodeWithText("Now playing").assertIsDisplayed()
                ui.onNodeWithContentDescription("Minimize player").performClick()
                ui.onNodeWithContentDescription("Your songs").performClick()
                ui.onNodeWithText("Find a song").assertIsDisplayed()
                advancing(from)
                retryOlderPage()
                withdrawOnReopen()
            }
        } finally {
            DebugTransport.configure = null
        }
    }

    private fun await(label: String, condition: ListenerModel.() -> Boolean) {
        ui.waitUntil(label, 25_000) { ui.runOnUiThread { model.condition() } }
    }

    private fun screenshot(name: String) {
        val image = ui.onRoot().captureToImage().asAndroidBitmap()
        File(output, "listener-$name.png").outputStream().use {
            check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }

    private fun firstRow() = ui.onNode(hasText(fixture.firstTitle) and hasClickAction())
    private fun songs() = ui.onNode(hasScrollToIndexAction())
    private fun active() = ui.runOnUiThread {
        assertEquals(fixture.firstId, model.library.playing)
        model.position()
    }

    private fun advancing(from: Long) {
        await("Playback advances from $from ms") {
            library.playing == fixture.firstId && audible && !buffering && position() >= from + 750
        }
        ui.onNodeWithContentDescription("Stop playback").assertIsDisplayed()
    }

    private fun openAndPlay() {
        await("Initial signed-out page and player controls") { !busy && library.songs.isNotEmpty() && connected }
        ui.runOnUiThread {
            val page = model.library
            assertEquals(fixture.initialCount, page.songs.size)
            assertEquals(fixture.firstId, page.songs.first().id)
            assertEquals(fixture.cursor, page.next)
        }
        firstRow().assertIsDisplayed()
        screenshot("01-songs")
        ui.onNodeWithContentDescription("Play ${fixture.firstTitle}").performClick()
        await("Seekable MP3 with expected duration") {
            seekable() && abs(duration() - fixture.durationMs) < 2_000
        }
        advancing(active())
    }

    private fun openDetailAndReturn() {
        val before = active()
        firstRow().performClick()
        await("Detail for the playing song") { !busy && library.detail == fixture.firstId }
        assertTrue("Detail reset position", active() >= before)
        advancing(active())
        screenshot("02-detail")
        val detail = active()
        ui.onNodeWithContentDescription("Back to songs").performClick()
        await("Songs after back") { library.detail == null }
        assertTrue("Back reset position", active() >= detail)
        advancing(active())
    }

    private val targetContext get() = InstrumentationRegistry.getInstrumentation().targetContext

    // Only inspect this package's notifications and services. No notification-listener access.
    @Suppress("DEPRECATION")
    private fun mediaTokens(): List<MediaSession.Token> =
        requireNotNull(targetContext.getSystemService(NotificationManager::class.java)).activeNotifications
            .filter { it.packageName == targetContext.packageName }
            .mapNotNull { it.notification.extras.getParcelable<MediaSession.Token>(Notification.EXTRA_MEDIA_SESSION) }

    private fun mediaToken() = mediaTokens().singleOrNull()

    @Suppress("DEPRECATION")
    private fun foreground() = requireNotNull(targetContext.getSystemService(ActivityManager::class.java))
        .getRunningServices(Int.MAX_VALUE).any {
            it.service.packageName == targetContext.packageName &&
                it.service.className == PlaybackService::class.java.name && it.foreground
        }

    private fun backgroundControls(activity: ActivityScenario<MainActivity>) {
        val before = active()
        ui.waitUntil("Media foreground notification", 15_000) { foreground() && mediaToken() != null }
        val token = requireNotNull(mediaToken())
        val system = MediaController(targetContext, token)
        val controls = system.transportControls
        assertEquals(targetContext.packageName, system.packageName)
        ui.waitUntil("Current title on platform session", 10_000) {
            system.metadata?.getString(MediaMetadata.METADATA_KEY_TITLE) == fixture.firstTitle &&
                system.playbackState?.state == PlaybackState.STATE_PLAYING
        }
        // Media3 advertises the action useful in each state, switching Pause to Play.
        val playingActions = PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_SEEK_TO
        assertEquals(playingActions, requireNotNull(system.playbackState).actions and playingActions)
        activity.moveToState(Lifecycle.State.CREATED)
        assertEquals(Lifecycle.State.CREATED, activity.state)
        assertTrue(foreground())
        assertEquals(token, mediaToken())

        // The platform can extrapolate a running clock. Pausing publishes the real player position.
        SystemClock.sleep(2_000)
        controls.pause()
        ui.waitUntil("System pause while stopped", 10_000) {
            system.playbackState?.state == PlaybackState.STATE_PAUSED
        }
        val pausedState = requireNotNull(system.playbackState)
        val pausedActions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_SEEK_TO
        assertEquals(pausedActions, pausedState.actions and pausedActions)
        val paused = pausedState.position
        assertTrue("Background playback did not advance", paused >= before + 1_500)
        SystemClock.sleep(850)
        assertEquals(PlaybackState.STATE_PAUSED, system.playbackState?.state)
        assertEquals(paused, requireNotNull(system.playbackState).position)

        ui.waitUntil("Pause releases foreground status", 10_000) { !foreground() }

        val seekTo = fixture.durationMs / 5
        controls.seekTo(seekTo)
        ui.waitUntil("System seek on the paused item", 10_000) {
            system.playbackState?.let { it.state == PlaybackState.STATE_PAUSED && abs(it.position - seekTo) < 1_500 } == true
        }
        controls.play()
        ui.waitUntil("Resumed foreground playback with activity stopped", 15_000) {
            system.playbackState?.state == PlaybackState.STATE_PLAYING && foreground() && mediaToken() == token
        }
        assertEquals(Lifecycle.State.CREATED, activity.state)
        activity.moveToState(Lifecycle.State.RESUMED)
        await("Reconnected to the same playing session") {
            library.playing == fixture.firstId && audible && !buffering && position() in (seekTo - 1_500)..(seekTo + 15_000)
        }
        advancing(active())
        assertEquals(token, mediaToken())
    }

    private fun seek(target: Long, shot: String?) {
        ui.onNodeWithContentDescription("Seek in song").performSemanticsAction(
            SemanticsActions.SetProgress
        ) { set -> assertTrue(set(target.toFloat())) }
        await("Seek to $target ms") {
            audible && !buffering && position() in (target - 1_500)..(target + 3_000)
        }
        advancing(active())
        if (shot != null) screenshot(shot)
    }

    private fun retryOlderPage() {
        songs().performScrollToIndex(fixture.initialCount)
        ui.onNodeWithText("Load older songs").assertIsDisplayed().performClick()
        await("Retryable older-page response") { !busy && notice?.retry == Action.MORE }
        ui.onNodeWithText("Songs are still updating.").assertIsDisplayed()
        val initial = ui.runOnUiThread {
            assertEquals(fixture.cursor, model.library.next)
            model.library.songs.map { it.id }
        }
        assertEquals(fixture.initialCount, initial.size)
        screenshot("05-retry")
        ui.onNodeWithText("Retry").performClick()
        await("Older songs after retry") { !busy && library.songs.size > initial.size }
        ui.runOnUiThread {
            val ids = model.library.songs.map { it.id }
            assertEquals(initial, ids.take(initial.size))
            assertEquals(initial.size + fixture.addedCount, ids.size)
            assertEquals(ids.size, ids.toSet().size)
            assertNull(model.notice)
        }
        songs().performScrollToIndex(initial.size)
        ui.onNodeWithText(fixture.olderTitle).assertIsDisplayed()
        screenshot("06-older")
        advancing(active())
    }

    private fun withdrawOnReopen() {
        songs().performScrollToIndex(0)
        firstRow().assertIsDisplayed().performClick()
        await("Withdrawal stops the active song") {
            !busy && !audible && !buffering && !seekable() &&
                library.playing == null && library.detail == null &&
                library.songs.none { it.id == fixture.firstId }
        }
        ui.onNodeWithText("This song is no longer available.").assertIsDisplayed()
        ui.onNodeWithText(fixture.firstTitle).assertDoesNotExist()
        ui.onNodeWithContentDescription("Stop playback").assertDoesNotExist()
        ui.waitUntil("Withdrawal removes foreground playback and media notification", 15_000) {
            !foreground() && mediaTokens().isEmpty()
        }
        screenshot("07-withdrawn")
    }
}

package club.pirate.community.listener

import android.app.Application
import android.content.ComponentName
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.media3.common.Player
import androidx.media3.session.MediaSessionService
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.lang.reflect.Proxy
import java.time.Duration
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

class ControlledPracticeApp : OfflinePreview() {
    // Drive the actual Media3 listener from the test. Android audio hardware isn't used by
    // Robolectric.
    var callback: Player.Listener? = null
    var position = 0L
    var playing = false
    var released = false

    override fun newPracticePlayer(song: Song): Player {
        position = 0L
        playing = false
        released = false
        return Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_READY
                "getDuration" -> 9_972L
                "getCurrentPosition" -> position
                "isPlaying" -> playing
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.firstOrNull()
                "toString" -> "Practice fixture"
                "addListener" -> {
                    callback = args!![0] as Player.Listener
                    null
                }
                "removeListener" -> {
                    callback = null
                    null
                }
                "seekTo" -> {
                    position = args!![0] as Long
                    null
                }
                "play" -> {
                    playing = true
                    callback?.onIsPlayingChanged(true)
                    null
                }
                "pause" -> {
                    playing = false
                    callback?.onIsPlayingChanged(false)
                    null
                }
                "release" -> {
                    released = true
                    playing = false
                    null
                }
                else -> error(method.name)
            }
        } as Player
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w411dp-h877dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@LooperMode(LooperMode.Mode.PAUSED)
class PreviewJourneyTest {
    @get:Rule(order = 0)
    val binding: ExternalResource =
        object : ExternalResource() {
            private val service by lazy { Robolectric.buildService(PlaybackService::class.java) }

            override fun before() {
                val app = ApplicationProvider.getApplicationContext<Application>()
                val prefs = app.getSharedPreferences("preview-rewards-v1", 0)
                check(prefs.edit().clear().commit())
                val target = ComponentName(app, PlaybackService::class.java)
                val intent = Intent(MediaSessionService.SERVICE_INTERFACE).setComponent(target)
                val binder = requireNotNull(service.create().get().onBind(intent))
                shadowOf(app).setComponentNameAndServiceForBindService(target, binder)
            }

            override fun after() {
                service.destroy()
            }
        }
    @get:Rule(order = 1) val ui = createAndroidComposeRule<MainActivity>()

    private fun click(text: String, substring: Boolean = false) =
        ui.onNodeWithText(text, substring = substring).assertIsDisplayed().performClick()

    private fun tab(name: String) =
        ui.onNodeWithContentDescription(name).assertIsDisplayed().performClick()

    private fun picture(label: String) {
        ui.waitForIdle()
        val image =
            ui.runOnIdle {
                val dialog = ShadowDialog.getLatestDialog()?.takeIf { it.isShowing }
                val view = (dialog?.window ?: ui.activity.window).decorView
                Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also {
                    view.draw(Canvas(it))
                }
            }
        val folder = File("build/reports/preview")
        folder.mkdirs()
        File(folder, "$label.png").outputStream().use {
            check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }

    private fun feed() {
        ui.waitUntil(timeoutMillis = 12_000) {
            ui.onAllNodesWithText("Study").fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun journal() =
        ui.runOnIdle {
            val vm = androidx.lifecycle.ViewModelProvider(ui.activity)[DemoScreenState::class.java]
            check(vm.getApplication<Application>() === ui.activity.application)
            vm.session.journal
        }

    private fun lesson() {
        click("The harbor lights are waking")
        click("Next")
        click("The tide is turning slow")
        click("Finish")
        ui.onNodeWithText("2/2").assertIsDisplayed()
    }

    @Test
    fun savedSongsAndActivities() {
        feed()
        tab("Your songs")
        ui.onNode(hasSetTextAction()).performTextInput("miDniGht")
        ui.onNodeWithText("Harbor Mix").assertDoesNotExist()
        tab("Save Midnight Waves")
        tab("Clear search")
        click("Saved")
        ui.onNodeWithText("Paper Boats").assertDoesNotExist()
        ui.activityRule.scenario.recreate()
        ui.onNodeWithText("Midnight Waves").assertIsDisplayed()
        picture("20-saved")
        click("Midnight Waves")
        ui.onNodeWithText("Karaoke").assertIsDisplayed()
        ui.onNodeWithText("Study").assertIsDisplayed()
        ui.onNodeWithText("Dance").assertIsDisplayed()
        picture("21-song-activities")
        ui.activity.onBackPressedDispatcher.let { dispatcher ->
            ui.runOnUiThread { dispatcher.onBackPressed() }
        }
        tab("Remove Midnight Waves from saved")
        ui.onNodeWithText("No saved songs yet").assertIsDisplayed()
        click("All")
        tab("Home")
        feed()
    }

    @Test
    fun installedAppTodos() {
        feed()
        tab("Notifications")
        picture("01-notifications")
        click("Prove you're human")
        picture("02-verify")
        click("Scan your palm")
        ui.onNodeWithText("Very.org", substring = true).assertIsDisplayed()
        picture("03-palm")
        click("Back")
        click("Scan your passport or ID")
        ui.onNodeWithText("ZKPassport", substring = true).assertIsDisplayed()
        click("Done")
        click("Turn on notifications")
        ui.onNodeWithText("Notifications are off").assertIsDisplayed()
        picture("04-alerts")
        click("Close")
        tab("Home")
        feed()
    }

    @Test
    fun studyStreakCoinsReplayAndSecondLesson() {
        feed()
        check(journal().progress.entries.isEmpty()) {
            "Unexpected initial activity: ${journal().progress.entries.values.map{it.activity}}"
        }
        click("Study")
        lesson()
        picture("05-result")
        check(journal().view?.first == true) {
            "Saved reward from ${journal().progress.entries.values.map{it.activity}}"
        }
        click("Continue")
        ui.onNodeWithText("day streak").assertIsDisplayed()
        ui.onNodeWithText("Day 7: 5k $ticker").assertIsDisplayed()
        picture("06-streak")
        click("Continue")
        ui.onNodeWithText("1,000").assertIsDisplayed()
        ui.onNodeWithText("Tomorrow: 1,100").assertIsDisplayed()
        picture("07-coins")
        click("Study again")
        lesson()
        ui.onNodeWithText("You already earned today’s $ticker.").assertIsDisplayed()
        ui.onNodeWithText("Continue").assertDoesNotExist()
        picture("08-repeat")
        click("Done")
        tab("Wallet")
        ui.onNodeWithText("1,000 $ticker").assertIsDisplayed()
        picture("09-wallet")
        val restored =
            ui.runOnIdle {
                val prefs = ui.activity.application.getSharedPreferences("preview-rewards-v1", 0)
                PreviewJournal(prefs)
            }
        check(restored.progress.balance == 1_000)
        check(restored.progress.entries.size == 1)
        ui.activityRule.scenario.recreate()
        ui.onNodeWithText("1,000 $ticker").assertIsDisplayed()
        click("See today’s reward")
        click("Continue")
        ui.onNodeWithText("Study again").assertDoesNotExist()
        click("Done")
        tab("Notifications")
        picture("10-inbox")
        click("You earned 1,000 $ticker", substring = true)
        click("Continue")
        click("Done")
        ui.onNodeWithContentDescription("New").assertDoesNotExist()
    }

    @Test
    fun karaokeHasNoManualPauseAndStopDoesNotEarn() {
        feed()
        click("Karaoke")
        click("Start")
        ui.onNodeWithText("Pause").assertDoesNotExist()
        ui.onNodeWithText("Start").assertDoesNotExist()
        tab("Close activity")
        ui.onNodeWithText("Stop singing?").assertIsDisplayed()
        picture("11-stop")
        click("Cancel")
        ui.onNodeWithText("Stop singing?").assertDoesNotExist()
        ui.runOnUiThread { ui.activity.onBackPressedDispatcher.onBackPressed() }
        click("Stop")
        feed()
        tab("Wallet")
        ui.onNodeWithText("0 $ticker").assertIsDisplayed()
    }

    @Config(application = ControlledPracticeApp::class)
    @Test
    fun karaokeInterruptedThenCompleted() {
        val audio = ApplicationProvider.getApplicationContext<ControlledPracticeApp>()
        feed()
        click("Karaoke")
        click("Start")
        ui.waitForIdle()
        ui.runOnIdle {
            check(audio.playing)
            audio.position = 4_321
        }
        ui.mainClock.advanceTimeBy(100)
        ui.onNodeWithText("Pause").assertDoesNotExist()
        picture("13-karaoke-active")
        ui.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
        ui.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        ui.onNodeWithText("Playback stopped").assertIsDisplayed()
        ui.runOnIdle { check(!audio.playing) }
        picture("14-interruption")
        click("Resume")
        ui.runOnIdle { check(audio.playing && audio.position == 4_321L) }
        tab("Close activity")
        ui.onNodeWithText("Stop singing?").assertIsDisplayed()
        ui.runOnIdle {
            check(audio.playing)
            audio.playing = false
            audio.position = 9_972
            audio.callback!!.onIsPlayingChanged(false)
            audio.callback!!.onPlaybackStateChanged(Player.STATE_ENDED)
        }
        ui.onNodeWithText("Stop singing?").assertDoesNotExist()
        ui.onNodeWithText("Sample score · Microphone off").assertIsDisplayed()
        ui.runOnIdle { check(audio.released) }
        picture("15-karaoke-result")
        click("Continue")
        ui.onNodeWithText("day streak").assertIsDisplayed()
        click("Continue")
        ui.onNodeWithText("1,000").assertIsDisplayed()
        picture("16-karaoke-coins")
        click("Sing again")
        ui.onNodeWithText("Start").assertDoesNotExist()
        ui.runOnIdle {
            check(audio.position == 0L && audio.playing)
            audio.callback!!.onPlaybackStateChanged(Player.STATE_ENDED)
        }
        ui.onNodeWithText("You already earned today’s $ticker.").assertIsDisplayed()
        click("Sing again")
        ui.runOnIdle { check(audio.position == 0L && audio.playing) }
        tab("Close activity")
        click("Stop")
        tab("Wallet")
        ui.onNodeWithText("1,000 $ticker").assertIsDisplayed()
    }

    @Test
    fun danceCancelAndFinish() {
        feed()
        click("Dance")
        click("New dance")
        tab("Start practice")
        tab("Stop practice")
        ui.mainClock.advanceTimeBy(12_000)
        ui.onNodeWithText("Practice complete").assertDoesNotExist()
        tab("Start practice")
        ui.waitForIdle()
        repeat(25) {
            ui.mainClock.advanceTimeBy(550)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(550))
            ui.waitForIdle()
        }
        ui.onNodeWithText("Practice complete").assertExists().assertIsDisplayed()
        picture("12-dance")
        click("Continue")
        click("Continue")
        ui.onNodeWithText("1,000").assertIsDisplayed()
        ui.onNodeWithText("Dance again").assertDoesNotExist()
        click("Done")
        feed()
        click("Study")
        lesson()
        ui.onNodeWithText("You already earned today’s $ticker.").assertIsDisplayed()
    }
}

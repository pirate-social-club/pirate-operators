package club.pirate.community.listener

import androidx.media3.common.Player
import java.lang.reflect.Proxy
import org.junit.Assert.*
import org.junit.Test

class KaraokeTakeTest {
    private val calls = mutableListOf<String>()
    private val player =
        Proxy.newProxyInstance(Player::class.java.classLoader, arrayOf(Player::class.java)) {
            _,
            method,
            args ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_IDLE
                "prepare",
                "play",
                "pause",
                "seekTo" -> {
                    calls += method.name + (args?.firstOrNull() ?: "")
                    null
                }
                else -> error(method.name)
            }
        } as Player
    private var finishes = 0
    private val take = KaraokeTake(player) { finishes++ }

    @Test
    fun onlyFirstNaturalEndCountsAndClosesConfirmation() {
        take.begin(0)
        take.onIsPlayingChanged(true)
        take.asking = true
        take.onIsPlayingChanged(false)
        take.onPlaybackStateChanged(Player.STATE_ENDED)
        take.onPlaybackStateChanged(Player.STATE_ENDED)
        assertEquals(1, finishes)
        assertEquals(TakeState.ENDED, take.state)
        assertFalse(take.asking)
    }

    @Test
    fun lossOfFocusNeedsResumeAndCannotFinishWhileInterrupted() {
        take.begin(0)
        take.onIsPlayingChanged(true)
        take.onPlaybackSuppressionReasonChanged(
            Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS
        )
        assertEquals("pause", calls.last())
        assertEquals(TakeState.INTERRUPTED, take.state)
        take.onPlaybackStateChanged(Player.STATE_ENDED)
        assertEquals(0, finishes)
        take.begin(7243)
        assertEquals("seekTo7243", calls[calls.size - 2])
        take.onIsPlayingChanged(true)
        take.onPlaybackStateChanged(Player.STATE_ENDED)
        assertEquals(1, finishes)
    }

    @Test
    fun stopDuringSingingIsFinal() {
        take.begin(0)
        take.onIsPlayingChanged(true)
        take.asking = true
        take.abandon()
        take.onIsPlayingChanged(false)
        take.onPlaybackStateChanged(Player.STATE_ENDED)
        assertEquals(0, finishes)
        assertEquals(TakeState.ABANDONED, take.state)
    }

    @Test
    fun noRewardForUnheardOrIdlePlayer() {
        take.begin(0)
        take.onPlaybackStateChanged(Player.STATE_IDLE)
        take.onPlaybackStateChanged(Player.STATE_ENDED)
        assertEquals(0, finishes)
        assertEquals(TakeState.FAILED, take.state)
    }
}

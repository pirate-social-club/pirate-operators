package club.pirate.community.listener

import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.*
import androidx.compose.ui.unit.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import kotlinx.coroutines.delay

// A take is separate from the background song queue and has no transport controls.
internal enum class TakeState {
    READY,
    STARTING,
    SINGING,
    INTERRUPTED,
    FAILED,
    ENDED,
    ABANDONED,
}

internal class KaraokeTake(private val player: Player, private val finished: () -> Unit) :
    Player.Listener {
    var state by mutableStateOf(TakeState.READY)
        private set

    var asking by mutableStateOf(false)
    val active
        get() = state == TakeState.STARTING || state == TakeState.SINGING

    val unfinished
        get() = active || state == TakeState.INTERRUPTED

    private var played = false

    fun begin(at: Long) {
        if (state != TakeState.READY && state != TakeState.INTERRUPTED && state != TakeState.FAILED)
            return
        played = false
        state = TakeState.STARTING
        if (player.playbackState == Player.STATE_IDLE) player.prepare()
        player.seekTo(at)
        player.play()
    }

    fun interrupt() {
        if (!active) return
        state = TakeState.INTERRUPTED
        asking = false
        player.pause()
    }

    fun abandon() {
        state = TakeState.ABANDONED
        asking = false
        player.pause()
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying && active) {
            played = true
            state = TakeState.SINGING
        }
    }

    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        if (!playWhenReady && player.playbackState != Player.STATE_ENDED) interrupt()
    }

    override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
        if (playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE) interrupt()
    }

    override fun onPlayerError(error: PlaybackException) {
        if (state == TakeState.ABANDONED || state == TakeState.ENDED) return
        state = TakeState.FAILED
        asking = false
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
        if (playbackState != Player.STATE_ENDED || !active) return
        asking = false
        if (!played) {
            state = TakeState.FAILED
            return
        }
        state = TakeState.ENDED
        finished()
    }
}

@Composable
fun ColumnScope.SingAlong(
    song: Song,
    lines: List<String>,
    close: () -> Unit,
    restart: () -> Boolean,
    complete: () -> Unit,
) {
    val host = requireNotNull(LocalActivity.current as? ComponentActivity)
    val app = host.application as OfflinePreview
    val onComplete by rememberUpdatedState(complete)
    val player = remember(host, song.id) { app.newPracticePlayer(song) }
    val take = remember(player) { KaraokeTake(player) { onComplete() } }
    var position by rememberSaveable(song.id) { mutableLongStateOf(0L) }
    var duration by rememberSaveable(song.id) { mutableLongStateOf(0L) }
    var started by rememberSaveable(song.id) { mutableStateOf(false) }
    val restored = started && take.state == TakeState.READY
    val interrupted = restored || take.state == TakeState.INTERRUPTED
    val exit = {
        take.abandon()
        close()
    }
    val back: () -> Unit = {
        when {
            take.asking -> take.asking = false
            take.unfinished || restored -> take.asking = true
            else -> exit()
        }
    }
    BackHandler(onBack = back)
    DisposableEffect(host, player) {
        player.addListener(take)
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE && take.active) {
                position = player.currentPosition.coerceAtLeast(0)
                take.interrupt()
            }
        }
        host.lifecycle.addObserver(observer)
        onDispose {
            host.lifecycle.removeObserver(observer)
            player.removeListener(take)
            player.release()
        }
    }
    LaunchedEffect(take) {
        if (restart()) {
            started = true
            position = 0L
            if (host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) take.begin(0L)
        }
    }
    LaunchedEffect(take.state) {
        if (take.state == TakeState.STARTING) {
            delay(8_000)
            if (take.state == TakeState.STARTING) take.interrupt()
        }
    }
    LaunchedEffect(take.state) {
        while (take.active) {
            val total = player.duration
            if (total > 0 && player.isPlaying) {
                duration = total
                position = player.currentPosition.coerceIn(0L, total)
            }
            delay(50)
        }
    }
    val fraction = if (duration > 0) (position.toFloat() / duration).coerceIn(0f, 1f) else 0f
    LessonHeader(fraction, back)
    val weights = remember(lines) { lines.map { it.split(' ').size + 1 } }
    val pos = weights.sum() * fraction
    val index =
        if (lines.isEmpty()) 0
        else weights.indices.firstOrNull { weights.take(it + 1).sum() > pos } ?: lines.lastIndex
    val lyric = lines.getOrNull(index) ?: song.title
    val count = if (!started) 0 else (pos - weights.take(index).sum()).toInt() + 1
    Column(
        Modifier.fillMaxWidth()
            .weight(1f)
            .background(Brush.verticalGradient(listOf(Color(0xFF191E27), Night)))
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(24.dp, Alignment.CenterVertically),
    ) {
        if (interrupted || take.state == TakeState.FAILED) {
            Label(
                if (interrupted) "Playback stopped" else "Couldn’t play audio",
                24,
                600,
                center = true,
                limit = 2,
            )
        } else {
            Text(
                buildAnnotatedString {
                    lyric.split(' ').forEachIndexed { i, word ->
                        if (i > 0) append(' ')
                        withStyle(SpanStyle(color = if (i < count) Green else Ink)) { append(word) }
                    }
                },
                style =
                    TextStyle(
                        fontFamily = interFace,
                        fontSize = 26.sp,
                        lineHeight = 34.sp,
                        fontWeight = FontWeight.SemiBold,
                        textAlign = TextAlign.Center,
                    ),
            )
            Label(
                lines.getOrNull(index + 1).orEmpty(),
                20,
                600,
                Color(0xFF72777E),
                limit = 4,
                center = true,
            )
        }
    }
    if (interrupted || take.state == TakeState.READY || take.state == TakeState.FAILED) {
        WideAction(
            when {
                interrupted -> "Resume"
                take.state == TakeState.FAILED -> "Try again"
                else -> "Start"
            },
            if (!interrupted && take.state == TakeState.READY) R.drawable.paper_karaoke else null,
        ) {
            if (!interrupted) position = 0
            started = true
            take.begin(position)
        }
    }
    if (take.asking) StopSinging(onStop = exit, cancel = { take.asking = false })
}

@Composable
private fun StopSinging(onStop: () -> Unit, cancel: () -> Unit) {
    ListenerSheet(
        onDismissRequest = cancel,
        containerColor = Night,
        contentColor = Ink,
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Label("Stop singing?", 20, 600, modifier = Modifier.padding(bottom = 4.dp))
            Box(
                Modifier.fillMaxWidth()
                    .height(52.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Color(0xFFDC2626))
                    .clickable(role = Role.Button, onClick = onStop),
                contentAlignment = Alignment.Center,
            ) {
                Label("Stop", 16, 600, Color.White)
            }
            Pill("Cancel", Modifier.fillMaxWidth().height(52.dp), tap = cancel)
        }
    }
}

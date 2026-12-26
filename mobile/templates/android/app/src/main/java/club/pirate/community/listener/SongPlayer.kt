package club.pirate.community.listener

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi
import kotlinx.coroutines.delay

@UnstableApi
@Composable
internal fun SongTransport(
    model: ListenerModel,
    song: Song,
    size: Int = 44,
    overlay: Boolean = false,
) {
    val current = song.id == model.library.playing
    val pause = current && model.audible
    val colors = MaterialTheme.colorScheme
    val tint = if (overlay) Color.White else colors.onPrimary
    val background = if (overlay) Color.Black.copy(.44f) else colors.primary
    Box(
        Modifier.size(maxOf(48, size).dp)
            .clip(CircleShape)
            .clickable(enabled = model.connected, role = Role.Button) { model.toggle(song) }
            .semantics { contentDescription = (if (pause) "Pause " else "Play ") + song.title },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(size.dp).background(background, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            when {
                current && model.buffering ->
                    CircularProgressIndicator(
                        Modifier.size(22.dp),
                        color = tint,
                        strokeWidth = 2.dp,
                    )
                pause ->
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        repeat(2) {
                            Box(
                                Modifier.size(5.dp, 18.dp)
                                    .background(tint, RoundedCornerShape(1.dp))
                            )
                        }
                    }
                else -> ListenerIcon(R.drawable.paper_play, null, tint, if (size > 48) 30 else 22)
            }
        }
    }
}

private fun clockText(ms: Long) = "${ms / 60000}:${(ms / 1000 % 60).toString().padStart(2, '0')}"

@OptIn(ExperimentalMaterial3Api::class)
@UnstableApi
@Composable
private fun Timeline(model: ListenerModel, id: String) {
    var position by remember(id) { mutableLongStateOf(0L) }
    var duration by remember(id) { mutableLongStateOf(0L) }
    var drag by remember(id) { mutableStateOf<Float?>(null) }
    LaunchedEffect(id) {
        while (true) {
            position = model.position()
            duration = model.duration()
            delay(250)
        }
    }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val seekable = duration > 0 && model.seekable()
    val accent = if (seekable) MaterialTheme.colorScheme.primary else muted
    val value = drag ?: position.toFloat()
    val range = duration.coerceAtLeast(1L).toFloat()
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        ListenerText(clockText(drag?.toLong() ?: position), size = 12, color = muted)
        Slider(
            value = value,
            valueRange = 0f..range,
            enabled = seekable,
            thumb = { Box(Modifier.size(14.dp).background(accent, CircleShape)) },
            track = {
                Box(
                    Modifier.fillMaxWidth()
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(muted.copy(alpha = .28f))
                ) {
                    Box(
                        Modifier.fillMaxWidth((value / range).coerceIn(0f, 1f))
                            .fillMaxHeight()
                            .background(accent)
                    )
                }
            },
            modifier = Modifier.weight(1f).semantics { contentDescription = "Seek in song" },
            onValueChange = { drag = it },
            onValueChangeFinished = {
                drag?.let { model.seek(it.toLong()) }
                drag = null
            },
        )
        ListenerText(clockText(duration), size = 12, color = muted)
    }
}

@UnstableApi
@Composable
internal fun ListenerMiniPlayer(
    model: ListenerModel,
    song: Song,
    timeline: Boolean = true,
    expand: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().background(colors.surface)) {
        HorizontalDivider(color = colors.surfaceVariant)
        Row(
            Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 16.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                Modifier.weight(1f)
                    .clickable(onClick = expand)
                    .clearAndSetSemantics {
                        contentDescription = "Expand player"
                        stateDescription = song.title
                        onClick {
                            expand()
                            true
                        }
                    }
                    .padding(vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                MiniArt(model, song, 44)
                Column(Modifier.weight(1f)) {
                    ListenerText(song.title, weight = FontWeight.SemiBold)
                    ListenerText(model.byline(song), size = 14, color = colors.onSurfaceVariant)
                }
            }
            SongTransport(model, song)
            ListenerAction(R.drawable.paper_close, "Stop playback", onClick = model::stopPlaying)
        }
        if (timeline) Box(Modifier.padding(horizontal = 16.dp)) { Timeline(model, song.id) }
    }
}

@Composable
private fun SkipSong(forward: Boolean, enabled: Boolean, skip: () -> Unit) {
    val color = MaterialTheme.colorScheme.onBackground
    IconButton(
        skip,
        enabled = enabled,
        modifier =
            Modifier.semantics {
                contentDescription = if (forward) "Next song" else "Previous song"
            },
    ) {
        Row(
            Modifier.graphicsLayer { scaleX = if (forward) 1f else -1f },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val tint = color.copy(alpha = if (enabled) 1f else .28f)
            ListenerIcon(R.drawable.paper_play, null, tint, 22)
            Box(Modifier.size(3.dp, 18.dp).background(tint, RoundedCornerShape(1.dp)))
        }
    }
}

@UnstableApi
@Composable
internal fun ListenerPlayer(
    model: ListenerModel,
    song: Song,
    expanded: Boolean,
    close: () -> Unit,
    openPost: (() -> Unit)? = null,
    share: (() -> Unit)? = null,
    activities: (@Composable () -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val tracks = model.library.songs
    val index = tracks.indexOfFirst { it.id == song.id }
    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (expanded) ListenerAction(R.drawable.paper_down, "Minimize player", onClick = close)
            else ListenerAction(R.drawable.paper_back, "Back to songs", onClick = close)
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                ListenerText(if (expanded) "Now playing" else "Song", weight = FontWeight.SemiBold)
            }
            when {
                expanded ->
                    ListenerAction(
                        R.drawable.paper_close,
                        "Stop playback",
                        onClick = model::stopPlaying,
                    )
                share != null ->
                    ListenerAction(R.drawable.paper_share, "Share song", onClick = share)
                else -> Spacer(Modifier.size(48.dp))
            }
        }
        key(song.id) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                ListenerArt(
                    model,
                    song.artwork,
                    Modifier.widthIn(max = 420.dp)
                        .fillMaxWidth()
                        .aspectRatio(1f)
                        .clip(RoundedCornerShape(16.dp))
                        .background(
                            Brush.linearGradient(
                                listOf(
                                    colors.primary.copy(.42f),
                                    colors.surfaceVariant,
                                    colors.primary.copy(.14f),
                                )
                            )
                        ),
                    large = true,
                )
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(
                        Modifier.weight(1f)
                            .then(
                                if (openPost != null) Modifier.clickable(onClick = openPost)
                                else Modifier
                            )
                    ) {
                        ListenerText(song.title, size = 24, weight = FontWeight.SemiBold, lines = 3)
                        ListenerText(
                            model.byline(song),
                            size = 15,
                            color = colors.onSurfaceVariant,
                            lines = 2,
                        )
                        if (song.explicit)
                            ListenerText("Explicit", size = 12, color = colors.onSurfaceVariant)
                    }
                    SaveSongButton(model, song)
                    if (!expanded && model.library.playing != song.id) SongTransport(model, song)
                }
                if (expanded) {
                    Timeline(model, song.id)
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(24.dp),
                    ) {
                        SkipSong(false, model.connected && index > 0) {
                            model.toggle(tracks[index - 1])
                        }
                        SongTransport(model, song, size = 64)
                        SkipSong(true, model.connected && index >= 0 && index < tracks.lastIndex) {
                            model.toggle(tracks[index + 1])
                        }
                    }
                }
                activities?.invoke()
                song.lyrics
                    ?.takeIf { it.isNotBlank() }
                    ?.let {
                        ListenerText("Lyrics", Modifier.fillMaxWidth(), 20, FontWeight.SemiBold)
                        ListenerText(it, Modifier.fillMaxWidth(), lines = Int.MAX_VALUE)
                    }
            }
        }
    }
}

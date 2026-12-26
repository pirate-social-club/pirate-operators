package club.pirate.community.listener

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.VerticalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi

@UnstableApi
@Composable
internal fun SongFeed(
    model: ListenerModel,
    menu: () -> Unit,
    community: () -> Unit,
    open: (Song) -> Unit,
    share: (Song) -> Unit,
    openStudy: ((Song) -> Unit)? = null,
) {
    val library = model.library
    val tracks = library.songs
    val hasMore = library.next != null
    val pager = rememberPagerState { tracks.size + if (hasMore) 1 else 0 }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        if (tracks.isNotEmpty() || hasMore) {
            VerticalPager(
                pager,
                Modifier.fillMaxSize().semantics { contentDescription = "Song feed" },
                key = { tracks.getOrNull(it)?.id ?: "more" },
            ) { page ->
                val song = tracks.getOrNull(page)
                if (song != null)
                    SongPageView(model, song, community, { open(song) }, { share(song) }, openStudy)
                else if (model.notice?.retry != Action.MORE) {
                    Box(
                        Modifier.fillMaxSize().padding(24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        OlderSongs(model)
                    }
                }
            }
        } else if (!model.busy && model.notice == null) {
            ListenerText("There are no songs to play yet.", Modifier.padding(24.dp), lines = 2)
        }
        val tint =
            if (pager.currentPage in tracks.indices) Color.White
            else MaterialTheme.colorScheme.onBackground
        Box(Modifier.align(Alignment.TopStart).padding(4.dp)) {
            ListenerAction(R.drawable.paper_menu, "Menu", tint, onClick = menu)
        }
    }
}

@UnstableApi
@Composable
private fun SongPageView(
    model: ListenerModel,
    song: Song,
    community: () -> Unit,
    open: () -> Unit,
    share: () -> Unit,
    openStudy: ((Song) -> Unit)?,
) {
    val colors = MaterialTheme.colorScheme
    val name =
        model.library.names[song.authorId]?.takeIf { it.isNotBlank() }
            ?: song.artist?.takeIf { it.isNotBlank() }
            ?: stringResource(R.string.short_name)
    val artist = song.artist?.takeUnless { it == name }
    // An audio-only release uses the public cover or the operator's colors.
    // Paging never changes transport state. Playback always follows a tap.
    val tint = colors.primary.copy(alpha = .34f).compositeOver(Color(0xFF302F33))
    val dark = Color(0xFF15161A)
    BoxWithConstraints(
        Modifier.fillMaxSize().background(Brush.linearGradient(listOf(dark, tint, dark)))
    ) {
        val compact = maxHeight < 330.dp
        ListenerArt(
            model,
            song.artwork,
            Modifier.matchParentSize().pointerInput(song.id) {
                detectTapGestures { if (model.connected) model.toggle(song) }
            },
            large = true,
        ) {}
        Box(
            Modifier.matchParentSize()
                .background(
                    Brush.verticalGradient(
                        listOf(
                            Color.Black.copy(.42f),
                            Color.Transparent,
                            Color.Black.copy(.16f),
                            Color.Black.copy(.80f),
                        )
                    )
                )
        )
        if (model.library.playing != song.id) {
            Box(Modifier.align(Alignment.Center)) { SongTransport(model, song, 60, overlay = true) }
        }
        Column(
            Modifier.align(Alignment.BottomStart)
                .padding(start = 24.dp, end = 86.dp, bottom = if (compact) 12.dp else 32.dp)
        ) {
            ListenerText(
                if (name.any { it.isWhitespace() }) name else "@" + name.removePrefix("@"),
                Modifier.clickable(onClick = community).padding(vertical = 4.dp),
                18,
                FontWeight.SemiBold,
                Color.White,
            )
            ListenerText(
                song.title,
                Modifier.clickable(onClick = open).padding(vertical = 4.dp),
                16,
                color = Color.White.copy(.88f),
                lines = if (compact) 1 else 2,
            )
            if (!compact && artist != null)
                ListenerText(artist, size = 14, color = Color.White.copy(.78f))
            if (song.explicit) ListenerText("Explicit", size = 12, color = Color.White)
            if (!compact) PracticeButton(model, song, overlay = true, openNativeStudy = openStudy)
        }
        Column(
            Modifier.align(Alignment.BottomEnd)
                .padding(end = 20.dp, bottom = if (compact) 8.dp else 24.dp)
                .then(if (compact) Modifier.verticalScroll(rememberScrollState()) else Modifier),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(if (compact) 0.dp else 10.dp),
        ) {
            ListenerArt(
                model,
                model.library.avatar,
                Modifier.size(48.dp)
                    .clip(CircleShape)
                    .background(Color.Black.copy(.64f))
                    .clickable(onClick = community)
                    .semantics { contentDescription = "Open community" },
            ) {
                ListenerText(
                    name.initial(),
                    weight = FontWeight.SemiBold,
                    color = Color.White,
                )
            }
            ListenerAction(R.drawable.paper_share, "Share song", Color.White, onClick = share)
            SaveSongButton(model, song, Color.White, Color(0xFFFF7790))
            ListenerAction(
                R.drawable.paper_note,
                "Open song",
                colors.onPrimary,
                colors.primary,
                onClick = open,
            )
        }
    }
}

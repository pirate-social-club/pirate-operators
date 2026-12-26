@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package club.pirate.community.listener

import android.view.TextureView
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.pager.VerticalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.*
import androidx.compose.ui.unit.*
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer

private val clips =
    listOf(R.raw.harbor2, R.raw.harbor1, R.raw.harbor3, R.raw.harbor5, R.raw.harbor4, R.raw.harbor6)
private val colors =
    listOf(
        0xFF6E6762 to 0xFF46332C,
        0xFF273758 to 0xFF0D132A,
        0xFF687F86 to 0xFF2D484F,
        0xFFA36C63 to 0xFF452334,
        0xFF576373 to 0xFF1D2A45,
        0xFF524C79 to 0xFF19152C,
    )
val modes =
    listOf(
        "Study" to R.drawable.paper_study,
        "Karaoke" to R.drawable.paper_karaoke,
        "Dance" to R.drawable.paper_dance,
    )
val Green = Color(0xFF56BE67)

@Composable
fun ClipSurface(index: Int, live: Boolean = true, playing: Boolean = true) {
    val i = index.mod(clips.size)
    val host = requireNotNull(LocalActivity.current as? ComponentActivity)
    val (high, low) = colors[i]
    Box(
        Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Color(high), Color(low))))
    ) {
        if (live)
            key(i) {
                val player =
                    remember(host) {
                        ExoPlayer.Builder(host).build().apply {
                            volume = 0f
                            repeatMode = Player.REPEAT_MODE_ONE
                            setMediaItem(
                                MediaItem.fromUri(
                                    "android.resource://" + host.packageName + "/" + clips[i]
                                )
                            )
                            prepare()
                        }
                    }
                val run by rememberUpdatedState(playing)
                DisposableEffect(host, player) {
                    val watch = LifecycleEventObserver { _, e ->
                        if (e == Lifecycle.Event.ON_PAUSE) player.pause()
                        if (e == Lifecycle.Event.ON_RESUME && run) player.play()
                    }
                    host.lifecycle.addObserver(watch)
                    onDispose {
                        host.lifecycle.removeObserver(watch)
                        player.release()
                    }
                }
                LaunchedEffect(playing) {
                    player.playWhenReady =
                        playing && host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                }
                AndroidView(
                    factory = { context ->
                        TextureView(context).also {
                            it.isOpaque = false
                            player.setVideoTextureView(it)
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            }
    }
}

@Composable
fun RewardPill(text: String, color: Color, dark: Boolean = false) {
    Box(
        Modifier.height(28.dp)
            .background(if (dark) Color(0x72000000) else CardBg, CircleShape)
            .padding(horizontal = if (dark) 10.dp else 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Label(text, 14, 600, color)
    }
}

@Composable
fun PrizePills(dark: Boolean = true) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        RewardPill("$1M lottery", Gold, dark)
        RewardPill("5 USDC", Green, dark)
    }
}

@Composable
fun HomeFeed(s: HarborSession, model: ListenerModel) {
    val all = model.library.songs
    val feed =
        remember(all) {
            listOf(
                    "Harbor Lights",
                    "Midnight Waves",
                    "Paper Boats",
                    "Red Horizon",
                    "Silver Rain",
                    "Night Ferry",
                )
                .mapNotNull { title -> all.find { it.title == title } }
        }
    if (feed.isEmpty()) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            if (model.notice == null) CircularProgressIndicator(color = Blue)
            else Pill("Try again", Modifier.width(126.dp), true) { model.load(Action.OPEN) }
        }
        return
    }
    val pager =
        rememberPagerState(
            initialPage = s.homeIndex.coerceIn(feed.indices),
            pageCount = { feed.size },
        )
    LaunchedEffect(pager.settledPage) {
        s.homeIndex = pager.settledPage
        s.trackId = feed[pager.settledPage].id
    }
    VerticalPager(
        state = pager,
        modifier = Modifier.fillMaxSize().semantics { contentDescription = "Home feed" },
    ) { index ->
        val song = feed[index]
        val active = song.id == model.library.playing && model.audible
        val author =
            listOf("wavemaker", "tidewater", "low.tide.9x", "sunset", "saltline", "harbor")[index]
        val community = {
            s.page = -1
            s.tab = 0
        }
        Box(Modifier.fillMaxSize()) {
            ClipSurface(index, pager.settledPage == index && s.sheet.isEmpty(), true)
            Box(
                Modifier.fillMaxSize().clickable(
                    interactionSource = null,
                    indication = null,
                    onClickLabel = if (active) "Pause clip" else "Play clip",
                ) {
                    model.toggle(song)
                }
            )
            Box(
                Modifier.fillMaxWidth()
                    .height(96.dp)
                    .background(
                        Brush.verticalGradient(listOf(Color.Black.copy(.5f), Color.Transparent))
                    )
            )
            Row(
                Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Disc(R.drawable.paper_menu, "Menu", 44, 24, tint = Ink) { s.show("Menu") }
                if (!s.member)
                    Box(Modifier.clickable { s.show("Sign in") }.padding(10.dp)) {
                        Label("Sign in", 16, 600, Ink)
                    }
            }
            Box(Modifier.align(Alignment.TopEnd).padding(top = 60.dp, end = 8.dp)) {
                Disc(R.drawable.paper_dots, "Feed options", 48, 24, tint = Ink) { s.menu(song.id) }
            }
            Column(
                Modifier.align(Alignment.BottomStart)
                    .padding(start = 24.dp, bottom = 32.dp, end = 84.dp)
            ) {
                Label(
                    "@" + author,
                    18,
                    600,
                    Color.White,
                    28,
                    Modifier.clickable(onClick = community),
                )
                Spacer(Modifier.height(4.dp))
                Label(
                    song.title + " - " + song.artist.orEmpty(),
                    16,
                    400,
                    Color.White.copy(.72f),
                    20,
                    Modifier.clickable { s.select(song.id) },
                    limit = 2,
                )
                Spacer(Modifier.height(12.dp))
                Box(Modifier.clickable { s.activities(song, "Rewards") }) { PrizePills() }
            }
            Column(
                Modifier.align(Alignment.BottomEnd).padding(bottom = 24.dp, end = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    Modifier.size(48.dp)
                        .clip(CircleShape)
                        .background(Line)
                        .clickable(onClick = community)
                        .semantics { contentDescription = "Open community" },
                    contentAlignment = Alignment.Center,
                ) {
                    Label(author.take(1).uppercase(), 16, 600)
                }
                Disc(R.drawable.paper_share, "Share", 56, 32, tint = Ink) {
                    s.activities(song, "Share")
                }
                modes.forEach { (label, art) ->
                    Column(
                        Modifier.clickable(role = Role.Button) { s.begin(label, song, model) },
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box(Modifier.size(56.dp), contentAlignment = Alignment.Center) {
                            Glyph(art, null, 32, Ink)
                        }
                        Label(label, 14, 600)
                    }
                }
                Disc(R.drawable.paper_song, "Song details", 48, 24, Blue, Color.White) {
                    s.select(song.id)
                }
            }
            if (active)
                Box(
                    Modifier.align(Alignment.Center)
                        .size(48.dp)
                        .background(Color.Black.copy(.34f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Label("Ⅱ", 24, 600, Color.White)
                }
        }
    }
}

@Composable
fun ActivityRow(s: HarborSession, model: ListenerModel, song: Song) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        modes.forEach { (label, art) ->
            Row(
                Modifier.weight(1f)
                    .height(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(CardBg)
                    .clickable(role = Role.Button) { s.begin(label, song, model) },
                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Glyph(art, null, 18, Ink)
                Label(label, 14, 500)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ActivityMenu(s: HarborSession, model: ListenerModel, song: Song, rewards: Boolean) {
    val today = s.journal.today
    val progress = s.journal.progress
    val amount = progress.available(today)
    val week = marks(progress.songDays(song.id), today)
    if (rewards) Label("Preview rewards only. No real payouts.", 16, 400, Dim, limit = 2)
    else {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            MiniArt(model, song, 48)
            Label(model.byline(song), 16, 400, Dim, modifier = Modifier.weight(1f))
            SaveSongButton(model, song)
            SongTransport(model, song)
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Glyph(R.drawable.paper_flame, null, 32, Gold)
            Label(progress.songStreak(song.id, today).toString(), 32, 600, Gold)
            Spacer(Modifier.weight(1f))
            "MTWTFSS"
                .forEachIndexed { i, day ->
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Box(
                            Modifier.size(22.dp)
                                .background(if (week[i]) Gold else Night, CircleShape)
                                .border(1.dp, if (week[i]) Gold else secondaryBg, CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (week[i]) Label("✓", 12, 600, Night)
                        }
                        Label(day.toString(), 12, 400, Dim)
                    }
                }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Label("Song streak", 14, 400, Dim)
            Label(
                "Leaderboard  ›",
                14,
                600,
                Link,
                modifier = Modifier.clickable { s.show("Leaderboard") },
            )
        }
    }
    modes.forEachIndexed { i, (label, art) ->
        Row(
            Modifier.fillMaxWidth().heightIn(min = 70.dp).clickable(role = Role.Button) {
                s.begin(label, song, model)
            }.padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                Modifier.size(48.dp).background(CardBg, RoundedCornerShape(12.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Glyph(art, null, 24, Ink)
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Label(label, 16, 500)
                FlowRow(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (i < 2 || !rewards) RewardPill("$1M lottery", Gold)
                    if (i == 1 || (i == 2 && !rewards)) RewardPill("5 USDC", Green)
                    RewardPill(
                        if (amount > 0) "${whole(amount)} $ticker" else "Today’s $ticker earned",
                        Link,
                    )
                }
            }
            Glyph(R.drawable.paper_next, null, 20)
        }
    }
}

@Composable
fun YourSongs(s: HarborSession, model: ListenerModel) {
    SongLibrary(model, menu = { s.show("Menu") }, open = { s.activities(it, "Song activities") }) {
        song ->
        val count = s.journal.progress.songStreak(song.id, s.journal.today)
        if (count > 0) {
            Label(count.toString(), 16, 600, Gold)
            Glyph(R.drawable.paper_flame, null, 20, Gold)
        }
    }
}

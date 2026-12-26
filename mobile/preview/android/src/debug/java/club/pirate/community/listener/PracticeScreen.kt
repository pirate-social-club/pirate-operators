@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package club.pirate.community.listener

import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.*
import androidx.compose.ui.unit.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.delay

@Composable
fun ColumnScope.PracticeScreen(
    s: HarborSession,
    song: Song,
    model: ListenerModel,
    close: () -> Unit,
) {
    val lines = remember(song.id) { song.lyrics.orEmpty().lines().filter { it.isNotBlank() } }
    val complete: (Int) -> Unit = { points ->
        if (s.mode.isNotEmpty() && s.practiceSong?.id == song.id) {
            s.journal.complete(s.mode, song, points)
        }
    }
    when (s.mode) {
        "Study" -> StudySession(song, lines, close, complete)
        "Karaoke" -> SingAlong(song, lines, close, s::takeRestart) { complete(0) }
        "Dance" -> DanceGrid(song, model, close) { complete(0) }
    }
}

@Composable
fun LessonHeader(progress: Float, close: () -> Unit) {
    val fraction by animateFloatAsState(progress.coerceIn(0f, 1f), label = "Lesson progress")
    Row(
        Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Disc(R.drawable.paper_close, "Close activity", 40, 20, secondaryBg, Ink, close)
        Box(
            Modifier.weight(1f).height(6.dp).clip(CircleShape).background(secondaryBg).semantics {
                progressBarRangeInfo = ProgressBarRangeInfo(fraction, 0f..1f)
            }
        ) {
            Box(Modifier.fillMaxHeight().fillMaxWidth(fraction).background(Green, CircleShape))
        }
    }
    Rule()
}

@Composable
fun WideAction(label: String, art: Int? = null, go: () -> Unit) {
    Rule()
    Row(
        Modifier.padding(16.dp)
            .fillMaxWidth()
            .height(52.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(Blue)
            .clickable(role = Role.Button, onClick = go),
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (art != null) Glyph(art, null, 20, Color.White)
        Label(label, 16, 600, Color.White)
    }
}

private val translations =
    mapOf(
        "Harbor Lights" to "Las luces del puerto se están encendiendo",
        "Paper Boats" to "Los barcos de papel navegan",
        "Midnight Waves" to "Vi la luz del puerto",
        "Night Ferry" to "El ferry nocturno está saliendo",
        "Silver Rain" to "Cae una lluvia plateada",
        "Red Horizon" to "El horizonte rojo se eleva",
    )

@Composable
private fun ColumnScope.StudySession(
    song: Song,
    lines: List<String>,
    close: () -> Unit,
    complete: (Int) -> Unit,
) {
    var step by rememberSaveable(song.id) { mutableIntStateOf(0) }
    var answer by rememberSaveable(song.id) { mutableIntStateOf(-1) }
    var points by rememberSaveable(song.id) { mutableIntStateOf(0) }
    val line = if (song.title == "Harbor Mix") lines.getOrNull(1) else lines.firstOrNull()
    val solutions =
        listOf(
            line ?: song.title,
            if (song.title == "Harbor Mix") lines.getOrNull(2).orEmpty()
            else lines.getOrNull(1).orEmpty(),
        )
    val pool =
        remember(lines) {
            lines.distinct().filter { it !in solutions && it !in translations.keys }.take(3)
        }
    val options =
        remember(step) {
            pool.toMutableList().apply {
                add(if (step == 0) 0 else minOf(2, size), solutions[step])
            }
        }
    LessonHeader((step + 1) / 2f, close)
    Column(
        Modifier.fillMaxWidth()
            .weight(1f)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 28.dp)
    ) {
        Label(
            if (step == 0) "What does this line mean?" else "Which line comes next?",
            14,
            400,
            Dim,
        )
        Spacer(Modifier.height(6.dp))
        Label(
            if (step == 0) translations[song.title] ?: translations.getValue("Midnight Waves")
            else solutions[0],
            20,
            600,
            line = 25,
            limit = 5,
        )
        Spacer(Modifier.height(24.dp))
        options.forEachIndexed { i, txt ->
            val correct = txt == solutions[step]
            val border =
                when {
                    answer < 0 -> Line
                    correct -> Green
                    answer == i -> Color(0xFFF46666)
                    else -> Line
                }
            Row(
                Modifier.padding(bottom = 12.dp)
                    .fillMaxWidth()
                    .heightIn(min = 64.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(CardBg)
                    .border(1.dp, border, RoundedCornerShape(16.dp))
                    .clickable(enabled = answer < 0, role = Role.RadioButton) {
                        if (answer < 0) {
                            answer = i
                            if (correct) points++
                        }
                    }
                    .padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Label(txt, 14, 500, modifier = Modifier.weight(1f), limit = 4)
                Box(
                    Modifier.size(24.dp)
                        .border(1.dp, if (border == Line) secondaryBg else border, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    if (answer >= 0 && (correct || answer == i))
                        Label(if (correct) "✓" else "×", 14, 600, border)
                }
            }
        }
        if (answer >= 0)
            Label(
                if (options[answer] == solutions[step]) "Correct"
                else "Check the highlighted answer",
                16,
                600,
                if (options[answer] == solutions[step]) Green else Ink,
            )
    }
    if (answer >= 0)
        WideAction(if (step == 0) "Next" else "Finish") {
            if (answer >= 0) {
                if (step == 0) {
                    answer = -1
                    step = 1
                } else complete(points)
            }
        }
}

@Composable
private fun DanceGrid(song: Song, model: ListenerModel, close: () -> Unit, complete: () -> Unit) {
    var selected by rememberSaveable(song.id) { mutableIntStateOf(-1) }
    var rehearsing by rememberSaveable(song.id) { mutableStateOf(false) }
    var running by remember { mutableStateOf(false) }
    var count by remember { mutableIntStateOf(0) }
    val back: () -> Unit = {
        when {
            rehearsing -> {
                rehearsing = false
                running = false
                count = 0
                if (model.library.playing == song.id) model.stopPlaying()
            }
            selected >= 0 -> selected = -1
            else -> close()
        }
    }
    BackHandler(onBack = back)
    DisposableEffect(song.id) {
        onDispose { if (model.library.playing == song.id) model.stopPlaying() }
    }
    if (rehearsing) {
        val host = requireNotNull(LocalActivity.current as? ComponentActivity)
        DisposableEffect(host, song.id) {
            val watcher = LifecycleEventObserver { _, event ->
                if (event == Lifecycle.Event.ON_PAUSE && running) {
                    running = false
                    count = 0
                    if (model.library.playing == song.id) model.stopPlaying()
                }
            }
            host.lifecycle.addObserver(watcher)
            onDispose { host.lifecycle.removeObserver(watcher) }
        }
        LaunchedEffect(running) {
            if (running) {
                count = 0
                for (i in 1..3) {
                    count = -4 + i
                    delay(900)
                }
                if (!running || !rehearsing) return@LaunchedEffect
                model.toggle(song)
                for (i in 0..15) {
                    if (!running || !rehearsing) return@LaunchedEffect
                    count = i
                    delay(540)
                }
                if (model.library.playing == song.id) model.stopPlaying()
                if (running && rehearsing) {
                    running = false
                    complete()
                }
            }
        }
        Box(Modifier.fillMaxSize().background(Color(0xFF181C1F))) {
            Box(Modifier.align(Alignment.TopStart).padding(12.dp)) {
                Disc(
                    R.drawable.paper_close,
                    "Close practice",
                    44,
                    22,
                    tint = Color.White,
                    onTap = back,
                )
            }
            Row(
                Modifier.align(Alignment.TopCenter)
                    .padding(top = 18.dp)
                    .background(Night, CircleShape)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Glyph(R.drawable.paper_song, null, 16, Ink)
                Label(song.title, 14, 600)
            }
            Column(
                Modifier.align(Alignment.Center),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (running && count >= 0) {
                    val cue = (count + selected.coerceAtLeast(0)).mod(4)
                    Label(listOf("←", "↑", "→", "↓")[cue], 60, 600, Color.White)
                    Label(listOf("Step left", "Forward", "Step right", "Back")[cue], 24, 600)
                } else if (running) Label((-count).toString(), 48, 600, Color.White)
                else {
                    Label("Practice", 24, 600)
                    Label("Follow the steps. Camera off.", 16, 400, Dim)
                }
            }
            Column(
                Modifier.align(Alignment.BottomCenter).padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (count >= 0)
                    Label(if (running) "${count+1} / 16" else "Start", 16, 600, Color.White)
                else Spacer(Modifier.height(24.dp))
                Box(
                    Modifier.size(76.dp)
                        .clip(CircleShape)
                        .border(4.dp, Color.White, CircleShape)
                        .clickable(role = Role.Button) {
                            if (running) {
                                if (model.library.playing == song.id) model.stopPlaying()
                                count = 0
                            }
                            running = !running
                        }
                        .semantics {
                            contentDescription = if (running) "Stop practice" else "Start practice"
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        Modifier.size(if (running) 32.dp else 58.dp)
                            .background(
                                Color(0xFFDD2C36),
                                if (running) RoundedCornerShape(4.dp) else CircleShape,
                            )
                    )
                }
            }
        }
    } else if (selected >= 0) {
        Box(Modifier.fillMaxSize()) {
            ClipSurface(selected)
            Box(Modifier.padding(16.dp)) {
                Disc(R.drawable.paper_back, "Back", 44, 20, tint = Color.White, onTap = back)
            }
            Column(
                Modifier.fillMaxWidth().align(Alignment.BottomStart).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Label("@wavemaker", 18, 600, Color.White)
                PrizePills()
                Pill("Do this dance", Modifier.fillMaxWidth().height(48.dp), true) {
                    rehearsing = true
                }
            }
        }
    } else {
        TopLine("Dances", back)
        LazyVerticalGrid(
            columns = GridCells.Fixed(2),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            item {
                Box(
                    Modifier.fillMaxWidth()
                        .aspectRatio(.59f)
                        .clip(RoundedCornerShape(8.dp))
                        .drawBehind {
                            drawRoundRect(
                                color = Color(0xFF444444),
                                cornerRadius =
                                    androidx.compose.ui.geometry.CornerRadius(8.dp.toPx()),
                                style =
                                    Stroke(
                                        width = 1.dp.toPx(),
                                        pathEffect =
                                            PathEffect.dashPathEffect(
                                                floatArrayOf(3.dp.toPx(), 3.dp.toPx())
                                            ),
                                    ),
                            )
                        }
                        .clickable { rehearsing = true },
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Glyph(R.drawable.paper_plus, null, 32, Ink)
                        Label("New dance", 16, 600)
                    }
                }
            }
            items(6) { i ->
                Box(
                    Modifier.fillMaxWidth()
                        .aspectRatio(.59f)
                        .clip(RoundedCornerShape(8.dp))
                        .background(
                            listOf(Color(0xFF181C1F), Color(0xFF1C2125), Color(0xFF202529))[i % 3]
                        )
                        .clickable { selected = i }
                        .semantics { contentDescription = "View dance " + (i + 1) }
                        .padding(8.dp)
                ) {
                    if (i < 3)
                        RewardPill(
                            listOf("10 USDC", "5 USDC", "$1M lottery")[i],
                            if (i < 2) Green else Gold,
                            true,
                        )
                }
            }
        }
    }
}

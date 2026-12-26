@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package club.pirate.community.listener

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.*
import androidx.compose.ui.unit.*

class HarborSession(val journal: PreviewJournal) {
    val inboxKeys: Set<String>
        get() = buildSet {
            add("setup")
            journal.progress.entries.keys.forEach { add("reward:$it") }
            if (member) add("joined") else if (following) add("following")
        }

    val unread
        get() = !journal.seen.containsAll(inboxKeys)

    private var singAgain = false

    fun again() {
        singAgain = mode == "Karaoke"
        journal.close()
    }

    fun takeRestart(): Boolean = singAgain.also { singAgain = false }

    fun done() {
        singAgain = false
        journal.close()
        mode = ""
        practiceSong = null
    }

    var tab by mutableIntStateOf(0)
    var page by mutableIntStateOf(0)
    var homeIndex by mutableIntStateOf(0)
    var trackId by mutableStateOf("")
    var mode by mutableStateOf("")
    var practiceSong by mutableStateOf<Song?>(null)

    fun activities(song: Song, title: String) {
        trackId = song.id
        sheet = title
    }

    fun begin(which: String, song: Song, model: ListenerModel) {
        if (model.library.playing != null) model.stopPlaying()
        trackId = song.id
        practiceSong = song
        sheet = ""
        expanded = false
        mode = which
    }

    var following by mutableStateOf(false)
    var member by mutableStateOf(false)
    var post by mutableStateOf<String?>(null)
    var sheet by mutableStateOf("")
    var focus by mutableStateOf("")
    var expanded by mutableStateOf(false)
    val votes = mutableStateMapOf<String, Int>()
    val comments = mutableStateMapOf<String, List<String>>()
    val posts = mutableStateListOf<String>()
    var composer by mutableStateOf("")

    fun menu(key: String) {
        focus = key
        sheet = "Post options"
    }

    fun select(key: String) {
        post = key
    }

    fun show(s: String) {
        sheet = s
    }
}

@Composable
fun FeedPost(
    state: HarborSession,
    model: ListenerModel,
    key: String,
    song: Song?,
    detail: Boolean = false,
    text: String? = null,
) {
    val thread = key == "thread"
    val clip = key == "clip"
    val mine = key.startsWith("local-")
    val name =
        when {
            mine -> "harbor"
            thread -> "User 4KQ7M2"
            detail -> "wavemaker.pirate"
            else -> "wavemaker"
        }
    val open = { state.select(key) }
    Column(
        Modifier.fillMaxWidth()
            .then(if (detail) Modifier else Modifier.clickable(onClick = open))
            .padding(top = if (detail) 16.dp else 20.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Author(thread, if (clip) "1d" else if (mine) "now" else "2h", name) { state.menu(key) }
        when {
            thread -> {
                Label("Weekly listening thread", 20, 600, limit = 2)
                Label("What have you had on repeat this week?", limit = 3)
            }
            mine -> Label(text.orEmpty(), limit = 12)
            clip && song != null -> {
                Box(
                    Modifier.width(252.dp)
                        .aspectRatio(9f / 16f)
                        .clip(RoundedCornerShape(14.dp))
                        .background(
                            Brush.linearGradient(listOf(Color(0xFF706761), Color(0xFF46312B)))
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    val playing = song.id == model.library.playing && model.audible
                    Box(
                        Modifier.size(56.dp)
                            .clip(CircleShape)
                            .background(Color(0x900A0A0A))
                            .clickable { model.toggle(song) },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (playing) Label("Ⅱ", 24, 600, Color.White)
                        else Glyph(R.drawable.paper_play, "Play clip", 24, Color.White)
                    }
                    Label(
                        "Harbor Lights - The Tidewater",
                        14,
                        500,
                        Color.White,
                        modifier = Modifier.align(Alignment.BottomStart).padding(12.dp),
                    )
                }
            }
            song != null -> {
                if (song.title == "Harbor Lights") Label("Late-night loop, take two.")
                SongBox(model, song) {
                    if (!detail) open()
                    else if (model.library.playing == song.id) state.expanded = true
                    else model.toggle(song)
                }
            }
        }
        Reactions(
            state.votes[key] ?: 0,
            { state.votes[key] = it },
            (if (mine) 0 else 24) + (state.comments[key]?.size ?: 0),
            open,
            !thread && !mine,
        ) {
            if (song != null) state.activities(song, "Rewards")
        }
    }
    Rule()
}

@Composable
fun PostScreen(
    s: HarborSession,
    model: ListenerModel,
    key: String,
    first: Song?,
    close: () -> Unit,
) {
    val song = if (key == "clip") first else model.library.songs.find { it.id == key }
    val mine = key.removePrefix("local-").toIntOrNull()?.let { s.posts.getOrNull(it) }
    var reply by remember(key) { mutableStateOf("") }
    val focus = LocalFocusManager.current
    val send = {
        val draft = reply.trim()
        if (draft.isNotEmpty()) {
            s.comments[key] = (s.comments[key] ?: emptyList()) + draft
            reply = ""
            focus.clearFocus()
        }
    }
    TopLine("Harbor Collective", close)
    Column(Modifier.fillMaxSize()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 20.dp)) {
            item { FeedPost(s, model, key, song, true, mine) }
            if (song != null)
                item { Box(Modifier.padding(top = 16.dp)) { ActivityRow(s, model, song) } }
            if (mine == null)
                item {
                    Column(
                        Modifier.padding(vertical = 20.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Author(name = "wavemaker.pirate", age = "1h") { s.menu("reply-" + key) }
                        Label("Harbor Lights, every morning this week.", limit = 3)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            val tag = "reply-" + key
                            val v = s.votes[tag] ?: 0
                            val pad =
                                Modifier.height(44.dp)
                                    .clip(CircleShape)
                                    .border(1.dp, Line, CircleShape)
                            Row(
                                pad.padding(horizontal = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Disc(
                                    R.drawable.paper_up,
                                    "Upvote reply",
                                    40,
                                    23,
                                    tint = if (v == 1) Link else Dim,
                                ) {
                                    s.votes[tag] = if (v == 1) 0 else 1
                                }
                                Label(
                                    (6 + v).toString(),
                                    16,
                                    600,
                                    Dim,
                                    modifier = Modifier.width(32.dp),
                                    center = true,
                                )
                                Disc(
                                    R.drawable.paper_down,
                                    "Downvote reply",
                                    40,
                                    23,
                                    tint = if (v == -1) Link else Dim,
                                ) {
                                    s.votes[tag] = if (v == -1) 0 else -1
                                }
                            }
                            Row(
                                pad.clickable { reply = "wavemaker.pirate " }
                                    .padding(horizontal = 17.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Glyph(R.drawable.paper_chat, null, 23)
                                Label("Reply", 16, 600, Dim)
                            }
                        }
                    }
                }
            items(s.comments[key].orEmpty()) { body ->
                Rule()
                Column(
                    Modifier.padding(vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Label("harbor", 14, 500)
                    Label(body, limit = 12)
                }
            }
        }
        Rule()
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                Modifier.size(36.dp).background(Line, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Label("H", 16, 600)
            }
            BasicTextField(
                value = reply,
                onValueChange = { reply = it.take(1000) },
                singleLine = true,
                cursorBrush = SolidColor(Blue),
                textStyle = TextStyle(color = Ink, fontFamily = interFace, fontSize = 16.sp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { send() }),
                modifier =
                    Modifier.weight(1f)
                        .height(44.dp)
                        .border(1.dp, Color(0xFF404040), RoundedCornerShape(12.dp))
                        .padding(horizontal = 12.dp),
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (reply.isEmpty()) Label("Add a comment", 16, 400, Dim)
                        inner()
                    }
                },
            )
            Box(
                Modifier.size(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (reply.isBlank()) Blue.copy(.5f) else Blue)
                    .clickable(enabled = reply.isNotBlank()) { send() },
                contentAlignment = Alignment.Center,
            ) {
                Glyph(
                    R.drawable.paper_up,
                    "Add comment",
                    20,
                    if (reply.isBlank()) Dim else Color.White,
                )
            }
        }
    }
}

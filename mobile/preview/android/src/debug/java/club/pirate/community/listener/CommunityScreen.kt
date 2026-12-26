@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package club.pirate.community.listener

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.*
import androidx.compose.ui.unit.*
import androidx.lifecycle.AndroidViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class DemoScreenState(app: Application) : AndroidViewModel(app) {
    val session = HarborSession(PreviewJournal(app.getSharedPreferences("preview-rewards-v1", 0)))
}

@Composable
fun HarborScreen(model: ListenerModel, s: HarborSession) {
    val library = model.library
    val songs = library.songs
    val first = songs.find { it.title == "Harbor Lights" }
    val active = songs.find { it.id == library.playing }
    val pages = androidx.compose.runtime.saveable.rememberSaveableStateHolder()
    val communityList = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val host = requireNotNull(LocalActivity.current as? ComponentActivity)
    val back: () -> Unit = {
        when {
            s.sheet.isNotEmpty() -> s.sheet = ""
            s.journal.view != null || s.mode.isNotEmpty() -> s.done()
            s.expanded -> s.expanded = false
            s.post != null -> s.post = null
            s.page == 0 -> host.moveTaskToBack(true)
            s.page > 0 -> s.page = 0
            s.tab != 0 -> {
                s.tab = 0
                scope.launch { communityList.scrollToItem(0) }
            }
            else -> s.page = 0
        }
    }
    val reward = s.journal.view
    LaunchedEffect(s) {
        while (true) {
            s.journal.refreshDay()
            delay(30_000)
        }
    }
    BackHandler(onBack = back)
    LaunchedEffect(active?.id) { if (active == null) s.expanded = false }
    val nav: (Int) -> Unit = { p ->
        s.post = null
        s.page = p
        if (p == 0) {
            s.tab = 0
            scope.launch { communityList.animateScrollToItem(0) }
        }
    }
    Column(
        Modifier.fillMaxSize()
            .background(Night)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .imePadding()
    ) {
        Box(Modifier.fillMaxWidth().weight(1f)) {
            Column(Modifier.fillMaxSize()) {
                val current = s.post
                when {
                    reward != null -> RewardScreens(s, reward, back)
                    s.mode.isNotBlank() && s.practiceSong != null ->
                        PracticeScreen(s, s.practiceSong!!, model, back)
                    s.expanded && active != null ->
                        ListenerPlayer(
                            model,
                            active,
                            true,
                            close = { s.expanded = false },
                            openPost = {
                                s.expanded = false
                                s.select(active.id)
                            },
                        )
                    current != null -> PostScreen(s, model, current, first, back)
                    s.page == 0 -> HomeFeed(s, model)
                    s.page == 1 ->
                        pages.SaveableStateProvider("songLibrary") { YourSongs(s, model) }
                    s.page == 2 -> PreviewWallet(s, back)
                    s.page == 3 -> PreviewNotifications(s)
                    s.page == 4 -> SecondaryScreen(s, model, back)
                    else ->
                        LazyColumn(Modifier.fillMaxSize(), state = communityList) {
                            item("header") {
                                CommunityHeader(
                                    s.tab,
                                    s.following,
                                    s.member,
                                    { s.tab = it },
                                    back,
                                    { s.show("Harbor Collective") },
                                    { s.following = true },
                                    {
                                        s.show(
                                            if (s.member) "New post" else "Join Harbor Collective"
                                        )
                                    },
                                )
                            }
                            model.notice?.let { n ->
                                item("error") {
                                    Column(
                                        Modifier.fillMaxWidth().padding(20.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(16.dp),
                                    ) {
                                        Label(n.message, limit = 4)
                                        n.retry?.let { a ->
                                            Pill("Try again", Modifier.width(140.dp), true) {
                                                model.load(a, n.id)
                                            }
                                        }
                                    }
                                }
                            }
                            when (s.tab) {
                                2 -> item("about") { CommunityAbout { s.show("Leaderboard") } }
                                1 ->
                                    items(songs, key = { it.id }) { song ->
                                        Box(
                                            Modifier.fillMaxWidth()
                                                .padding(horizontal = 20.dp, vertical = 8.dp)
                                        ) {
                                            SongBox(model, song) { s.select(song.id) }
                                        }
                                    }
                                else -> {
                                    items(
                                        s.posts.indices.reversed().toList(),
                                        key = { "local-" + it },
                                    ) { i ->
                                        Box(Modifier.padding(horizontal = 20.dp)) {
                                            FeedPost(
                                                s,
                                                model,
                                                "local-" + i,
                                                null,
                                                text = s.posts[i],
                                            )
                                        }
                                    }
                                    if (first != null) {
                                        item("lead") {
                                            Box(Modifier.padding(horizontal = 20.dp)) {
                                                FeedPost(s, model, first.id, first)
                                            }
                                        }
                                        item("thread") {
                                            Box(Modifier.padding(horizontal = 20.dp)) {
                                                FeedPost(s, model, "thread", null)
                                            }
                                        }
                                        item("clip") {
                                            Box(Modifier.padding(horizontal = 20.dp)) {
                                                FeedPost(s, model, "clip", first)
                                            }
                                        }
                                    } else if (model.busy)
                                        item {
                                            Box(
                                                Modifier.fillMaxWidth().padding(28.dp),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                CircularProgressIndicator(color = Blue)
                                            }
                                        }
                                }
                            }
                        }
                }
            }
        }
        if (reward == null && active != null && !s.expanded && s.mode.isEmpty())
            ListenerMiniPlayer(model, active, timeline = false) { s.expanded = true }
        if (reward == null && s.post == null && !s.expanded && s.mode.isEmpty())
            NavBar(s.page, s.unread, nav)
    }
    if (s.sheet.isNotEmpty()) HarborSheet(s, model)
}

@Composable
fun SecondaryScreen(s: HarborSession, model: ListenerModel, back: () -> Unit) {
    TopLine(listOf("Home", "Your songs", "Wallet", "Notifications", "Profile")[s.page], back)
    LazyColumn(
        Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        when (s.page) {
            4 ->
                item {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(72.dp).background(Line, CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Label("H", 24, 600)
                        }
                        Label("harbor", 24, 600)
                    }
                    Spacer(Modifier.height(24.dp))
                    Label("Harbor Collective", 20, 600)
                    Label(
                        if (s.member) "Member" else if (s.following) "Following" else "Visitor",
                        14,
                        400,
                        Dim,
                    )
                    Spacer(Modifier.height(20.dp))
                    Pill(
                        if (s.member) "Leave community"
                        else if (s.following) "Unfollow" else "Follow",
                        Modifier.fillMaxWidth(),
                    ) {
                        if (s.member) s.member = false else s.following = !s.following
                    }
                }
        }
    }
}

@Composable
fun HarborSheet(s: HarborSession, model: ListenerModel) {
    val title = s.sheet
    if (title in setupSheets) {
        SetupSheet(s, title)
        return
    }
    val song = model.library.songs.find { it.id == s.trackId }
    val picker = title == "Rewards" || title == "Song activities"
    val ctx = LocalContext.current
    val close = { s.sheet = "" }
    ListenerSheet(
        onDismissRequest = close,
        containerColor = if (picker) Night else CardBg,
        contentColor = Ink,
    ) {
        Column(
            Modifier.fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Label(
                if (title == "Song activities") song?.title ?: title else title,
                if (picker) 24 else 20,
                600,
                spacing = if (picker) -.6f else 0f,
            )
            when (title) {
                "Harbor Collective" -> {
                    Pill("Refresh", Modifier.fillMaxWidth()) {
                        model.load(Action.REFRESH)
                        close()
                    }
                    if (s.member)
                        Pill("Leave community", Modifier.fillMaxWidth()) {
                            s.member = false
                            close()
                        }
                    if (s.following)
                        Pill("Unfollow", Modifier.fillMaxWidth()) {
                            s.following = false
                            close()
                        }
                    Pill("About", Modifier.fillMaxWidth()) {
                        s.tab = 2
                        close()
                    }
                }
                "Post options" -> {
                    val key = s.focus
                    if (model.library.songs.any { it.id == key })
                        Pill(
                            if (key in model.savedIds) "Remove from saved" else "Save song",
                            Modifier.fillMaxWidth(),
                        ) {
                            model.toggleSaved(key)
                            close()
                        }
                    if (!key.startsWith("reply-"))
                        Pill("View post", Modifier.fillMaxWidth()) {
                            s.select(key)
                            close()
                        }
                    Pill("Close", Modifier.fillMaxWidth()) { close() }
                }
                "Join Harbor Collective" -> {
                    Label("Try the member view on this phone. Nothing is shared online.", limit = 3)
                    Pill("Join", Modifier.fillMaxWidth(), true) {
                        s.member = true
                        close()
                    }
                }
                "New post" -> {
                    BasicTextField(
                        s.composer,
                        { s.composer = it.take(640) },
                        Modifier.fillMaxWidth()
                            .height(116.dp)
                            .background(Night, RoundedCornerShape(12.dp))
                            .padding(16.dp),
                        textStyle =
                            TextStyle(color = Ink, fontFamily = interFace, fontSize = 16.sp),
                        cursorBrush = SolidColor(Blue),
                        decorationBox = { inner ->
                            Box {
                                if (s.composer.isEmpty()) Label("Write a post", 16, 400, Dim)
                                inner()
                            }
                        },
                    )
                    Label("Only visible in this preview.", 14, 400, Dim)
                    if (s.composer.isNotBlank())
                        Pill("Post", Modifier.fillMaxWidth(), true) {
                            s.posts.add(s.composer.trim())
                            s.composer = ""
                            s.tab = 0
                            close()
                        }
                }
                "Rewards",
                "Song activities" ->
                    if (song != null) ActivityMenu(s, model, song, title == "Rewards")
                "Menu" -> {
                    Pill("Home", Modifier.fillMaxWidth()) {
                        s.page = 0
                        close()
                    }
                    Pill("Harbor Collective", Modifier.fillMaxWidth()) {
                        s.page = -1
                        s.tab = 0
                        close()
                    }
                    Pill("Your songs", Modifier.fillMaxWidth()) {
                        s.page = 1
                        close()
                    }
                    Pill("Notifications", Modifier.fillMaxWidth()) {
                        s.page = 3
                        close()
                    }
                    Pill("About", Modifier.fillMaxWidth()) {
                        s.page = -1
                        s.tab = 2
                        close()
                    }
                }
                "Sign in" -> {
                    Label(
                        "This offline preview has no account. You can try the member view here.",
                        limit = 4,
                    )
                    Pill("Try member view", Modifier.fillMaxWidth(), true) {
                        s.member = true
                        close()
                    }
                }
                "Share" ->
                    if (song != null) {
                        Label(song.title + " - " + song.artist.orEmpty(), limit = 2)
                        Pill("Copy song title", Modifier.fillMaxWidth()) {
                            val clipboard =
                                ctx.getSystemService(android.content.ClipboardManager::class.java)
                            clipboard.setPrimaryClip(
                                android.content.ClipData.newPlainText(
                                    "Song",
                                    song.title + " - " + song.artist.orEmpty(),
                                )
                            )
                            close()
                        }
                    }
                "Leaderboard" -> RankRows(5)
            }
        }
    }
}

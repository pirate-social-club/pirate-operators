package club.pirate.community.listener

import android.widget.Toast
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi

@UnstableApi
@Composable
internal fun ListenerCommunity(
    model: ListenerModel,
    back: () -> Unit,
    menu: () -> Unit,
    open: (Song) -> Unit,
    share: (Song) -> Unit,
) {
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val list = rememberLazyListState()
    val colors = MaterialTheme.colorScheme
    val library = model.library
    LazyColumn(
        state = list,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = 20.dp),
    ) {
        item("header") { CommunityHeader(model, back, menu) }
        item("tabs") {
            Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp)) {
                listOf("Feed", "Songs", "About").forEachIndexed { index, label ->
                    val selectedTab = index == tab
                    Box(
                        Modifier.weight(1f)
                            .heightIn(min = 48.dp)
                            .semantics { selected = selectedTab }
                            .clickable(role = Role.Tab) { tab = index },
                        contentAlignment = Alignment.Center,
                    ) {
                        ListenerText(
                            label,
                            weight = FontWeight.SemiBold,
                            color =
                                if (selectedTab) colors.onBackground else colors.onSurfaceVariant,
                        )
                        if (selectedTab)
                            Box(
                                Modifier.align(Alignment.BottomCenter)
                                    .fillMaxWidth()
                                    .height(2.dp)
                                    .background(colors.primary)
                            )
                    }
                }
            }
            HorizontalDivider(color = colors.surfaceVariant)
        }
        if (tab == 2) {
            item("about") { CommunityInfo(model) }
        } else {
            if (library.songs.isEmpty() && !model.busy && model.notice == null) {
                item {
                    ListenerText(
                        "There are no songs to play yet.",
                        Modifier.padding(20.dp),
                        lines = 2,
                    )
                }
            }
            items(library.songs, key = { it.id }) { song ->
                Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp)) {
                    if (tab == 0) {
                        val by = library.names[song.authorId]?.takeIf { it.isNotBlank() } ?: model.byline(song)
                        Row(
                            Modifier.fillMaxWidth().padding(top = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                Modifier.size(24.dp)
                                    .background(colors.primary.copy(.24f), CircleShape),
                                contentAlignment = Alignment.Center,
                            ) {
                                ListenerText(
                                    by.initial(),
                                    size = 11,
                                    weight = FontWeight.SemiBold,
                                )
                            }
                            ListenerText(by, Modifier.weight(1f), 14, FontWeight.Medium)
                            ListenerAction(
                                R.drawable.paper_share,
                                "Share ${song.title}",
                                colors.onSurfaceVariant,
                            ) {
                                share(song)
                            }
                        }
                    } else Spacer(Modifier.height(12.dp))
                    Row(
                        Modifier.fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .border(1.dp, colors.surfaceVariant, RoundedCornerShape(16.dp))
                            .background(colors.surface)
                            .clickable { open(song) }
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        MiniArt(model, song, 56)
                        Column(Modifier.weight(1f)) {
                            ListenerText(song.title, weight = FontWeight.SemiBold, lines = 2)
                            ListenerText(
                                model.byline(song),
                                size = 14,
                                color = colors.onSurfaceVariant,
                            )
                        }
                        SongTransport(model, song)
                    }
                    if (tab == 0) {
                        Spacer(Modifier.height(20.dp))
                        HorizontalDivider(color = colors.surfaceVariant)
                    }
                }
            }
            if (library.next != null && model.notice?.retry != Action.MORE) {
                item { Box(Modifier.padding(20.dp)) { OlderSongs(model) } }
            }
        }
    }
}

@UnstableApi
@Composable
private fun CommunityHeader(model: ListenerModel, back: () -> Unit, menu: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val title = stringResource(R.string.community_name)
    val tint = Color.Black.copy(.62f)
    Box(
        Modifier.fillMaxWidth()
            .height(144.dp)
            .background(
                Brush.linearGradient(
                    listOf(
                        colors.primary.copy(.2f),
                        colors.primary.copy(.54f),
                        colors.onBackground.copy(.6f),
                    )
                )
            )
    ) {
        ListenerArt(model, model.library.cover, Modifier.fillMaxSize(), large = true) {}
        Row(
            Modifier.fillMaxWidth().padding(8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            ListenerAction(R.drawable.paper_back, "Back to Home", Color.White, tint, onClick = back)
            ListenerAction(R.drawable.paper_menu, "Menu", Color.White, tint, onClick = menu)
        }
    }
    Row(
        Modifier.padding(20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        ListenerArt(
            model,
            model.library.avatar,
            Modifier.size(80.dp).clip(CircleShape).background(colors.primary.copy(.22f)),
        ) {
            val initials =
                title
                    .split(" ")
                    .filter { it.isNotBlank() }
                    .take(2)
                    .joinToString("") { it.initial() }
            ListenerText(initials, size = 24, weight = FontWeight.SemiBold)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            ListenerText(title, size = 24, weight = FontWeight.SemiBold, lines = 3)
            model.api?.let {
                ListenerText(it.pin.url.host, size = 14, color = colors.onSurfaceVariant)
            }
        }
    }
}

@UnstableApi
@Composable
private fun CommunityInfo(model: ListenerModel) {
    val context = LocalContext.current
    val browser = LocalUriHandler.current
    Column(
        Modifier.fillMaxWidth().padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        model.library.description
            ?.takeIf { it.isNotBlank() }
            ?.let { ListenerText(it, lines = Int.MAX_VALUE) }
        ListenerText(
            "Version ${BuildConfig.VERSION_NAME} · Build ${BuildConfig.VERSION_CODE}",
            size = 14,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        model.api?.pin?.links?.forEach { (label, url) ->
            OutlinedButton(
                onClick = {
                    try {
                        browser.openUri(url)
                    } catch (_: IllegalArgumentException) {
                        Toast.makeText(context, "Couldn’t open this link.", Toast.LENGTH_SHORT)
                            .show()
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            ) {
                ListenerText(label, weight = FontWeight.SemiBold)
            }
        }
    }
}

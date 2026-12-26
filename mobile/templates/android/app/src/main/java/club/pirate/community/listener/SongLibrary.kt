package club.pirate.community.listener

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi

@Composable
private fun SearchSongs(value: String, change: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val focus = LocalFocusManager.current
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 48.dp)
            .border(1.dp, colors.surfaceVariant, RoundedCornerShape(12.dp))
            .padding(start = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        ListenerIcon(R.drawable.paper_search, null, colors.onSurfaceVariant, 20)
        BasicTextField(
            value,
            change,
            Modifier.weight(1f).semantics { contentDescription = "Search songs" },
            singleLine = true,
            textStyle = listenerStyle(16).copy(color = colors.onBackground),
            cursorBrush = SolidColor(colors.primary),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
            decorationBox = { inner ->
                Box(
                    Modifier.fillMaxWidth().heightIn(min = 46.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (value.isEmpty())
                        ListenerText("Find a song", color = colors.onSurfaceVariant)
                    inner()
                }
            },
        )
        if (value.isNotEmpty())
            ListenerAction(R.drawable.paper_close, "Clear search") { change("") }
    }
}

@UnstableApi
@Composable
internal fun SongLibrary(
    model: ListenerModel,
    menu: () -> Unit,
    open: (Song) -> Unit,
    trailing: @Composable RowScope.(Song) -> Unit = {},
) {
    var query by rememberSaveable { mutableStateOf("") }
    var savedOnly by rememberSaveable { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    val library = model.library
    val saved = model.savedIds
    val list = rememberLazyListState()
    val tracks =
        remember(library.songs, library.names, saved, savedOnly, query) {
            val term = query.trim()
            library.songs.filter { song ->
                (!savedOnly || song.id in saved) &&
                    (term.isEmpty() ||
                        song.title.contains(term, true) ||
                        song.artist.orEmpty().contains(term, true) ||
                        library.names[song.authorId].orEmpty().contains(term, true))
            }
        }
    LaunchedEffect(savedOnly, model.verified) {
        if (savedOnly && model.verified && model.notice?.retry != Action.SAVED) model.loadSaved()
    }
    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp).heightIn(min = 56.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ListenerAction(R.drawable.paper_menu, "Menu", onClick = menu)
            Spacer(Modifier.weight(1f))
            listOf("All", "Saved").forEachIndexed { index, text ->
                val active = savedOnly == (index == 1)
                Box(
                    Modifier.heightIn(min = 48.dp)
                        .widthIn(min = 56.dp)
                        .clip(RoundedCornerShape(20.dp))
                        .semantics { selected = active }
                        .clickable {
                            if (!active) {
                                savedOnly = !savedOnly
                                list.requestScrollToItem(0)
                            }
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    ListenerText(
                        text,
                        Modifier.background(
                                if (active) colors.surfaceVariant else colors.background,
                                RoundedCornerShape(20.dp),
                            )
                            .padding(horizontal = 14.dp, vertical = 7.dp),
                        14,
                        FontWeight.SemiBold,
                        if (active) colors.onBackground else colors.onSurfaceVariant,
                    )
                }
            }
        }
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp).weight(1f),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            ListenerText("Your songs", size = 24, weight = FontWeight.SemiBold)
            SearchSongs(query) {
                query = it.take(256).dropLastWhile(Char::isHighSurrogate)
                list.requestScrollToItem(0)
            }
            LazyColumn(
                state = list,
                modifier = Modifier.fillMaxWidth().weight(1f),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                contentPadding = PaddingValues(bottom = 16.dp),
            ) {
                if (tracks.isEmpty() && !model.busy && model.verified) {
                    item {
                        val message =
                            when {
                                query.isNotBlank() -> "No songs found"
                                savedOnly && saved.isEmpty() -> "No saved songs yet"
                                savedOnly -> "Your saved songs are on an older page."
                                else -> "There are no songs to play yet."
                            }
                        ListenerText(message, size = 16, color = colors.onSurfaceVariant, lines = 3)
                    }
                }
                items(tracks, key = { it.id }) { song ->
                    Row(
                        Modifier.fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.surface)
                            .clickable { open(song) }
                            .padding(start = 12.dp, top = 12.dp, bottom = 12.dp, end = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        MiniArt(model, song, 48)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            ListenerText(song.title, size = 16, weight = FontWeight.SemiBold)
                            ListenerText(
                                model.byline(song),
                                size = 14,
                                color = colors.onSurfaceVariant,
                            )
                        }
                        trailing(song)
                        SaveSongButton(model, song)
                    }
                }
                if (savedOnly) {
                    if (
                        saved.any { id -> library.songs.none { it.id == id } } &&
                            model.notice?.retry != Action.SAVED
                    ) {
                        item {
                            OutlinedButton(
                                model::loadSaved,
                                Modifier.fillMaxWidth(),
                                enabled = !model.busy && model.verified,
                            ) {
                                ListenerText(
                                    "Load more saved songs",
                                    size = 14,
                                    weight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                } else if (library.next != null && model.notice?.retry != Action.MORE) {
                    item { OlderSongs(model) }
                }
            }
        }
    }
}

@UnstableApi
@Composable
internal fun OlderSongs(model: ListenerModel) {
    OutlinedButton({ model.load(Action.MORE) }, Modifier.fillMaxWidth(), enabled = !model.busy) {
        ListenerText("Load older songs", size = 14, weight = FontWeight.SemiBold)
    }
}

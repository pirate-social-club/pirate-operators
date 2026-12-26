package club.pirate.community.listener

import android.content.ActivityNotFoundException
import android.content.Intent
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi

private enum class Destination(val label: String, val icon: Int, val activeIcon: Int = icon) {
    HOME("Home", R.drawable.paper_home, R.drawable.paper_selected_home),
    LIBRARY("Your songs", R.drawable.paper_playlist, R.drawable.paper_selected_list),
    COMMUNITY("Community", R.drawable.paper_profile),
}

@UnstableApi
@Composable
internal fun ListenerScreen(model: ListenerModel) {
    var current by rememberSaveable { mutableStateOf(Destination.HOME) }
    var menu by rememberSaveable { mutableStateOf(false) }
    var expanded by rememberSaveable { mutableStateOf(false) }
    var studySongId by rememberSaveable { mutableStateOf<String?>(null) }
    val state = rememberSaveableStateHolder()
    val pin = model.api?.pin
    val library = model.library
    val detail = library.songs.find { it.id == library.detail }
    val active = library.songs.find { it.id == library.playing }
    val studySong = if (nativeStudyEnabled(pin)) library.songs.find { it.id == studySongId } else null
    val openNativeStudy: ((Song) -> Unit)? =
        if (nativeStudyEnabled(pin)) { song ->
            expanded = false
            studySongId = song.id
        } else null
    val full = expanded && active != null && studySong == null
    val context = LocalContext.current
    val navigate: (Destination) -> Unit = { page ->
        menu = false
        expanded = false
        if (detail != null) model.back()
        current = page
    }
    val open: (Song) -> Unit = { model.load(Action.DETAIL, it.id) }
    val share: (Song) -> Unit = { song ->
        if (pin != null) {
            val send =
                Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, pin.origin + "/#song-" + song.id)
                    .putExtra(Intent.EXTRA_SUBJECT, song.title)
            try {
                context.startActivity(Intent.createChooser(send, null))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(context, "Sharing is unavailable.", Toast.LENGTH_SHORT).show()
            }
        }
    }
    val back: () -> Unit = {
        when {
            menu -> menu = false
            full -> expanded = false
            detail != null -> model.back()
            else -> navigate(Destination.HOME)
        }
    }
    BackHandler(menu || full || detail != null || current != Destination.HOME, onBack = back)
    LaunchedEffect(active?.id) { if (active == null) expanded = false }
    Column(
        Modifier.fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .imePadding()
    ) {
        if (!full && detail == null && studySong == null && pin?.signIn == true) {
            Box(Modifier.padding(horizontal = 16.dp)) { AccountBar(pin) }
        }
        if (model.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        model.notice?.let { notice ->
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ListenerText(notice.message, Modifier.weight(1f), 14, lines = 4)
                notice.retry?.let { action ->
                    TextButton({ model.load(action, notice.id) }) {
                        ListenerText("Retry", weight = FontWeight.SemiBold)
                    }
                }
            }
        }
        Box(Modifier.fillMaxWidth().weight(1f)) {
            when {
                studySong != null ->
                    NativeStudyScreen(model, studySong) { studySongId = null }
                full ->
                    ListenerPlayer(
                        model,
                        active,
                        true,
                        close = back,
                        activities = { PracticeButton(model, active, openNativeStudy = openNativeStudy) },
                        openPost = {
                            expanded = false
                            open(active)
                        },
                    )
                detail != null ->
                    ListenerPlayer(
                        model, detail, false, close = back, share = { share(detail) },
                        activities = { PracticeButton(model, detail, openNativeStudy = openNativeStudy) },
                    )
                else ->
                    state.SaveableStateProvider(current.name) {
                        when (current) {
                            Destination.HOME ->
                                SongFeed(
                                    model,
                                    menu = { menu = true },
                                    community = { navigate(Destination.COMMUNITY) },
                                    open = open,
                                    share = share,
                                    openStudy = openNativeStudy,
                                )
                            Destination.LIBRARY ->
                                SongLibrary(model, menu = { menu = true }, open = open)
                            Destination.COMMUNITY ->
                                ListenerCommunity(model, back, { menu = true }, open, share)
                        }
                    }
            }
        }
        if (!full && studySong == null) {
            if (active != null) ListenerMiniPlayer(model, active) { expanded = true }
            if (detail == null) ListenerNavigation(current, navigate)
        }
    }
    if (menu) ListenerMenu(model, navigate) { menu = false }
}

@Composable
private fun ListenerNavigation(current: Destination, navigate: (Destination) -> Unit) {
    val colors = MaterialTheme.colorScheme
    HorizontalDivider(color = colors.surfaceVariant)
    Row(
        Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceEvenly,
    ) {
        Destination.entries.forEach { page ->
            val active = page == current
            Box(
                Modifier.weight(1f)
                    .fillMaxHeight()
                    .semantics { selected = active }
                    .clickable(role = Role.Tab) { navigate(page) },
                contentAlignment = Alignment.Center,
            ) {
                ListenerIcon(
                    if (active) page.activeIcon else page.icon,
                    page.label,
                    if (active) colors.onBackground else colors.onSurfaceVariant,
                )
                if (active && page == Destination.COMMUNITY) {
                    Box(
                        Modifier.align(Alignment.BottomCenter)
                            .padding(bottom = 5.dp)
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(colors.primary)
                    )
                }
            }
        }
    }
}

@UnstableApi
@Composable
private fun ListenerMenu(model: ListenerModel, navigate: (Destination) -> Unit, close: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    ListenerSheet(
        onDismissRequest = close,
        containerColor = colors.surface,
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 20.dp)
        ) {
            ListenerText(
                stringResource(R.string.community_name),
                Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                24,
                FontWeight.SemiBold,
                lines = 2,
            )
            Destination.entries.forEach { page ->
                Row(
                    Modifier.fillMaxWidth()
                        .clickable { navigate(page) }
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    ListenerIcon(page.icon, null)
                    ListenerText(page.label, weight = FontWeight.Medium)
                }
            }
            model.api?.pin?.links?.get("Check for updates")?.let { url ->
                val browser = LocalUriHandler.current
                val context = LocalContext.current
                Row(
                    Modifier.fillMaxWidth()
                        .clickable {
                            close()
                            try {
                                browser.openUri(url)
                            } catch (_: IllegalArgumentException) {
                                Toast.makeText(context, "Couldn’t open this link.", Toast.LENGTH_SHORT).show()
                            }
                        }
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Icon(Icons.AutoMirrored.Filled.ArrowForward, null, tint = colors.onBackground)
                    ListenerText("Check for updates", weight = FontWeight.Medium)
                }
            }
            if (model.api != null) {
                Row(
                    Modifier.fillMaxWidth()
                        .clickable(enabled = !model.busy) {
                            close()
                            model.load(if (model.verified) Action.REFRESH else Action.OPEN)
                        }
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Icon(Icons.Default.Refresh, null, tint = colors.onBackground)
                    ListenerText("Refresh songs", weight = FontWeight.Medium)
                }
            }
        }
    }
}

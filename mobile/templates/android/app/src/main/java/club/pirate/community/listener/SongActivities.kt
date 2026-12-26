package club.pirate.community.listener

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi
import java.io.IOException

@UnstableApi
@Composable
internal fun PracticeButton(
    model: ListenerModel,
    song: Song,
    overlay: Boolean = false,
    openNativeStudy: ((Song) -> Unit)? = null,
) {
    var show by remember(song.id) { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    val fg = if (overlay) Color.White else colors.onBackground
    val bg = if (overlay) Color.Black.copy(alpha = .52f) else colors.surfaceVariant
    Row(
        Modifier.heightIn(min = 48.dp).clip(CircleShape).clickable(role = Role.Button) { show = true },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.background(bg, CircleShape).padding(horizontal = 16.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ListenerIcon(R.drawable.paper_study, null, fg, 20)
            ListenerText("Practice", size = 15, weight = FontWeight.SemiBold, color = fg)
        }
    }
    if (show && model.verified && model.library.songs.any { it.id == song.id }) {
        ActivitiesSheet(model, song, openNativeStudy) { show = false }
    }
}

@UnstableApi
@Composable
private fun ActivitiesSheet(
    model: ListenerModel,
    song: Song,
    openNativeStudy: ((Song) -> Unit)?,
    close: () -> Unit,
) {
    val api = model.api ?: return
    val context = LocalContext.current
    val colors = MaterialTheme.colorScheme
    var retry by remember { mutableIntStateOf(0) }
    var availability by remember { mutableStateOf<ActivityAvailability?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var browserMissing by remember { mutableStateOf(false) }
    LaunchedEffect(song.id, retry) {
        error = null
        availability = try {
            api.activityAvailability(song)
        } catch (_: IOException) {
            error = "Couldn’t load activities. Check your connection."
            null
        } catch (_: InvalidResponse) {
            error = "Couldn’t verify this community’s activities."
            null
        }
    }
    ListenerSheet(onDismissRequest = close, containerColor = colors.surface) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 20.dp, bottom = 24.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                ListenerText(song.title, Modifier.weight(1f), 22, FontWeight.SemiBold, lines = 2)
                ListenerAction(R.drawable.paper_close, "Close activities", onClick = close)
            }
            val loaded = availability
            val options = loaded?.links
            val useNativeStudy = loaded?.nativePrivateStudy == true &&
                nativeStudyEnabled(api.pin) &&
                openNativeStudy != null
            when {
                error != null -> {
                    ListenerText(error.orEmpty(), color = colors.onSurfaceVariant, lines = 4)
                    TextButton(onClick = { retry++ }) { ListenerText("Retry") }
                }
                options == null ->
                    LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 14.dp))
                else -> {
                    if (options.keys.none { it != CommunityActivity.REWARDS }) {
                        ListenerText("No activities are available for this song.",
                            color = colors.onSurfaceVariant, lines = 3)
                    }
                    if (options.isNotEmpty()) {
                        ListenerText(
                            if (useNativeStudy && options.keys == setOf(CommunityActivity.STUDY)) {
                                "Practice privately in this app."
                            } else {
                                "Continue on ${api.pin.url.host} in your browser."
                            },
                            Modifier.padding(top = 4.dp, bottom = 14.dp), 14,
                            color = colors.onSurfaceVariant, lines = 4,
                        )
                    }
                    if (browserMissing) {
                        ListenerText("Couldn’t open the link. Check your browser settings.", lines = 3)
                    }
                    options.forEach { (activity, url) ->
                        if (activity == CommunityActivity.REWARDS) {
                            HorizontalDivider(color = colors.surfaceVariant)
                        }
                        ActivityRow(activity) {
                            if (!model.verified || model.library.songs.none { it.id == song.id }) {
                                close()
                            } else if (activity == CommunityActivity.STUDY && useNativeStudy) {
                                model.pauseForActivity()
                                close()
                                openNativeStudy(song)
                            } else {
                                try {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))
                                        .addCategory(Intent.CATEGORY_BROWSABLE))
                                    model.pauseForActivity()
                                    close()
                                } catch (_: ActivityNotFoundException) {
                                    browserMissing = true
                                } catch (_: SecurityException) {
                                    browserMissing = true
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ActivityRow(activity: CommunityActivity, launch: () -> Unit) {
    val (label, icon) = when (activity) {
        CommunityActivity.STUDY -> "Study" to R.drawable.paper_study
        CommunityActivity.KARAOKE -> "Karaoke" to R.drawable.paper_karaoke
        CommunityActivity.DANCE -> "Dance" to R.drawable.paper_dance
        CommunityActivity.REWARDS -> "Rewards" to R.drawable.paper_gift
    }
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().heightIn(min = 70.dp).clickable(role = Role.Button, onClick = launch),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            Modifier.size(48.dp).background(colors.surfaceVariant, RoundedCornerShape(12.dp)),
            contentAlignment = Alignment.Center,
        ) { ListenerIcon(icon, null) }
        ListenerText(label, Modifier.weight(1f), 16, FontWeight.Medium)
        Icon(Icons.AutoMirrored.Filled.ArrowForward, null, tint = colors.onSurfaceVariant)
    }
}

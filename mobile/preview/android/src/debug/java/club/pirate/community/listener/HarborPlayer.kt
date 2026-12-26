@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)

package club.pirate.community.listener

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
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

@Composable
fun SongBox(model: ListenerModel, song: Song, tap: () -> Unit) {
    val shape = RoundedCornerShape(14.dp)
    Row(
        Modifier.fillMaxWidth()
            .clip(shape)
            .background(Color(0xFF101010))
            .border(1.dp, Line, shape)
            .clickable(onClick = tap)
            .padding(13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        MiniArt(model, song, 56)
        Column(Modifier.weight(1f)) {
            Label(song.title, 16, 600)
            Label(song.artist.orEmpty(), 14, 400, Dim)
        }
        SongTransport(model, song)
    }
}

@Composable
fun CommunityAbout(leader: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(20.dp)) {
        Label("About", 20, 600)
        Spacer(Modifier.height(12.dp))
        Label("Songs, covers and late-night takes from the harbor.", limit = 4)
        Spacer(Modifier.height(40.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Label("Leaderboard", 20, 600, modifier = Modifier.weight(1f))
            Row(
                Modifier.clickable(onClick = leader),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Label("See all", 14, 600, Link)
                Glyph(R.drawable.paper_next, null, 16, Link)
            }
        }
        Spacer(Modifier.height(10.dp))
        RankRows(3)
        Spacer(Modifier.height(32.dp))
        Label("Rules", 20, 600)
        Row(Modifier.padding(top = 16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(
                Modifier.size(24.dp).background(secondaryBg, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Label("1", 12, 600)
            }
            Column {
                Label("Post your own work", 16, 600)
                Label("Covers are welcome. Credit the song.", 14, 400, Dim, limit = 2)
            }
        }
    }
}

@Composable
fun RankRows(limit: Int) {
    listOf(
            "mix.4k2p" to 41,
            "tidewater" to 33,
            "low.tide.9x" to 33,
            "wavemaker" to 27,
            "harbor" to 18,
        )
        .take(limit)
        .forEachIndexed { i, row ->
            Row(
                Modifier.fillMaxWidth().height(48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Label(
                    (i + 1).toString(),
                    14,
                    600,
                    Dim,
                    modifier = Modifier.width(20.dp),
                    center = true,
                )
                Box(Modifier.size(24.dp).background(Line, CircleShape))
                Label(row.first, 14, 500, modifier = Modifier.weight(1f))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Label(row.second.toString(), 16, 700, Gold, 20)
                    Glyph(R.drawable.paper_flame, null, 20, Gold)
                }
            }
        }
}

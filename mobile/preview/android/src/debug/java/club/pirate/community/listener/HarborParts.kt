package club.pirate.community.listener

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.*
import androidx.compose.ui.unit.*

val Ink = Color(0xFFD2D4D7)
val Dim = Color(0xFF8B9095)
val Night = Color(0xFF0A0A0A)
val Line = Color(0xFF242424)
val Blue = Color(0xFF155DFC)
val Link = Color(0xFF51A2FF)
val Gold = Color(0xFFD6A62E)
val CardBg = Color(0xFF171717)
val Bright = Color(0xFFE2E5E7)
val secondaryBg = Color(0xFF2E2E2E)
val interFace = listenerFontAt(14)

@Composable
fun Label(
    text: String,
    size: Int = 16,
    weight: Int = 400,
    tint: Color = Ink,
    line: Int = if (size == 16) 24 else if (size == 14) 20 else size + 8,
    modifier: Modifier = Modifier,
    limit: Int = 1,
    center: Boolean = false,
    spacing: Float = 0f,
) {
    Text(
        text,
        modifier,
        color = tint,
        style =
            TextStyle(
                fontSize = size.sp,
                fontFamily = listenerFontAt(size),
                fontWeight = FontWeight(weight),
                lineHeight = line.sp,
                letterSpacing = spacing.sp,
                textAlign = if (center) TextAlign.Center else TextAlign.Start,
                platformStyle = PlatformTextStyle(includeFontPadding = false),
                lineHeightStyle =
                    LineHeightStyle(
                        alignment = LineHeightStyle.Alignment.Center,
                        trim = LineHeightStyle.Trim.None,
                    ),
            ),
        maxLines = limit,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
fun Glyph(id: Int, title: String? = null, size: Int = 20, tint: Color = Dim) {
    Icon(painterResource(id), title, Modifier.size(size.dp), tint = tint)
}

@Composable
fun Disc(
    id: Int,
    title: String,
    width: Int = 40,
    size: Int = 20,
    color: Color = Color.Transparent,
    tint: Color = Dim,
    onTap: () -> Unit,
) {
    Box(
        Modifier.size(width.dp)
            .clip(CircleShape)
            .background(color)
            .clickable(role = Role.Button, onClick = onTap),
        contentAlignment = Alignment.Center,
    ) {
        Glyph(id, title, size, tint)
    }
}

@Composable
fun Rule() {
    Box(Modifier.fillMaxWidth().height(1.dp).background(Line))
}

@Composable
fun Pill(text: String, modifier: Modifier = Modifier, primary: Boolean = false, tap: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Box(
        modifier
            .height(44.dp)
            .clip(shape)
            .background(if (primary) Blue else CardBg)
            .then(if (primary) Modifier else Modifier.border(1.dp, Color(0xFF2C2E30), shape))
            .clickable(role = Role.Button, onClick = tap),
        contentAlignment = Alignment.Center,
    ) {
        Label(text, 16, 600, if (primary) Color.White else Bright)
    }
}

@Composable
fun CommunityHeader(
    tab: Int,
    follow: Boolean,
    member: Boolean,
    setTab: (Int) -> Unit,
    back: () -> Unit,
    more: () -> Unit,
    subscribe: () -> Unit,
    join: () -> Unit,
) {
    Box(
        Modifier.fillMaxWidth()
            .height(144.dp)
            .drawBehind {
                val dir = Offset(.8660254f, .5f)
                val span = (size.width * dir.x + size.height * dir.y) / 2f
                drawRect(
                    Brush.linearGradient(
                        0f to Color(0xFF162C32),
                        .45f to Color(0xFF5F746A),
                        1f to Color(0xFFC7B68A),
                        start = center - dir * span,
                        end = center + dir * span,
                    )
                )
            }
            .padding(12.dp)
    ) {
        Disc(R.drawable.paper_back, "Back", color = Color(0xBF0A0A0A), tint = Ink, onTap = back)
        Row(Modifier.align(Alignment.TopEnd), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Disc(
                R.drawable.paper_overflow,
                "Community options",
                color = Color(0xBF0A0A0A),
                tint = Ink,
                onTap = more,
            )
            if (member)
                Box(
                    Modifier.size(40.dp)
                        .clip(CircleShape)
                        .background(CardBg)
                        .clickable(onClick = more),
                    contentAlignment = Alignment.Center,
                ) {
                    Label("H", 16, 600)
                }
        }
    }
    Row(
        Modifier.fillMaxWidth().padding(20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            Modifier.size(80.dp).background(Color(0xFF243F46), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Label("HC", 24, 600, Color(0xFFD9F0F2), 28)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Label("Harbor Collective", 24, 600, spacing = -.6f)
            Label(
                if (member) "@harbor · 1,205 members" else "@harbor · 1,204 members",
                14,
                400,
                Dim,
            )
        }
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!follow && !member) Pill("Follow", Modifier.weight(1f), tap = subscribe)
        Pill(if (member) "Post" else "Join", Modifier.weight(1f), true, join)
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp)) {
        listOf("Feed", "Songs", "About").forEachIndexed { n, txt ->
            val active = tab == n
            Box(
                Modifier.weight(1f)
                    .height(47.5.dp)
                    .clickable(role = Role.Tab) { setTab(n) }
                    .semantics { selected = active },
                contentAlignment = Alignment.Center,
            ) {
                Label(
                    txt,
                    16,
                    600,
                    if (active) Ink else Dim,
                    modifier = Modifier.padding(bottom = 2.dp),
                )
                if (active)
                    Box(
                        Modifier.align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .height(2.dp)
                            .background(Blue)
                    )
            }
        }
    }
    Rule()
}

@Composable
fun NavBar(which: Int, unread: Boolean, nav: (Int) -> Unit) {
    Column(Modifier.background(Night)) {
        Rule()
        Row(Modifier.fillMaxWidth().height(55.dp).padding(horizontal = 12.dp)) {
            listOf(
                    R.drawable.paper_home to "Home",
                    R.drawable.paper_playlist to "Your songs",
                    R.drawable.paper_wallet to "Wallet",
                    R.drawable.paper_bell to "Notifications",
                    R.drawable.paper_profile to "Profile",
                )
                .forEachIndexed { i, p ->
                    Box(
                        Modifier.weight(1f)
                            .fillMaxHeight()
                            .clickable(role = Role.Tab) { nav(i) }
                            .semantics { selected = which == i },
                        contentAlignment = Alignment.Center,
                    ) {
                        Glyph(
                            when {
                                which == 0 && i == 0 -> R.drawable.paper_selected_home
                                which == 1 && i == 1 -> R.drawable.paper_selected_list
                                which == 3 && i == 3 -> R.drawable.paper_selected_bell
                                else -> p.first
                            },
                            p.second,
                            24,
                            if (which == i) Ink else Dim,
                        )
                        if (i == 3 && unread) {
                            Box(
                                Modifier.offset(x = 9.dp, y = (-9).dp)
                                    .size(12.dp)
                                    .border(2.dp, Night, CircleShape)
                                    .background(Blue, CircleShape)
                                    .semantics { stateDescription = "New" }
                            )
                        }
                    }
                }
        }
    }
}

@Composable
fun TopLine(title: String, back: () -> Unit) {
    Box(
        Modifier.fillMaxWidth().height(55.dp).padding(horizontal = 20.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.align(Alignment.CenterStart)) {
            Disc(R.drawable.paper_back, "Back", tint = Ink, onTap = back)
        }
        Label(title, 16, 600)
    }
    Rule()
}

@Composable
fun Author(
    second: Boolean = false,
    age: String = "2h",
    name: String = if (second) "User 4KQ7M2" else "wavemaker",
    more: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().height(32.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            Modifier.size(24.dp)
                .background(if (second) Color(0xFF4C4A37) else Color(0xFF33465F), CircleShape)
                .border(1.dp, Line, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Label(if (second) "U4" else name.take(1).uppercase(), 9, 600, Color(0xFFE6EEF8), 10)
        }
        Label(name, 14, 500)
        Label(age, 14, 400, Dim, modifier = Modifier.weight(1f))
        Disc(R.drawable.paper_more, "Post options", 32, onTap = more)
    }
}

@Composable
fun Reactions(
    vote: Int,
    onVote: (Int) -> Unit,
    comments: Int,
    open: () -> Unit,
    showGift: Boolean,
    gift: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().padding(top = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        val pad = Modifier.height(44.dp).clip(CircleShape).border(1.dp, Line, CircleShape)
        Row(pad.padding(horizontal = 5.dp), verticalAlignment = Alignment.CenterVertically) {
            Disc(R.drawable.paper_up, "Upvote", 40, 23, tint = if (vote == 1) Link else Dim) {
                onVote(if (vote == 1) 0 else 1)
            }
            Label(
                (18 + vote).toString(),
                16,
                600,
                if (vote != 0) Link else Dim,
                modifier = Modifier.width(32.dp),
                center = true,
            )
            Disc(R.drawable.paper_down, "Downvote", 40, 23, tint = if (vote == -1) Link else Dim) {
                onVote(if (vote == -1) 0 else -1)
            }
        }
        Row(
            pad.clickable(onClick = open).padding(horizontal = 17.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Glyph(R.drawable.paper_chat, "Comments", 23)
            Label(comments.toString(), 16, 600, Dim)
        }
        if (showGift)
            Row(
                pad.clickable(onClick = gift).padding(horizontal = 15.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Glyph(R.drawable.paper_gift, "Rewards", 23, Gold)
                Label("3", 16, 600)
            }
    }
}

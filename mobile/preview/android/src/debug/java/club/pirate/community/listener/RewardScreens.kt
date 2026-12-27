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
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.*
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.*

private val scoreType = listenerFontAt(32)
private val tileType = listenerFontAt(20)
private val capType = listenerFontAt(14)
private val Success = Color(0xFF5CB461)
private val Warning = Color(0xFFD6A62E)

@Composable
fun HarborCoin(size: Int = 96) {
    Image(
        painterResource(R.drawable.harbor_coin),
        null,
        Modifier.size(size.dp).clip(CircleShape).border(1.dp, Line, CircleShape),
    )
}

@Composable
private fun Figure(value: String, large: Boolean) {
    val size = if (large) 72 else 64
    Text(
        value,
        color = Ink,
        style =
            TextStyle(
                fontSize = size.sp,
                lineHeight = 72.sp,
                fontFamily = scoreType,
                fontWeight = FontWeight.Bold,
                fontFeatureSettings = "tnum",
                letterSpacing = if (large) 0.sp else (-1.92).sp,
                platformStyle = PlatformTextStyle(includeFontPadding = false),
                lineHeightStyle =
                    LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
            ),
    )
}

@Composable
private fun Bonus(text: String) {
    Label(
        text,
        14,
        600,
        Warning,
        limit = 2,
        center = true,
        modifier =
            Modifier.background(Warning.copy(alpha = .15f), CircleShape)
                .padding(horizontal = 14.dp, vertical = 6.dp),
    )
}

@Composable
fun WeekStrip(week: List<Boolean>) {
    val days = listOf("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
    Row(
        Modifier.widthIn(max = 320.dp).fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        days.forEachIndexed { i, day ->
            val hit = week[i]
            Column(
                Modifier.clearAndSetSemantics {
                    contentDescription = day + if (hit) ", completed" else ", no activity"
                },
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Label(day.take(1), 14, 400, Dim)
                Box(
                    Modifier.size(28.dp)
                        .then(
                            if (hit) Modifier.background(Warning, CircleShape)
                            else Modifier.border(1.dp, secondaryBg, CircleShape)
                        )
                )
            }
        }
    }
}

@Composable
private fun StreakScreen(reward: DayReward) {
    Box(
        Modifier.size(96.dp).background(Warning.copy(alpha = .15f), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Glyph(R.drawable.paper_flame, null, 56, Warning)
    }
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Figure(reward.streak.toString(), false)
        Label("day streak", 18, 600)
    }
    WeekStrip(reward.week)
    Bonus(reward.bonusText)
}

@Composable
private fun CoinsScreen(reward: DayReward) {
    HarborCoin()
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        if (reward.empty) {
            Label("No coins left today", 32, 600, spacing = -.8f, limit = 2, center = true)
            Spacer(Modifier.height(8.dp))
            Label("Your streak goes on.", 16, 400, Dim)
        } else {
            Figure(whole(reward.amount), false)
            Label("$ticker earned", 18, 600)
        }
    }
    if (!reward.empty) Bonus("Tomorrow: ${whole(reward.tomorrow)}")
}

@Composable
private fun RowScope.StatTile(name: String, value: String, tint: Color) {
    val radius = RoundedCornerShape(12.dp)
    Column(
        Modifier.weight(1f).clip(radius).border(2.dp, tint.copy(alpha = .5f), radius),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.fillMaxWidth().background(tint).padding(horizontal = 2.dp, vertical = 5.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                name,
                fontFamily = capType,
                fontWeight = FontWeight.Bold,
                fontSize = 12.sp,
                letterSpacing = .3.sp,
                lineHeight = 16.sp,
                color = if (tint == Blue) Color.White else Night,
                textAlign = TextAlign.Center,
            )
        }
        Box(
            Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(vertical = 8.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                value,
                fontFamily = tileType,
                fontWeight = FontWeight.Bold,
                fontSize = 20.sp,
                lineHeight = 28.sp,
                color = Ink,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
private fun Score(view: RewardView) {
    val study = view.activity == "Study"
    // The Karaoke numbers are the design's sample. No sound is recorded or assessed.
    val score = if (study) view.points * 50 else 84
    val headline =
        when {
            score >= 90 -> "Outstanding!"
            score >= 70 -> "Great work!"
            score >= 40 -> "Nice effort!"
            else -> "Keep practising!"
        }
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Label(headline, 24, 600, spacing = -.6f, center = true, limit = 2)
        Figure("$score%", true)
        if (!study) Label("Sample score · Microphone off", 16, 400, Dim, center = true, limit = 2)
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        if (study) {
            StatTile("CORRECT", "${view.points}/2", Success)
            StatTile("MISSED", (2 - view.points).toString(), Warning)
        } else {
            StatTile("LYRICS", "88%", Success)
            StatTile("TIMING", "On time", Blue)
            StatTile("BEST COMBO", "×3", Warning)
        }
    }
    AlreadyEarned(view)
}

@Composable
private fun AlreadyEarned(view: RewardView) {
    if (!view.first)
        Label(
            if (view.reward.empty) "Your streak already counts today."
            else "You already earned today’s $ticker.",
            16,
            400,
            Dim,
            limit = 3,
            center = true,
        )
}

@Composable
private fun ColumnScope.DanceResult(view: RewardView, close: () -> Unit) {
    Box(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.align(Alignment.CenterStart)) {
            Disc(R.drawable.paper_close, "Close activity", 48, 20, tint = Ink, onTap = close)
        }
        Label("Dance", 18, 600)
    }
    Column(
        Modifier.fillMaxWidth()
            .weight(1f)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 40.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Glyph(R.drawable.paper_check_circle, null, 64, Success)
        Spacer(Modifier.height(12.dp))
        Label("Practice complete", 20, 600)
        Spacer(Modifier.height(8.dp))
        Label("16 of 16 steps · Camera off", 16, 400, Dim, center = true, limit = 2)
    }
    Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
        AlreadyEarned(view)
    }
}

@Composable
private fun RowScope.AgainButton(label: String, icon: Boolean, go: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier.weight(1f)
            .heightIn(min = 52.dp)
            .clip(shape)
            .background(CardBg)
            .border(1.dp, Color(0xFF2C2E30), shape)
            .clickable(role = Role.Button, onClick = go)
            .padding(horizontal = 6.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        if (icon) Glyph(R.drawable.paper_repeat, null, 20, Bright)
        Label(label, 16, 600, Bright, limit = 2, center = true)
    }
}

@Composable
fun ColumnScope.RewardScreens(s: HarborSession, view: RewardView, close: () -> Unit) {
    val result = view.step == RewardStep.RESULT
    val dance = result && view.activity == "Dance"
    if (dance) DanceResult(view, close)
    else
        key(view.step) {
            Box(
                Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    Modifier.widthIn(max = 448.dp)
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 40.dp)
                        .semantics { liveRegion = LiveRegionMode.Polite },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(if (result) 32.dp else 20.dp),
                ) {
                    when (view.step) {
                        RewardStep.RESULT -> Score(view)
                        RewardStep.STREAK -> StreakScreen(view.reward)
                        RewardStep.COINS -> CoinsScreen(view.reward)
                    }
                }
            }
        }
    val done = view.step == RewardStep.COINS || (result && !view.first)
    Rule()
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 16.dp, bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!view.replay && view.step != RewardStep.STREAK && view.activity != "Dance") {
            AgainButton(if (view.activity == "Study") "Study again" else "Sing again", result) {
                if (s.journal.view == view) s.again()
            }
        }
        Pill(if (done) "Done" else "Continue", Modifier.weight(1f).height(52.dp), true) {
            if (s.journal.view == view) {
                if (done) close() else s.journal.advance()
            }
        }
    }
}

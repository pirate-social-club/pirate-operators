package club.pirate.community.listener

import androidx.activity.compose.BackHandler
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
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private const val VERIFY = "Prove you're human"
private const val PALM = "Scan your palm"
private const val DOCUMENT = "Scan your passport or ID"
private const val ALERTS = "Turn on notifications"
val setupSheets = setOf(VERIFY, PALM, DOCUMENT, ALERTS)

private fun age(at: Long): String {
    val minutes = ((System.currentTimeMillis() - at) / 60_000L).coerceAtLeast(0)
    return when {
        minutes < 1 -> "now"
        minutes < 60 -> "${minutes}m"
        minutes < 1440 -> "${minutes / 60}h"
        else -> "${minutes / 1440}d"
    }
}

@Composable
private fun NotificationRow(
    text: String,
    art: Int,
    time: String? = null,
    unread: Boolean = false,
    tint: Color = Ink,
    onOpen: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth()
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(vertical = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(40.dp).background(CardBg, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (art == R.drawable.harbor_coin) HarborCoin(26) else Glyph(art, null, 20, tint)
        }
        if (time == null) {
            Label(text, 16, 500, modifier = Modifier.weight(1f), limit = 3)
            Glyph(R.drawable.paper_caret, null, 16)
        } else {
            Text(
                buildAnnotatedString {
                    append(text)
                    withStyle(
                        SpanStyle(fontWeight = FontWeight.Normal, fontSize = 14.sp, color = Dim)
                    ) {
                        append("\u2002$time")
                    }
                },
                Modifier.weight(1f),
                color = Ink,
                style =
                    TextStyle(
                        fontFamily = interFace,
                        fontSize = 16.sp,
                        lineHeight = 24.sp,
                        fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Medium,
                    ),
            )
            if (unread)
                Box(
                    Modifier.size(10.dp).background(Blue, CircleShape).semantics {
                        contentDescription = "New"
                    }
                )
        }
    }
    Rule()
}

@Composable
fun PreviewNotifications(s: HarborSession) {
    val journal = s.journal
    val seenOnArrival = remember { journal.seen }
    val inbox = s.inboxKeys
    LaunchedEffect(inbox) { journal.read(inbox) }
    Box(
        Modifier.fillMaxWidth().height(64.dp).padding(start = 6.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Disc(R.drawable.paper_menu, "Menu", 44, 24, tint = Ink) { s.show("Menu") }
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 32.dp),
    ) {
        item {
            Label(
                "Notifications",
                24,
                600,
                spacing = -.6f,
                modifier = Modifier.semantics { heading() }.padding(bottom = 8.dp),
            )
            NotificationRow(VERIFY, R.drawable.paper_shield) { s.show(VERIFY) }
            NotificationRow(ALERTS, R.drawable.paper_bell) { s.show(ALERTS) }
            Spacer(Modifier.height(20.dp))
        }
        items(journal.progress.entries.keys.sortedDescending(), key = { it }) { day ->
            val entry = journal.progress.entries.getValue(day)
            val title =
                if (entry.amount > 0) "You earned ${whole(entry.amount)} $ticker"
                else "${entry.activity} completed"
            NotificationRow(
                title,
                R.drawable.harbor_coin,
                age(entry.at),
                "reward:$day" !in seenOnArrival,
            ) {
                journal.open(day)
            }
        }
        if (s.member || s.following)
            item {
                NotificationRow(
                    if (s.member) "You joined Harbor Collective"
                    else "You followed Harbor Collective",
                    R.drawable.paper_check,
                    "now",
                    (if (s.member) "joined" else "following") !in seenOnArrival,
                    Green,
                ) {
                    s.page = -1
                    s.tab = 0
                }
            }
    }
}

@Composable
fun SetupSheet(s: HarborSession, title: String) {
    val close = { s.sheet = "" }
    val nested = title == PALM || title == DOCUMENT
    ListenerSheet(
        onDismissRequest = close,
        containerColor = Night,
        contentColor = Ink,
    ) {
        if (nested) BackHandler { s.show(VERIFY) }
        Column(
            Modifier.fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (title == ALERTS) {
                Column(
                    Modifier.fillMaxWidth().padding(bottom = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Label("Notifications are off", 22, 600)
                    Label(
                        "This offline preview only shows notifications inside the app.",
                        15,
                        400,
                        Dim,
                        limit = 4,
                    )
                }
                Pill("Close", Modifier.fillMaxWidth().height(52.dp), true, close)
            } else {
                Column(
                    Modifier.fillMaxWidth().heightIn(min = 176.dp).padding(bottom = 8.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Glyph(
                        when (title) {
                            PALM -> R.drawable.paper_palm
                            DOCUMENT -> R.drawable.paper_id
                            else -> R.drawable.paper_scan
                        },
                        null,
                        64,
                        Ink,
                    )
                    Spacer(Modifier.height(16.dp))
                    Label(
                        if (title == VERIFY) "Prove you’re human" else title,
                        20,
                        600,
                        center = true,
                        limit = 2,
                    )
                    Spacer(Modifier.height(6.dp))
                    Label(
                        when (title) {
                            PALM ->
                                "In the full app, Very.org checks your palm. This preview can’t start a scan."
                            DOCUMENT ->
                                "In the full app, ZKPassport checks your ID. This preview can’t read documents."
                            else -> "You need this to withdraw, vote or comment."
                        },
                        16,
                        400,
                        Dim,
                        limit = 5,
                        center = true,
                    )
                }
                if (!nested) {
                    Pill(PALM, Modifier.fillMaxWidth().height(52.dp)) { s.show(PALM) }
                    Pill(DOCUMENT, Modifier.fillMaxWidth().height(52.dp)) { s.show(DOCUMENT) }
                } else {
                    Pill("Done", Modifier.fillMaxWidth().height(52.dp), true, close)
                    Pill("Back", Modifier.fillMaxWidth().height(52.dp)) { s.show(VERIFY) }
                }
            }
        }
    }
}

@Composable
fun PreviewWallet(s: HarborSession, back: () -> Unit) {
    val journal = s.journal
    val progress = journal.progress
    val today = journal.today
    val pattern = remember {
        DateTimeFormatter.ofPattern("MMM d", Locale.US).withZone(ZoneId.systemDefault())
    }
    TopLine("Wallet", back)
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 24.dp),
    ) {
        item {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                HarborCoin(80)
                Spacer(Modifier.height(16.dp))
                Label(
                    "${whole(progress.balance)} $ticker",
                    32,
                    600,
                    spacing = -.8f,
                    limit = 2,
                    center = true,
                )
                Spacer(Modifier.height(4.dp))
                Label("Preview coins · No cash value", 14, 400, Dim)
                Spacer(Modifier.height(24.dp))
            }
            Row(
                Modifier.fillMaxWidth()
                    .clip(RoundedCornerShape(16.dp))
                    .background(CardBg)
                    .padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Glyph(R.drawable.paper_flame, null, 32, Gold)
                Column(Modifier.weight(1f)) {
                    Label("${progress.streak(today)} day streak", 18, 600)
                    Label(
                        if (today in progress.entries) "Today’s activity is complete"
                        else "Next reward · ${whole(progress.available(today))} $ticker",
                        14,
                        400,
                        Dim,
                        limit = 2,
                    )
                }
            }
            if (today in progress.entries) {
                Spacer(Modifier.height(12.dp))
                Pill("See today’s reward", Modifier.fillMaxWidth().height(48.dp)) {
                    journal.open(today)
                }
            }
            Spacer(Modifier.height(32.dp))
            Label("Activity", 20, 600)
            if (progress.entries.isEmpty()) {
                Spacer(Modifier.height(12.dp))
                Label(
                    "Finish Study, Karaoke or Dance to see your daily reward here.",
                    16,
                    400,
                    Dim,
                    limit = 3,
                )
            }
        }
        items(progress.entries.keys.sortedDescending(), key = { it }) { day ->
            val entry = progress.entries.getValue(day)
            NotificationRow(
                "${entry.activity}  +${whole(entry.amount)} $ticker",
                R.drawable.harbor_coin,
                if (today == day) "Today" else pattern.format(Instant.ofEpochMilli(entry.at)),
            ) {
                journal.open(day)
            }
        }
    }
}

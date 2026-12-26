package club.pirate.community.listener

import androidx.core.net.toUri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
internal fun AccountBar(pin: Community) {
    val context = LocalContext.current
    val session = remember(pin) { runCatching { MobileSession.get(context, pin) }.getOrNull() }
    if (session == null) {
        Text("Sign-in unavailable.", style = MaterialTheme.typography.bodySmall)
        return
    }
    val state by session.status.collectAsState()
    val member = state.member
    Column(Modifier.fillMaxWidth().padding(bottom = 10.dp)) {
        state.message?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            when {
                state.busy -> LinearProgressIndicator(Modifier.fillMaxWidth())
                state.waiting -> {
                    Text("Waiting for MOSS", Modifier.weight(1f))
                    TextButton(onClick = session::cancel) { Text("Cancel") }
                }
                member != null || state.retry -> {
                    if (member != null) {
                        Column(Modifier.weight(1f)) {
                            Text("Signed in", fontWeight = FontWeight.SemiBold)
                            Text(member.wallet.take(6) + "…" + member.wallet.takeLast(4),
                                style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    TextButton(onClick = session::checkSession) { Text("Check session") }
                    TextButton(onClick = session::logout) { Text("Sign out") }
                }
                else -> OutlinedButton(onClick = {
                    session.begin { url ->
                        runCatching {
                            CustomTabsIntent.Builder().build().launchUrl(context, url.toUri())
                        }.isSuccess
                    }
                }) { Text("Sign in with MOSS") }
            }
        }
    }
}

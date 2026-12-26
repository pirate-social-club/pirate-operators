package club.pirate.community.listener

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.media3.common.util.UnstableApi
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun nativeStudyEnabled(pin: Community?): Boolean =
    BuildConfig.DEBUG && pin?.signIn == true && pin.study

internal sealed interface MobileStudyPhase {
    data object SignInRequired : MobileStudyPhase
    data object Loading : MobileStudyPhase
    data class Active(
        val song: MobileStudySong,
        val lesson: MobileStudyLesson,
        val recordingAttemptId: String? = null,
        val recordingStartedMs: Long = 0L,
        val busy: Boolean = false,
        val checkingAnswer: Boolean = false,
        val lastSubmission: MobileStudyAttempt? = null,
        val feedbackMessage: String? = null,
    ) : MobileStudyPhase
    data class Completed(
        val song: MobileStudySong,
        val lesson: MobileStudyLesson,
        val restarting: Boolean = false,
        val error: String? = null,
    ) : MobileStudyPhase
    data class Closed(val song: MobileStudySong?, val title: String, val detail: String, val canStartNew: Boolean) : MobileStudyPhase
    data class Error(val message: String, val canRetry: Boolean = true) : MobileStudyPhase
}

private fun hasRecordAudioPermission(context: Context): Boolean {
    MobileStudyTestHooks.permissionGranted?.let { return it() }
    return ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED
}

@UnstableApi
@Composable
internal fun NativeStudyScreen(model: ListenerModel, song: Song, onClose: () -> Unit) {
    val api = model.api ?: run { onClose(); return }
    val pin = api.pin
    val context = LocalContext.current
    if (!nativeStudyEnabled(pin) || !context.resources.getBoolean(R.bool.pirate_study_enabled)) {
        onClose()
        return
    }
    val session = remember(pin) { runCatching { MobileSession.get(context, pin) }.getOrNull() }
    if (session == null) {
        onClose()
        return
    }
    val studyApi = remember(pin, session) { MobileStudyApi(pin, session) }
    val recorder = remember(song.id) { createMobileStudyRecorder(context) }
    val accountState by session.status.collectAsState()
    val scope = rememberCoroutineScope()
    var phase by remember(song.id) { mutableStateOf<MobileStudyPhase>(MobileStudyPhase.Loading) }
    var loadedAccountId by remember(song.id) { mutableStateOf<String?>(null) }
    var elapsedSec by remember(song.id) { mutableIntStateOf(0) }
    var browserUrlError by remember(song.id) { mutableStateOf(false) }

    fun cancelRecording() {
        recorder.cancel()
        purgeMobileStudyAudioCache(context)
    }

    fun maskAll() {
        cancelRecording()
        loadedAccountId = null
        phase = MobileStudyPhase.SignInRequired
    }

    fun applyLesson(studySong: MobileStudySong, lesson: MobileStudyLesson, accountId: String, submission: MobileStudyAttempt? = null, feedback: String? = null) {
        val store = session.studyStore()
        when (lesson.status) {
            "active" -> {
                store.save(accountId, song.id, lesson.lessonId, null)
                val currentAttempt = lesson.current?.attempt
                val checking = currentAttempt?.state in setOf("assessing", "uncertain") ||
                    submission?.state in setOf("assessing", "uncertain")
                phase = MobileStudyPhase.Active(
                    song = studySong,
                    lesson = lesson,
                    checkingAnswer = checking,
                    lastSubmission = submission ?: lesson.lastAttempt,
                    feedbackMessage = feedback,
                )
            }
            "completed" -> {
                store.save(accountId, song.id, lesson.lessonId, null)
                phase = MobileStudyPhase.Completed(studySong, lesson)
            }
            else -> {
                store.clearPost(accountId, song.id)
                phase = MobileStudyPhase.Closed(
                    studySong,
                    "This lesson can’t be opened again",
                    "You can’t go on with it, but you can start a new one.",
                    canStartNew = true,
                )
            }
        }
    }

    fun handleStudyError(error: Throwable, studySong: MobileStudySong? = null, accountId: String? = null) {
        when (error) {
            is MobileStudyAccountBlocked -> {
                session.handleStudyAuthorityLoss(error)
                maskAll()
            }
            is MobileStudyAccountChanged -> {
                session.handleStudyAuthorityLoss(error)
                maskAll()
            }
            is MobileStudyAuthLost -> {
                session.handleStudyAuthorityLoss(error)
                maskAll()
            }
            is MobileStudySongGone -> {
                if (accountId != null) session.studyStore().clearPost(accountId, song.id)
                phase = MobileStudyPhase.Closed(null, "This song is no longer here.", "Return to your community songs.", canStartNew = false)
            }
            is MobileStudyInsufficientLines -> {
                phase = MobileStudyPhase.Closed(null, "Study isn’t ready for this song", error.message.orEmpty(), canStartNew = false)
            }
            is MobileStudyClosed -> {
                if (accountId != null) session.studyStore().clearPost(accountId, song.id)
                phase = MobileStudyPhase.Closed(
                    studySong,
                    "This lesson can’t be opened again",
                    "You can’t go on with it, but you can start a new one.",
                    canStartNew = true,
                )
            }
            is MobileStudySpeechRefused -> {
                val cur = phase
                if (cur is MobileStudyPhase.Active) {
                    phase = cur.copy(recordingAttemptId = null, busy = false, feedbackMessage = error.message)
                } else {
                    phase = MobileStudyPhase.Error(error.message ?: "Couldn’t open Study.")
                }
            }
            else -> {
                val cur = phase
                if (cur is MobileStudyPhase.Active) {
                    phase = cur.copy(recordingAttemptId = null, busy = false, feedbackMessage = "Couldn’t connect. Try again.")
                } else {
                    phase = MobileStudyPhase.Error("Couldn’t load Study. Check your connection.")
                }
            }
        }
    }

    fun loadLesson(forceNew: Boolean = false) {
        val member = session.activeMember()
        if (member == null) {
            maskAll()
            return
        }
        val accountId = member.account
        loadedAccountId = accountId
        phase = MobileStudyPhase.Loading
        scope.launch {
            try {
                model.pauseForActivity()
                val (studySong, lesson) = withContext(Dispatchers.IO) {
                    val store = session.studyStore()
                    store.bindAccount(accountId)
                    val resolvedSong = studyApi.song(song.id)
                    val bookmark = if (forceNew) {
                        store.clearPost(accountId, song.id)
                        null
                    } else store.get(accountId, song.id)

                    if (bookmark?.lessonId != null) {
                        val existing = try {
                            studyApi.getLesson(bookmark.lessonId, resolvedSong)
                        } catch (_: MobileStudyLessonNotFound) {
                            store.clearPost(accountId, song.id)
                            null
                        }
                        if (existing != null && (existing.status == "active" || existing.status == "completed")) {
                            return@withContext resolvedSong to existing
                        }
                        if (existing != null) {
                            store.clearPost(accountId, song.id)
                        }
                    }

                    val requestId = bookmark?.startRequestId ?: UUID.randomUUID().toString()
                    store.save(accountId, song.id, null, requestId)
                    val opened = studyApi.startOrResume(requestId, resolvedSong, resume = !forceNew)
                    resolvedSong to opened
                }
                if (session.activeMember()?.account != accountId) {
                    maskAll()
                    return@launch
                }
                applyLesson(studySong, lesson, accountId)
            } catch (error: Throwable) {
                handleStudyError(error, accountId = accountId)
            }
        }
    }

    fun refreshCurrentLesson() {
        val cur = phase as? MobileStudyPhase.Active ?: return
        val member = session.activeMember() ?: run { maskAll(); return }
        val accountId = member.account
        phase = cur.copy(busy = true, feedbackMessage = null)
        scope.launch {
            try {
                val refreshed = withContext(Dispatchers.IO) {
                    studyApi.getLesson(cur.lesson.lessonId, cur.song)
                }
                if (session.activeMember()?.account != accountId) {
                    maskAll()
                    return@launch
                }
                applyLesson(cur.song, refreshed, accountId)
            } catch (error: Throwable) {
                handleStudyError(error, cur.song, accountId)
            }
        }
    }

    fun beginCapture() {
        val cur = phase as? MobileStudyPhase.Active ?: return
        if (cur.busy || cur.recordingAttemptId != null || cur.checkingAnswer) return
        val currentLine = cur.lesson.current ?: return
        val member = session.activeMember() ?: run { maskAll(); return }
        val accountId = member.account
        model.pauseForActivity()
        phase = cur.copy(busy = true, feedbackMessage = null)
        scope.launch {
            try {
                val (attempt, updatedLesson) = withContext(Dispatchers.IO) {
                    studyApi.openAttempt(
                        cur.lesson.lessonId,
                        currentLine.presentationNumber,
                        currentLine.takeNumber,
                        cur.song,
                    )
                }
                if (session.activeMember()?.account != accountId) {
                    maskAll()
                    return@launch
                }
                val startClock = MobileStudyTestHooks.clockMs?.invoke() ?: SystemClock.elapsedRealtime()
                try {
                    recorder.start { reason ->
                        scope.launch {
                            val latest = phase as? MobileStudyPhase.Active ?: return@launch
                            phase = latest.copy(recordingAttemptId = null, busy = false, feedbackMessage = reason)
                        }
                    }
                } catch (recError: MobileStudyRecordingError) {
                    phase = cur.copy(lesson = updatedLesson, recordingAttemptId = null, busy = false, feedbackMessage = recError.message)
                    return@launch
                }
                elapsedSec = 0
                phase = cur.copy(
                    lesson = updatedLesson,
                    recordingAttemptId = attempt.attemptId,
                    recordingStartedMs = startClock,
                    busy = false,
                    feedbackMessage = null,
                )
            } catch (error: Throwable) {
                handleStudyError(error, cur.song, accountId)
            }
        }
    }

    fun stopAndSubmitCapture() {
        val cur = phase as? MobileStudyPhase.Active ?: return
        val attemptId = cur.recordingAttemptId ?: return
        val member = session.activeMember() ?: run { maskAll(); return }
        val accountId = member.account
        val capture = try {
            recorder.stop()
        } catch (recError: MobileStudyRecordingError) {
            phase = cur.copy(recordingAttemptId = null, busy = false, feedbackMessage = recError.message)
            return
        }
        phase = cur.copy(recordingAttemptId = null, busy = true, feedbackMessage = null)
        scope.launch {
            try {
                val submitted = withContext(Dispatchers.IO) {
                    studyApi.submitAudio(cur.lesson.lessonId, attemptId, capture, cur.song)
                }
                if (session.activeMember()?.account != accountId) {
                    maskAll()
                    return@launch
                }
                val fb = when (submitted.attempt.state) {
                    "unavailable" -> mobileStudySpeechMessage(submitted.attempt.failure ?: "speech_unavailable")
                    else -> null
                }
                applyLesson(cur.song, submitted.lesson, accountId, submitted.attempt, fb)
            } catch (_: MobileStudyUncertainSubmit) {
                // Never blindly retry PUT .../audio. Recheck server lesson state first.
                try {
                    val refreshed = withContext(Dispatchers.IO) {
                        studyApi.getLesson(cur.lesson.lessonId, cur.song)
                    }
                    if (session.activeMember()?.account != accountId) {
                        maskAll()
                        return@launch
                    }
                    applyLesson(cur.song, refreshed, accountId, feedback = "Couldn’t confirm upload. Checked lesson state.")
                } catch (recheckError: Throwable) {
                    handleStudyError(recheckError, cur.song, accountId)
                }
            } catch (error: Throwable) {
                handleStudyError(error, cur.song, accountId)
            }
        }
    }

    fun abandonAndRestart(startFresh: Boolean) {
        val member = session.activeMember() ?: run { maskAll(); return }
        val accountId = member.account
        cancelRecording()
        val cur = phase
        val activeLesson = (cur as? MobileStudyPhase.Active)?.lesson
        val activeSong = (cur as? MobileStudyPhase.Active)?.song ?: (cur as? MobileStudyPhase.Completed)?.song
        if (activeLesson != null && activeSong != null) {
            phase = MobileStudyPhase.Loading
            scope.launch {
                try {
                    withContext(Dispatchers.IO) {
                        runCatching { studyApi.abandon(activeLesson.lessonId, activeSong) }
                        session.studyStore().clearPost(accountId, song.id)
                    }
                    if (startFresh) loadLesson(forceNew = true) else onClose()
                } catch (error: Throwable) {
                    handleStudyError(error, activeSong, accountId)
                }
            }
        } else {
            session.studyStore().clearPost(accountId, song.id)
            if (startFresh) loadLesson(forceNew = true) else onClose()
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            beginCapture()
        } else {
            val cur = phase as? MobileStudyPhase.Active ?: return@rememberLauncherForActivityResult
            phase = cur.copy(feedbackMessage = "Microphone permission is required to record.")
        }
    }

    // Pause song playback when entering Study and purge stale temp audio files on enter/leave.
    DisposableEffect(song.id) {
        model.pauseForActivity()
        purgeMobileStudyAudioCache(context)
        onDispose {
            cancelRecording()
        }
    }

    // Abort capture immediately on ON_PAUSE or ON_STOP.
    val hostActivity = LocalActivity.current as? ComponentActivity
    DisposableEffect(hostActivity, song.id) {
        val observer = LifecycleEventObserver { _, event ->
            if ((event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) && recorder.isRecording()) {
                cancelRecording()
                val cur = phase as? MobileStudyPhase.Active
                if (cur != null && cur.recordingAttemptId != null) {
                    phase = cur.copy(
                        recordingAttemptId = null,
                        busy = false,
                        feedbackMessage = "Recording stopped because you left Study. Record again.",
                    )
                }
            }
        }
        hostActivity?.lifecycle?.addObserver(observer)
        onDispose { hostActivity?.lifecycle?.removeObserver(observer) }
    }

    // React immediately to authority loss, account switch, or sign-in completion.
    LaunchedEffect(accountState.member?.account, accountState.busy, song.id) {
        val member = accountState.member
        when {
            member == null && !accountState.busy -> maskAll()
            member != null && loadedAccountId != member.account -> loadLesson(forceNew = false)
        }
    }

    // Monotonic elapsed-time display while recording.
    val recordingActive = (phase as? MobileStudyPhase.Active)?.recordingAttemptId != null
    val recordingStart = (phase as? MobileStudyPhase.Active)?.recordingStartedMs ?: 0L
    LaunchedEffect(recordingActive, recordingStart) {
        if (!recordingActive) {
            elapsedSec = 0
            return@LaunchedEffect
        }
        while (true) {
            val now = MobileStudyTestHooks.clockMs?.invoke() ?: SystemClock.elapsedRealtime()
            elapsedSec = ((now - recordingStart).coerceAtLeast(0L) / 1000L).toInt()
            delay(250)
        }
    }

    val leaveStudy: () -> Unit = {
        cancelRecording()
        onClose()
    }
    BackHandler(onBack = leaveStudy)

    val colors = MaterialTheme.colorScheme
    val progress = when (val p = phase) {
        is MobileStudyPhase.Active -> p.lesson.progress.resolved.toFloat() / p.lesson.progress.total.coerceAtLeast(1)
        is MobileStudyPhase.Completed -> 1f
        else -> 0f
    }
    val animatedProgress by animateFloatAsState(progress.coerceIn(0f, 1f), label = "Study progress")

    Column(Modifier.fillMaxSize().background(colors.background)) {
        // Header mirroring the visual design (close button + progress bar).
        Row(
            Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ListenerAction(R.drawable.paper_close, "Close Study", onClick = leaveStudy)
            Box(
                Modifier.weight(1f).height(6.dp).clip(CircleShape).background(colors.surfaceVariant)
                    .semantics { progressBarRangeInfo = ProgressBarRangeInfo(animatedProgress, 0f..1f) }
            ) {
                Box(Modifier.fillMaxHeight().fillMaxWidth(animatedProgress).background(colors.primary, CircleShape))
            }
        }
        HorizontalDivider(color = colors.surfaceVariant)

        when (val current = phase) {
            MobileStudyPhase.SignInRequired -> {
                Column(
                    Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()).padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    ListenerText("Private Study", size = 24, weight = FontWeight.SemiBold)
                    ListenerText(
                        song.title,
                        size = 16,
                        weight = FontWeight.Medium,
                        color = colors.onSurfaceVariant,
                        lines = 2,
                    )
                    ListenerText(
                        "Sign in with MOSS to practice spoken lines privately in this app. This does not create a web session, publish public results, or authorize spending.",
                        size = 14,
                        color = colors.onSurfaceVariant,
                        lines = 6,
                    )
                    accountState.message?.let { msg ->
                        ListenerText(msg, size = 14, color = colors.error, lines = 4)
                    }
                    if (accountState.busy) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    } else if (accountState.waiting) {
                        ListenerText("Waiting for MOSS confirmation…", size = 15, weight = FontWeight.Medium)
                        OutlinedButton(onClick = session::cancel) { ListenerText("Cancel sign-in") }
                    } else {
                        Button(
                            onClick = {
                                session.begin { url ->
                                    runCatching {
                                        CustomTabsIntent.Builder().build().launchUrl(context, url.toUri())
                                    }.isSuccess
                                }
                            },
                            modifier = Modifier.fillMaxWidth().height(52.dp),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            ListenerText("Sign in with MOSS", weight = FontWeight.SemiBold, color = colors.onPrimary)
                        }
                    }
                    OutlinedButton(
                        onClick = {
                            val url = "${pin.origin}/?study=${song.id}"
                            try {
                                context.startActivity(
                                    Intent(Intent.ACTION_VIEW, Uri.parse(url))
                                        .addCategory(Intent.CATEGORY_BROWSABLE)
                                )
                                leaveStudy()
                            } catch (_: ActivityNotFoundException) {
                                browserUrlError = true
                            } catch (_: SecurityException) {
                                browserUrlError = true
                            }
                        },
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        ListenerText("Continue in browser", weight = FontWeight.Medium)
                    }
                    if (browserUrlError) {
                        ListenerText("Couldn’t open the link. Check your browser settings.", size = 13, lines = 3)
                    }
                }
            }

            MobileStudyPhase.Loading -> {
                Column(
                    Modifier.fillMaxWidth().weight(1f).padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    ListenerText("Loading Study", size = 20, weight = FontWeight.SemiBold)
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            }

            is MobileStudyPhase.Active -> {
                val prompt = current.lesson.current
                Column(
                    Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        ListenerText(
                            "${current.lesson.progress.resolved} / ${current.lesson.progress.total} lines",
                            Modifier.weight(1f),
                            size = 14,
                            weight = FontWeight.Medium,
                            color = colors.onSurfaceVariant,
                        )
                        if (prompt != null) {
                            ListenerText(
                                prompt.line.language.uppercase(),
                                size = 12,
                                weight = FontWeight.SemiBold,
                                color = colors.onSurfaceVariant,
                            )
                        }
                    }
                    if (prompt != null) {
                        ListenerText("Say this line out loud", size = 14, color = colors.onSurfaceVariant)
                        Box(
                            Modifier.fillMaxWidth()
                                .clip(RoundedCornerShape(16.dp))
                                .background(colors.surface)
                                .border(1.dp, colors.surfaceVariant, RoundedCornerShape(16.dp))
                                .padding(20.dp)
                        ) {
                            ListenerText(prompt.line.text, size = 22, weight = FontWeight.SemiBold, lines = 8)
                        }
                        if (prompt.takeNumber > 1) {
                            ListenerText(
                                "Take ${prompt.takeNumber} — try saying this line again.",
                                size = 14,
                                color = colors.onSurfaceVariant,
                                lines = 2,
                            )
                        }
                    }

                    if (current.checkingAnswer) {
                        Column(
                            Modifier.fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(colors.surface)
                                .padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            ListenerText("Your answer is being checked", size = 16, weight = FontWeight.SemiBold)
                            ListenerText("Wait a moment, then check again.", size = 14, color = colors.onSurfaceVariant, lines = 3)
                            OutlinedButton(
                                onClick = { refreshCurrentLesson() },
                                enabled = !current.busy,
                            ) {
                                ListenerText("Check again", weight = FontWeight.SemiBold)
                            }
                        }
                    }

                    current.lastSubmission?.grade?.let { grade ->
                        val label = when {
                            grade.rerecordReason != null -> "Couldn’t hear that clearly — record again."
                            grade.correct -> "Correct"
                            else -> "Not quite — try again"
                        }
                        val tint = if (grade.correct && grade.rerecordReason == null) colors.primary else colors.onSurface
                        Column(
                            Modifier.fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(colors.surface)
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            ListenerText(label, size = 16, weight = FontWeight.SemiBold, color = tint, lines = 2)
                            grade.heardTranscript?.takeIf { it.isNotBlank() }?.let { heard ->
                                ListenerText("Heard: $heard", size = 14, color = colors.onSurfaceVariant, lines = 4)
                            }
                        }
                    }

                    current.feedbackMessage?.let { msg ->
                        ListenerText(msg, size = 14, color = colors.error, lines = 4)
                    }

                    if (current.recordingAttemptId != null) {
                        ListenerText(
                            "Recording… ${elapsedSec}s",
                            size = 15,
                            weight = FontWeight.SemiBold,
                            color = colors.primary,
                        )
                    }

                    if (current.busy) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    }

                    Spacer(Modifier.height(8.dp))
                    TextButton(
                        onClick = { abandonAndRestart(startFresh = true) },
                        enabled = !current.busy && current.recordingAttemptId == null,
                    ) {
                        ListenerText("Abandon and start over", size = 14, color = colors.onSurfaceVariant)
                    }
                }

                HorizontalDivider(color = colors.surfaceVariant)
                Row(
                    Modifier.fillMaxWidth().padding(16.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (current.recordingAttemptId != null) {
                        OutlinedButton(
                            onClick = {
                                cancelRecording()
                                phase = current.copy(recordingAttemptId = null, feedbackMessage = "Recording cancelled.")
                            },
                            modifier = Modifier.height(52.dp),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            ListenerText("Cancel", weight = FontWeight.Medium)
                        }
                        Button(
                            onClick = { stopAndSubmitCapture() },
                            modifier = Modifier.weight(1f).height(52.dp),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            ListenerText("Stop and check", weight = FontWeight.SemiBold, color = colors.onPrimary)
                        }
                    } else {
                        Button(
                            onClick = {
                                if (hasRecordAudioPermission(context)) {
                                    beginCapture()
                                } else {
                                    permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                }
                            },
                            enabled = !current.busy && !current.checkingAnswer && prompt != null,
                            modifier = Modifier.fillMaxWidth().height(52.dp),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            ListenerText("Record", weight = FontWeight.SemiBold, color = colors.onPrimary)
                        }
                    }
                }
            }

            is MobileStudyPhase.Completed -> {
                val p = current.lesson.progress
                val accuracyPercent = if (p.firstPassGraded > 0) {
                    (p.firstPassCorrect * 100) / p.firstPassGraded
                } else 0
                Column(
                    Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()).padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    ListenerText("Lesson complete", size = 26, weight = FontWeight.SemiBold)
                    ListenerText(song.title, size = 16, color = colors.onSurfaceVariant, lines = 2)
                    Column(
                        Modifier.fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(colors.surface)
                            .border(1.dp, colors.surfaceVariant, RoundedCornerShape(16.dp))
                            .padding(20.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ListenerText("Lines completed: ${p.resolved} / ${p.total}", size = 16, weight = FontWeight.Medium)
                        ListenerText(
                            "First-try accuracy: ${p.firstPassCorrect} / ${p.firstPassGraded} ($accuracyPercent%)",
                            size = 16,
                            weight = FontWeight.Medium,
                        )
                    }
                    current.error?.let { err ->
                        ListenerText(err, size = 14, color = colors.error, lines = 3)
                    }
                    if (current.restarting) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    }
                }
                HorizontalDivider(color = colors.surfaceVariant)
                Row(
                    Modifier.fillMaxWidth().padding(16.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = { abandonAndRestart(startFresh = true) },
                        enabled = !current.restarting,
                        modifier = Modifier.weight(1f).height(52.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        ListenerText("Study again", weight = FontWeight.SemiBold)
                    }
                    Button(
                        onClick = leaveStudy,
                        modifier = Modifier.weight(1f).height(52.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        ListenerText("Continue", weight = FontWeight.SemiBold, color = colors.onPrimary)
                    }
                }
            }

            is MobileStudyPhase.Closed -> {
                Column(
                    Modifier.fillMaxWidth().weight(1f).padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    ListenerText(current.title, size = 22, weight = FontWeight.SemiBold, lines = 3)
                    ListenerText(current.detail, size = 15, color = colors.onSurfaceVariant, lines = 5)
                    Spacer(Modifier.height(8.dp))
                    if (current.canStartNew) {
                        Button(
                            onClick = { loadLesson(forceNew = true) },
                            modifier = Modifier.fillMaxWidth().height(52.dp),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            ListenerText("New lesson", weight = FontWeight.SemiBold, color = colors.onPrimary)
                        }
                    }
                    OutlinedButton(
                        onClick = leaveStudy,
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        ListenerText("Go Home", weight = FontWeight.Medium)
                    }
                }
            }

            is MobileStudyPhase.Error -> {
                Column(
                    Modifier.fillMaxWidth().weight(1f).padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    ListenerText("Couldn’t open Study", size = 22, weight = FontWeight.SemiBold)
                    ListenerText(current.message, size = 15, color = colors.onSurfaceVariant, lines = 5)
                    if (current.canRetry) {
                        Button(
                            onClick = { loadLesson(forceNew = false) },
                            modifier = Modifier.fillMaxWidth().height(52.dp),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            ListenerText("Retry", weight = FontWeight.SemiBold, color = colors.onPrimary)
                        }
                    }
                    OutlinedButton(
                        onClick = leaveStudy,
                        modifier = Modifier.fillMaxWidth().height(48.dp),
                        shape = RoundedCornerShape(12.dp),
                    ) {
                        ListenerText("Back", weight = FontWeight.Medium)
                    }
                }
            }
        }
    }
}

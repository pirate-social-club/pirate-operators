package club.pirate.community.listener

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import java.io.File

internal data class MobileStudyAudioCapture(
    val bytes: ByteArray,
    val contentType: String,
    val durationMs: Int,
)

internal class MobileStudyRecordingError(message: String) : Exception(message)

internal interface MobileStudyRecorder {
    fun start(onInterrupted: (String) -> Unit)
    fun stop(): MobileStudyAudioCapture
    fun cancel()
    fun isRecording(): Boolean
}

internal fun mobileStudyAudioCacheDir(context: Context): File =
    File(context.cacheDir, "pirate-study-audio")

internal fun purgeMobileStudyAudioCache(context: Context) {
    val dir = mobileStudyAudioCacheDir(context)
    dir.listFiles()?.forEach { runCatching { it.delete() } }
}

internal fun createMobileStudyRecorder(context: Context): MobileStudyRecorder =
    MobileStudyTestHooks.recorderFactory?.invoke(context) ?: AndroidStudyAudioRecorder(context.applicationContext)

// Records AAC-LC inside an MP4 container (audio/mp4) into an app-private cache temp file,
// enforces monotonic duration and 512 KiB size bounds, aborts on audio-focus loss or
// lifecycle pause/stop, and deletes the temporary file immediately in finally.
internal class AndroidStudyAudioRecorder(private val context: Context) : MobileStudyRecorder {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private var recorder: MediaRecorder? = null
    private var outputFile: File? = null
    private var startedElapsedMs: Long = 0L
    private var focusRequest: AudioFocusRequest? = null
    private var interruptedReason: String? = null
    private var interruptCallback: ((String) -> Unit)? = null
    private var active = false

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (change == AudioManager.AUDIOFOCUS_LOSS ||
            change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
            change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
        ) {
            interrupt("Recording stopped because audio focus was interrupted. Record again.")
        }
    }

    private fun monotonicNow(): Long = MobileStudyTestHooks.clockMs?.invoke() ?: SystemClock.elapsedRealtime()

    private fun interrupt(reason: String) {
        val notify: ((String) -> Unit)?
        synchronized(this) {
            if (!active) return
            interruptedReason = reason
            notify = interruptCallback
            interruptCallback = null
            releaseInternal(deleteFile = true)
        }
        notify?.invoke(reason)
    }

    private fun buildRecorder(file: File, source: Int): MediaRecorder {
        @Suppress("DEPRECATION")
        val mr = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else MediaRecorder()
        try {
            mr.setAudioSource(source)
            mr.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            mr.setAudioChannels(1)
            mr.setAudioSamplingRate(16_000)
            mr.setAudioEncodingBitRate(32_000)
            mr.setMaxDuration(STUDY_MAX_RECORDING_MS)
            mr.setMaxFileSize(STUDY_MAX_AUDIO_BYTES.toLong())
            mr.setOutputFile(file.absolutePath)
            mr.setOnInfoListener { _, what, _ ->
                if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ||
                    what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED
                ) {
                    interrupt("Record a shorter answer.")
                }
            }
            mr.setOnErrorListener { _, _, _ ->
                interrupt("Recording stopped unexpectedly. Record again.")
            }
            mr.prepare()
            return mr
        } catch (error: Exception) {
            runCatching { mr.release() }
            throw error
        }
    }

    @Synchronized
    override fun start(onInterrupted: (String) -> Unit) {
        if (active) cancel()
        interruptedReason = null
        interruptCallback = onInterrupted
        purgeMobileStudyAudioCache(context)
        val dir = mobileStudyAudioCacheDir(context).apply { mkdirs() }
        val temp = File.createTempFile("study-", ".m4a", dir)
        outputFile = temp

        val focusReq = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            .setOnAudioFocusChangeListener(focusListener)
            .build()
        focusRequest = focusReq
        audioManager?.requestAudioFocus(focusReq)

        val mr = try {
            buildRecorder(temp, MediaRecorder.AudioSource.VOICE_RECOGNITION)
        } catch (_: Exception) {
            try {
                buildRecorder(temp, MediaRecorder.AudioSource.MIC)
            } catch (fallbackError: Exception) {
                releaseInternal(deleteFile = true)
                throw MobileStudyRecordingError("Couldn’t use the microphone. Try again.")
            }
        }
        try {
            mr.start()
            recorder = mr
            startedElapsedMs = monotonicNow()
            active = true
        } catch (_: Exception) {
            runCatching { mr.release() }
            releaseInternal(deleteFile = true)
            throw MobileStudyRecordingError("Couldn’t start recording. Try again.")
        }
    }

    @Synchronized
    override fun stop(): MobileStudyAudioCapture {
        val priorInterrupt = interruptedReason
        interruptedReason = null
        interruptCallback = null
        if (priorInterrupt != null) {
            releaseInternal(deleteFile = true)
            throw MobileStudyRecordingError(priorInterrupt)
        }
        val mr = recorder
        val file = outputFile
        if (!active || mr == null || file == null) {
            releaseInternal(deleteFile = true)
            throw MobileStudyRecordingError("No recording is active.")
        }
        val elapsedMs = (monotonicNow() - startedElapsedMs).coerceAtLeast(0L)
        active = false
        recorder = null
        outputFile = null
        try {
            try {
                mr.stop()
            } catch (_: RuntimeException) {
                throw MobileStudyRecordingError(
                    if (elapsedMs < STUDY_MIN_RECORDING_MS) "Record at least one second."
                    else "The recording stopped. Record again."
                )
            } finally {
                runCatching { mr.release() }
                abandonFocus()
            }
            if (elapsedMs < STUDY_MIN_RECORDING_MS) {
                throw MobileStudyRecordingError("Record at least one second.")
            }
            if (elapsedMs > STUDY_MAX_RECORDING_MS) {
                throw MobileStudyRecordingError("Record a shorter answer.")
            }
            if (!file.isFile || file.length() <= 12L || file.length() > STUDY_MAX_AUDIO_BYTES) {
                throw MobileStudyRecordingError(
                    if (file.length() > STUDY_MAX_AUDIO_BYTES) "Record a shorter answer."
                    else "Couldn’t capture audio. Record again."
                )
            }
            val bytes = file.readBytes()
            return MobileStudyAudioCapture(bytes, "audio/mp4", elapsedMs.toInt())
        } finally {
            runCatching { file.delete() }
        }
    }

    @Synchronized
    override fun cancel() {
        interruptedReason = null
        interruptCallback = null
        releaseInternal(deleteFile = true)
    }

    @Synchronized
    override fun isRecording(): Boolean = active

    private fun abandonFocus() {
        focusRequest?.let { req -> runCatching { audioManager?.abandonAudioFocusRequest(req) } }
        focusRequest = null
    }

    private fun releaseInternal(deleteFile: Boolean) {
        active = false
        val mr = recorder
        recorder = null
        if (mr != null) {
            runCatching { mr.stop() }
            runCatching { mr.release() }
        }
        abandonFocus()
        val file = outputFile
        outputFile = null
        if (deleteFile && file != null) {
            runCatching { file.delete() }
        }
    }
}

package club.pirate.community.listener

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Process
import androidx.media3.common.*
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy.LoadErrorInfo
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommands
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow

internal fun Context.bundledCommunity(): Community {
    val config = assets.open("community-app-config.json").bufferedReader().use { it.readText() }
    return Community.bundled(config, BuildConfig.APPLICATION_ID, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE)
}

// Selection is process-local. Only the verified library can supply a Song. Session
// controllers have transport controls and cannot supply a URI or replace the queue.
internal object Playback {
    val selected = MutableStateFlow<Song?>(null)
    data class Failure(val id: String, val withdrawn: Boolean)
    val failures = MutableSharedFlow<Failure>(extraBufferCapacity = 1)
}

private fun Throwable.httpStatus() =
    generateSequence(this) { it.cause }.filterIsInstance<HttpFailure>().firstOrNull()?.status

@UnstableApi
private class SongErrorPolicy : DefaultLoadErrorHandlingPolicy() {
    override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorInfo): Long {
        val status = loadErrorInfo.exception.httpStatus()
        if (status != null && status in 300..499) return C.TIME_UNSET
        return super.getRetryDelayMsFor(loadErrorInfo)
    }
}

@UnstableApi
class PlaybackService : MediaSessionService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var player: ExoPlayer
    private lateinit var session: MediaSession
    private val pin by lazy { bundledCommunity() }
    // A view model can cancel its own requests without interrupting this stream.
    private val audioClient by lazy { listenerHttp(pin) }

    override fun onCreate() {
        super.onCreate()
        setForegroundServiceTimeoutMs(0)
        setListener(object : Listener {
            override fun onForegroundServiceStartNotAllowedException() = finishSong(failed = true)
        })
        player = ExoPlayer.Builder(this).setWakeMode(C.WAKE_MODE_LOCAL).build().apply {
            setAudioAttributes(AudioAttributes.DEFAULT, true)
            setHandleAudioBecomingNoisy(true)
            addListener(object : Player.Listener {
                override fun onPlayerError(error: PlaybackException) {
                    finishSong(failed = true, withdrawn = error.httpStatus() in setOf(403, 404, 410))
                }

                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_ENDED || state == Player.STATE_IDLE) finishSong()
                }
            })
        }
        val launch = Intent.makeMainActivity(ComponentName(this, MainActivity::class.java))
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val activity = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE)
        session = MediaSession.Builder(this, transport())
            .setSessionActivity(activity)
            .setCallback(TransportOnly())
            .build()
        scope.launch {
            Playback.selected.collect { song ->
                if (song != null) {
                    startSong(song)
                } else if (player.mediaItemCount != 0) {
                    player.stop()
                    player.clearMediaItems()
                    stopSelf()
                }
            }
        }
    }

    // A system Play after a pause can arrive with no visible activity. Promote the
    // existing notification before ExoPlayer requests audio focus on Android 15+.
    private fun transport() = object : ForwardingPlayer(player) {
        override fun play() {
            if (Playback.selected.value == null) return
            if (!playWhenReady) {
                try {
                    onUpdateNotification(session, true)
                } catch (_: IllegalStateException) {
                    finishSong(failed = true)
                    return
                }
            }
            super.play()
            if (!playWhenReady) finishSong(failed = true)
        }
    }

    private fun startSong(song: Song) {
        val url = try {
            ListenerWire(pin).audio(song.id, song.audio)
        } catch (_: InvalidResponse) {
            Playback.selected.value = null
            Playback.failures.tryEmit(Playback.Failure(song.id, true))
            return
        }
        val metadata = MediaMetadata.Builder().setTitle(song.title).setArtist(song.artist).build()
        val item = MediaItem.Builder().setMediaId(song.id).setUri(url).setMediaMetadata(metadata).build()
        val source = ProgressiveMediaSource.Factory(OkHttpDataSource.Factory(audioHttp(audioClient, song)))
            .setLoadErrorHandlingPolicy(SongErrorPolicy())
            .createMediaSource(item)
        player.setMediaSource(source)
        player.prepare()
        player.play()
        if (!player.playWhenReady) finishSong(failed = true)
    }

    private fun finishSong(failed: Boolean = false, withdrawn: Boolean = false) {
        val id = player.currentMediaItem?.mediaId ?: return
        if (Playback.selected.value?.id != id) return
        Playback.selected.value = null
        if (failed) Playback.failures.tryEmit(Playback.Failure(id, withdrawn))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        return START_NOT_STICKY
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo) = session

    private class TransportOnly : MediaSession.Callback {
        override fun onConnect(
            session: MediaSession, controller: MediaSession.ControllerInfo
        ): MediaSession.ConnectionResult {
            if (controller.uid != Process.myUid() && !controller.isTrusted &&
                !session.isMediaNotificationController(controller)) return MediaSession.ConnectionResult.reject()
            val commands = Player.Commands.Builder().addAll(
                Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_TIMELINE,
                Player.COMMAND_GET_METADATA, Player.COMMAND_GET_AUDIO_ATTRIBUTES,
                Player.COMMAND_PLAY_PAUSE, Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
                Player.COMMAND_STOP, Player.COMMAND_RELEASE
            ).build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(SessionCommands.EMPTY)
                .setAvailablePlayerCommands(commands)
                .build()
        }
    }

    override fun onDestroy() {
        scope.cancel()
        Playback.selected.value = null
        clearListener()
        session.release()
        player.release()
        super.onDestroy()
    }
}

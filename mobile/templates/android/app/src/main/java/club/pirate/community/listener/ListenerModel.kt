package club.pirate.community.listener

import android.app.Application
import android.content.ComponentName
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.media3.common.*
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import java.io.IOException
import java.util.concurrent.ExecutionException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

enum class Action { OPEN, REFRESH, MORE, DETAIL, SAVED }

data class Notice(val message: String, val retry: Action? = null, val id: String? = null)

@UnstableApi
class ListenerModel(app: Application) : AndroidViewModel(app) {
    val api = runCatching { PublicApi(app.bundledCommunity()) }.getOrNull()

    internal var artwork by mutableStateOf(ArtworkStore())
        private set
    private val saves = api?.let { SavedSongs(app, it.pin) }
    var savedIds by mutableStateOf(saves?.read().orEmpty())
        private set
    var verified by mutableStateOf(false)
        private set

    fun toggleSaved(id: String) {
        if (verified && library.songs.any { it.id == id }) setSaved(id, id !in savedIds)
    }

    private fun setSaved(id: String, saved: Boolean) {
        savedIds = saves?.set(id, saved).orEmpty()
    }

    fun loadSaved() {
        savedIds = saves?.read().orEmpty()
        if (verified && savedIds.any { id -> library.songs.none { it.id == id } }) load(Action.SAVED)
    }

    var library by mutableStateOf(Library())
        private set
    var busy by mutableStateOf(false)
        private set
    var notice by mutableStateOf<Notice?>(null)
        private set
    var audible by mutableStateOf(false)
        private set
    var buffering by mutableStateOf(false)
        private set
    private var authors: Job? = null
    private var generation = 0L
    private var pendingLink: String? = null
    private var started = false

    private var connection: ListenableFuture<MediaController>? = null
    private var controller by mutableStateOf<MediaController?>(null)
    val connected get() = controller?.isConnected == true

    init {
        // Continue observing withdrawals and playback failures even while the UI is stopped.
        viewModelScope.launch {
            Playback.selected.collect { song ->
                library = library.copy(playing = song?.id)
            }
        }
        viewModelScope.launch {
            Playback.failures.collect { failure ->
                if (failure.withdrawn) {
                    setSaved(failure.id, false)
                    library = library.withdraw(failure.id)
                    notice = Notice("This song is no longer available.")
                } else {
                    notice = Notice("Playback stopped. Tap play to try again.")
                }
            }
        }
    }

    private val events = object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
            if (controller === player) update(player)
        }
    }

    private fun update(player: Player?) {
        buffering = player?.playbackState == Player.STATE_BUFFERING
        audible = player != null && player.playWhenReady && (buffering || player.playbackState == Player.STATE_READY)
    }

    fun connect() {
        if (api == null || connection != null) return
        val app = getApplication<Application>()
        val token = SessionToken(app, ComponentName(app, PlaybackService::class.java))
        val future = MediaController.Builder(app, token)
            .setListener(object : MediaController.Listener {
                override fun onDisconnected(controller: MediaController) {
                    if (this@ListenerModel.controller === controller) {
                        disconnect()
                        notice = Notice("Playback disconnected. Reopen the app to reconnect.")
                    }
                }
            }).buildAsync()
        connection = future
        future.addListener({
            if (connection === future) {
                try {
                    val player = future.get()
                    controller = player
                    player.addListener(events)
                    update(player)
                } catch (_: ExecutionException) {
                    disconnect()
                    notice = Notice("Playback is unavailable. Reopen the app to reconnect.")
                }
            }
        }, ContextCompat.getMainExecutor(app))
    }

    fun disconnect() {
        controller?.removeListener(events)
        controller = null
        update(null)
        val pending = connection ?: return
        connection = null
        MediaController.releaseFuture(pending)
    }

    fun start(link: String?) {
        if (started) return
        started = true
        pendingLink = link?.let { api?.linkedId(it) }
        if (api == null) notice = Notice("This app’s community settings are invalid.")
        else load(Action.OPEN)
    }

    fun load(action: Action, songId: String? = null) {
        val service = api ?: return
        if (busy || (action == Action.DETAIL && songId == null)) return
        if (!verified && action != Action.OPEN) return
        if (action == Action.OPEN || action == Action.REFRESH) {
            generation++
            artwork = ArtworkStore()
            authors?.cancel()
        }
        val current = generation
        val previous = library
        val bookmarks = if (action == Action.SAVED) {
            (savedIds - previous.songs.map { it.id }.toSet()).take(8)
        } else emptyList()
        busy = true
        notice = null
        viewModelScope.launch {
            try {
                val loaded = when (action) {
                    Action.OPEN -> {
                        val page = service.open()
                        // A new activity can reconnect to a song from an older page.
                        val active = Playback.selected.value?.id
                        if (active != null && page.songs.none { it.id == active }) {
                            service.detail(page, active).copy(detail = null)
                        } else page
                    }
                    Action.REFRESH -> service.refresh(previous)
                    Action.MORE -> service.more(previous)
                    Action.SAVED -> service.restore(previous, bookmarks)
                    Action.DETAIL -> service.detail(previous, requireNotNull(songId))
                }
                // Playback may change or a source may disappear while a page loads.
                val removed = previous.songs.map { it.id }.toSet() - library.songs.map { it.id }.toSet()
                val songs = loaded.songs.filterNot { it.id in removed }
                val active = library.playing?.takeIf { id -> songs.any { it.id == id } }
                if (active == null && library.playing != null) stopPlaying()
                library = loaded.copy(
                    songs = songs, playing = active,
                    detail = loaded.detail?.takeUnless { it in removed },
                    names = if (action == Action.REFRESH) emptyMap() else library.names
                )
                verified = true
                bookmarks.filter { id -> songs.none { it.id == id } }.forEach { setSaved(it, false) }
                if (action == Action.DETAIL && library.detail == null) {
                    setSaved(requireNotNull(songId), false)
                    notice = Notice("This song is no longer available.")
                }
                authors?.cancel()
                authors = viewModelScope.launch {
                    val names = service.names(library)
                    if (current == generation) library = library.copy(names = library.names + names)
                }
            } catch (_: InvalidResponse) {
                authors?.cancel()
                stopPlaying()
                verified = false
                library = Library()
                notice = Notice("Couldn’t verify this community’s songs.", Action.OPEN)
            } catch (e: IOException) {
                val message = if ((e as? HttpFailure)?.status == 503) "Songs are still updating."
                    else "Couldn’t load songs. Check your connection."
                notice = Notice(message, action, songId)
            } finally {
                busy = false
            }
            if (action == Action.OPEN && notice == null) {
                val id = pendingLink
                pendingLink = null
                if (id != null) load(Action.DETAIL, id)
            }
        }
    }

    fun back() {
        library = library.copy(detail = null)
        notice = null
    }

    fun toggle(song: Song) {
        val player = controller ?: return
        val verified = library.songs.find { it.id == song.id } ?: return
        if (notice?.retry == null) notice = null
        if (Playback.selected.value?.id == verified.id) {
            if (player.playWhenReady) player.pause() else player.play()
        } else {
            Playback.selected.value = verified
        }
    }

    fun seek(ms: Long) {
        val player = controller ?: return
        if (player.isCurrentMediaItemSeekable) player.seekTo(ms.coerceIn(0, duration()))
    }

    fun duration() = controller?.duration?.coerceAtLeast(0L) ?: 0L
    fun position() = controller?.currentPosition?.coerceAtLeast(0L) ?: 0L
    fun seekable() = controller?.isCurrentMediaItemSeekable == true

    fun pauseForActivity() {
        if (connected) controller?.pause()
        else if (library.playing != null) stopPlaying()
    }

    fun stopPlaying() {
        Playback.selected.value = null
        library = library.copy(playing = null)
    }

    override fun onCleared() {
        disconnect()
        api?.http?.dispatcher?.cancelAll()
    }
}

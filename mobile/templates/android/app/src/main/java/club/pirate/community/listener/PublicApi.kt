package club.pirate.community.listener

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import okhttp3.*

class HttpFailure(val status: Int) : IOException("HTTP $status")

fun publicHttp(pin: Community) = OkHttpClient.Builder()
    .cookieJar(CookieJar.NO_COOKIES)
    .followRedirects(false)
    .followSslRedirects(false)
    .readTimeout(15, TimeUnit.SECONDS)
    .addInterceptor { chain ->
        val request = chain.request()
        val url = request.url
        if (request.method != "GET" || !url.isHttps || url.host != pin.url.host || url.port != pin.url.port ||
            url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null ||
            request.header("Cookie") != null || request.header("Authorization") != null) {
            throw IOException("Unexpected public request")
        }
        val response = chain.proceed(request.newBuilder().header("Cache-Control", "no-store").build())
        if (!response.isSuccessful) {
            response.close()
            throw HttpFailure(response.code)
        }
        response
    }.build()

// Media3 may open a new connection for a seek. Scope every open to this one MP3.
fun audioHttp(client: OkHttpClient, song: Song) = client.newBuilder()
    .addInterceptor { chain ->
        val req = chain.request()
        val range = req.header("Range")
        if (req.url.toString() != song.audio ||
            (range != null && !range.matches(Regex("bytes=[0-9]+-[0-9]*")))) {
            throw IOException("Unexpected audio request")
        }
        chain.proceed(req)
    }.build()

data class Library(
    val songs: List<Song> = emptyList(),
    val next: String? = null,
    val seen: Set<String> = emptySet(),
    val playing: String? = null,
    val detail: String? = null,
    val names: Map<String, String?> = emptyMap(),
    val description: String? = null,
    val avatar: String? = null,
    val cover: String? = null
) {
    fun append(page: SongPage) = copy(
        songs = (songs + page.songs).distinctBy { it.id },
        next = page.next,
        seen = seen + listOfNotNull(next)
    )

    fun withdraw(id: String) = copy(
        songs = songs.filterNot { it.id == id },
        playing = playing?.takeUnless { it == id },
        detail = detail?.takeUnless { it == id }
    )
}

class PublicApi(val pin: Community, val http: OkHttpClient = listenerHttp(pin)) {
    private val wire = ListenerWire(pin)
    private val requests = http.newBuilder().callTimeout(20, TimeUnit.SECONDS).build()

    fun linkedId(url: String) = wire.linkedId(url)

    private suspend fun load(url: String, accept: String, limit: Long) = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url).header("Accept", accept).build()
        requests.newCall(request).execute().use { response ->
            val source = response.body?.source() ?: throw IOException("Empty response")
            if (source.request(limit + 1)) throw IOException("Response too large")
            source.readByteArray()
        }
    }

    private suspend fun read(path: String): JsonElement {
        val bytes = load(pin.origin + path, "application/json", 16L * 1024 * 1024)
        return try {
            Json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true))
        } catch (_: IllegalArgumentException) {
            throw InvalidResponse("invalid_json")
        }
    }

    suspend fun activities(song: Song): Map<CommunityActivity, String> =
        activityAvailability(song).links

    suspend fun activityAvailability(song: Song): ActivityAvailability {
        // Recheck the community after backgrounding or a site restore. An ordinary
        // feed or playback request never depends on practice being available.
        wire.bootstrap(read("/.well-known/pirate-client.json"))
        return wire.activityAvailability(read("/api/capabilities/opening"), song.id)
    }

    suspend fun artwork(url: String) = load(url, "image/*", 4L * 1024 * 1024)

    suspend fun open(): Library = coroutineScope {
        val bootstrap = async { wire.bootstrap(read("/.well-known/pirate-client.json")) }
        val summary = async { wire.summary(read("/api/public/community")) }
        bootstrap.await()
        val about = summary.await()
        val page = about.page ?: wire.feed(read("/api/feed"))
        Library(page.songs, page.next, description = about.description, avatar = about.avatar, cover = about.cover)
    }

    suspend fun refresh(previous: Library): Library = coroutineScope {
        val bootstrap = async { wire.bootstrap(read("/.well-known/pirate-client.json")) }
        val feed = async { wire.feed(read("/api/feed")) }
        bootstrap.await()
        val page = feed.await()
        val playing = previous.playing?.takeIf { id -> page.songs.any { it.id == id } }
        Library(page.songs, page.next, playing = playing, description = previous.description, avatar = previous.avatar,
            cover = previous.cover)
    }

    suspend fun more(previous: Library): Library {
        val after = previous.next ?: return previous
        val page = wire.older(read("/api/public/songs?after=$after"), after, previous.seen)
        return previous.append(page)
    }

    suspend fun detail(previous: Library, id: String): Library {
        require(id.matches(Regex("0x[0-9a-f]{64}")))
        val song = try {
            wire.linked(read("/api/public/posts/$id"), id)
        } catch (e: HttpFailure) {
            if (e.status in setOf(403, 404, 410)) return previous.withdraw(id)
            throw e
        }
        val songs = if (previous.songs.any { it.id == id }) {
            previous.songs.map { if (it.id == id) song else it }
        } else previous.songs + song
        return previous.copy(songs = songs, detail = id)
    }

    // Reopen bookmarks outside the current page with the same checks as a
    // shared link. Leave pagination untouched. A transient error fails the batch.
    suspend fun restore(previous: Library, ids: List<String>): Library = coroutineScope {
        require(ids.size <= 8)
        val restored = ids.chunked(4).flatMap { batch ->
            batch.map { id -> async { detail(Library(), id).songs.singleOrNull() } }.awaitAll()
        }
        previous.copy(songs = (previous.songs + restored.filterNotNull()).distinctBy { it.id })
    }

    suspend fun names(library: Library): Map<String, String?> {
        val missing = library.songs.map { it.authorId }.distinct().filterNot { it in library.names }
        val result = mutableMapOf<String, String?>()
        for (ids in missing.chunked(32)) {
            try {
                result += wire.authors(read("/api/public/authors?ids=" + ids.joinToString(",")), ids)
            } catch (_: IOException) {
                continue
            } catch (_: InvalidResponse) {
                continue
            }
        }
        return result
    }
}

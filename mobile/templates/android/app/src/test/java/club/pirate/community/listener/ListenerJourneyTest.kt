package club.pirate.community.listener

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class ListenerJourneyTest {
    private val data = Json.parseToJsonElement(
        requireNotNull(javaClass.getResourceAsStream("/wire-vectors.json")).bufferedReader().use { it.readText() }
    ).jsonObject
    private fun body(group: String, index: Int = 0) =
        data.getValue(group).jsonArray[index].jsonObject.getValue("body").toString()
    private val community = Community("https://alpha.example.club", "0x" + "1".repeat(64))
    private val wire = ListenerWire(community)

    @Test fun signedOutStartReadsInlineSongsOnceThenHandlesLagAndWithdrawal() {
        val started = CountDownLatch(2)
        val cursor = "0x" + "b".repeat(64)
        var pages = 0
        val api = PublicApi(community, publicHttp(community).newBuilder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("GET", request.method)
            assertEquals("application/json", request.header("Accept"))
            assertNull(request.header("Authorization"))
            assertNull(request.header("Cookie"))
            val path = request.url.encodedPath
            if (path in listOf("/.well-known/pirate-client.json", "/api/public/community")) {
                started.countDown()
                assertTrue("Bootstrap must run concurrently", started.await(4, TimeUnit.SECONDS))
            }
            val (status, json) = when (path) {
                "/.well-known/pirate-client.json" -> 200 to body("bootstrapCases")
                "/api/public/community" -> 200 to body("communityCases")
                "/api/public/songs" -> {
                    assertEquals("after=$cursor", request.url.encodedQuery)
                    if (++pages == 1) 503 to """{"error":"public_index_catching_up"}"""
                    else 200 to body("songPageCases")
                }
                "/api/public/posts/$cursor" -> 404 to "{}"
                else -> error("Unexpected request $path")
            }
            Response.Builder().request(request).code(status).protocol(Protocol.HTTP_1_1)
                .message("fixture").body(json.toResponseBody()).build()
        }.build())
        runBlocking {
            val initial = api.open()
            assertEquals(2, initial.songs.size)
            assertEquals(cursor, initial.next)
            val playing = initial.copy(playing = cursor, detail = cursor)
            assertEquals(cursor, playing.copy(detail = null).playing)
            try {
                api.more(playing)
                fail("Missing retryable error")
            } catch (e: HttpFailure) {
                assertEquals(503, e.status)
            }
            val loaded = api.more(playing)
            assertEquals(3, loaded.songs.size)
            assertEquals("0x" + "c".repeat(64), loaded.next)
            val updated = api.detail(loaded, cursor)
            assertNull(updated.playing)
            assertNull(updated.detail)
            assertTrue(updated.songs.none { it.id == cursor })
            assertEquals(2, updated.songs.size)
        }
    }

    @Test fun duplicateRowsPreserveOrderAndAnUnrelatedWithdrawalKeepsThePlayingSong() {
        val page = wire.summary(Json.parseToJsonElement(body("communityCases"))).page!!
        val id = page.songs.first().id
        val playing = Library(page.songs, page.next, playing = id)
        val next = playing.append(page.copy(next = null))
        assertEquals(page.songs, next.songs)
        assertEquals(id, next.withdraw(page.songs.last().id).playing)
        assertNull(next.next)
    }

    @Test fun playbackIsRestrictedToTheSelectedSongAndRejectsRedirects() {
        val song = wire.summary(Json.parseToJsonElement(body("communityCases"))).page!!.songs.first()
        var calls = 0
        val client = audioHttp(publicHttp(community), song).newBuilder().addInterceptor { chain ->
            calls++
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(302).message("redirect").header("Location", "https://other.example/")
                .body("".toResponseBody()).build()
        }.build()
        assertFalse(client.followRedirects)
        assertFalse(client.followSslRedirects)
        fun request(url: String) = Request.Builder().url(url).header("Range", "bytes=128-").build()
        for (url in listOf(song.audio, song.audio + "?suffix", song.audio.replace("alpha.", "other."))) {
            assertThrows(java.io.IOException::class.java) { client.newCall(request(url)).execute().close() }
        }
        assertEquals(1, calls)
    }
}

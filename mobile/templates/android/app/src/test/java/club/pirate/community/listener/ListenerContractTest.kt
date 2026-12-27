package club.pirate.community.listener

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized

private val vectors = Json.parseToJsonElement(
    requireNotNull(ListenerContractTest::class.java.getResourceAsStream("/wire-vectors.json"))
        .bufferedReader().use { it.readText() }
).jsonObject

private fun JsonObject.value(key: String) = getValue(key).jsonPrimitive.content
private fun JsonObject.list(key: String) = getValue(key).jsonArray.map { it.jsonPrimitive.content }
private fun JsonObject.optional(key: String) = getValue(key).jsonPrimitive.contentOrNull
private fun JsonObject.names() = mapValues { it.value.jsonPrimitive.contentOrNull }

@RunWith(Parameterized::class)
class ListenerContractTest(private val group: String, private val id: String, private val case: JsonObject) {
    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0} / {1}")
        fun vectors(): List<Array<Any>> {
            check(vectors.value("schema") == "pirate.mobile-listener-vectors/1")
            return vectors.filterKeys { it.endsWith("Cases") }.flatMap { (type, rows) ->
                rows.jsonArray.map { row -> arrayOf(type, row.jsonObject.value("id"), row.jsonObject) }
            }
        }
    }

    @Test fun decodeResponse() {
        val pins = vectors.getValue("pinned").jsonObject
        val wire = ListenerWire(Community(pins.value("canonicalOrigin"), pins.value("communityId")))
        val body = case["body"] ?: JsonNull
        fun checkList(page: SongPage) {
            assertEquals(case.list("expectedSongIds"), page.songs.map { it.id })
            case["expectedRowCount"]?.let { assertEquals(it.jsonPrimitive.int, page.rowCount) }
            case["expectedArtworkByPostId"]?.let { art ->
                assertEquals(art.jsonObject.names(), page.songs.mapNotNull { s ->
                    s.artwork?.let { s.id to it }
                }.toMap())
            }
        }

        try {
            when (group) {
                "bootstrapCases" -> with(wire.bootstrap(body)) {
                    assertEquals(case.value("expectedCommunityId"), community.id)
                    assertEquals(case.value("expectedCanonicalOrigin"), community.origin)
                    assertEquals(case.getValue("expectedPublicVideo").jsonPrimitive.boolean, publicVideo)
                }
                "communityCases" -> with(wire.summary(body)) {
                    checkList(page ?: SongPage(emptyList(), null))
                    assertEquals(case.getValue("expectedNeedsFeedFallback").jsonPrimitive.boolean, page == null)
                    assertEquals(case.optional("expectedOlder"), page?.next)
                    assertEquals(case.optional("expectedAvatarUrl"), avatar)
                    assertEquals(case.optional("expectedCoverUrl"), cover)
                }
                "feedCases" -> with(wire.feed(body)) {
                    checkList(this)
                    assertEquals(case.optional("expectedOlder"), next)
                }
                "songPageCases" -> with(wire.older(body, case.value("after"), case.list("seenCursors").toSet())) {
                    checkList(this)
                    assertEquals(case.optional("expectedNext"), next)
                }
                "linkedSongCases" -> {
                    val song = wire.linked(body, case.value("requestedPostId"))
                    assertEquals(case.value("expectedPostId"), song.id)
                }
                "authorsCases" -> {
                    val authors = wire.authors(body, case.list("requestedIds"))
                    assertEquals(case.getValue("expectedDisplayNamesByAuthorId").jsonObject.names(), authors)
                }
                "audioUrlCases" -> {
                    val url = wire.audio(case.value("postId"), case.value("rawUrl"))
                    assertEquals(case.value("expectedUrl"), url)
                }
                else -> fail("Unrecognized group $group")
            }
            assertEquals(id, "accept", case.value("expect"))
        } catch (e: InvalidResponse) {
            assertEquals(id, "reject", case.value("expect"))
            assertEquals(id, case.value("errorCode"), e.message)
        }
    }
}

package club.pirate.community.listener

import java.net.URI
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private val bytes32 = Regex("0x[0-9a-f]{64}")
private val postSchemas = (1..4).map { "pirate.community-post/$it" }

class InvalidResponse(code: String) : Exception(code)

private fun requireWire(valid: Boolean, code: String) {
    if (!valid) throw InvalidResponse(code)
}

private fun JsonElement?.string() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun JsonObject.matches(community: Community, optional: Boolean = false): Boolean =
    (optional && "communityId" !in this || this["communityId"].string() == community.id) &&
        ("canonicalOrigin" !in this || this["canonicalOrigin"].string() == community.origin)

data class Community(
    val origin: String,
    val id: String,
    val links: Map<String, String> = emptyMap(),
    val signIn: Boolean = false,
    val study: Boolean = false,
) {
    val url = requireNotNull(origin.toHttpUrlOrNull())

    init {
        require(url.isHttps && url.toString() == "$origin/" && url.username.isEmpty() && url.password.isEmpty())
        require('.' in url.host && !url.host.endsWith(".localhost") && !url.host.endsWith(".local"))
        require(url.host.substringAfterLast('.').any { it.isLetter() } && ':' !in url.host)
        require(bytes32.matches(id) && id != "0x" + "0".repeat(64))
    }

    companion object {
        fun bundled(json: String, applicationId: String, version: String, code: Int): Community {
            val config = Json.parseToJsonElement(json).jsonObject
            val v = config.getValue("version").jsonObject
            require(config["schema"].string() == "pirate.mobile-app-config/1")
            require(config["platform"].string() == "android" && config["appIdentifier"].string() == applicationId)
            require(v["name"].string() == version && v["code"] == JsonPrimitive(code))
            val signIn = config["features"]?.jsonObject?.get("signIn") == JsonPrimitive(true)
            val study = config["features"]?.jsonObject?.get("study") == JsonPrimitive(true)
            require(!study || signIn)
            require(config["features"] == buildJsonObject {
                put("songsListener", true)
                if (signIn) put("signIn", true)
                if (study) put("study", true)
            })
            if (signIn) {
                require(BuildConfig.DEBUG && config["mobileAuth"] == buildJsonObject {
                    put("callbackPath", "/mobile/callback")
                    putJsonArray("scopes") {
                        add("session:read")
                        if (study) add("study:private")
                    }
                })
            } else require("mobileAuth" !in config)
            val legal = config.getValue("legal").jsonObject
            fun link(key: String): String {
                val value = requireNotNull(legal[key].string())
                val url = requireNotNull(value.toHttpUrlOrNull())
                require(url.isHttps && url.username.isEmpty() && url.password.isEmpty())
                return value
            }
            val links = buildMap {
                if ("downloadUrl" in config) {
                    val page = requireNotNull(config["downloadUrl"].string()).toHttpUrlOrNull()
                    require(page != null && page.isHttps && page.username.isEmpty() && page.password.isEmpty())
                    require(page.encodedPath.endsWith('/') && page.query == null && page.fragment == null)
                    put("Check for updates", "${page}#app=$applicationId&installed=$code")
                }
                put("Support", link("supportUrl"))
                put("Privacy policy", link("privacyPolicyUrl"))
                if ("termsUrl" in legal) put("Terms", link("termsUrl"))
            }
            return Community(
                requireNotNull(config["canonicalOrigin"].string()),
                requireNotNull(config["communityId"].string()), links, signIn, study
            )
        }
    }
}

enum class CommunityActivity { STUDY, KARAOKE, DANCE, REWARDS }

data class ActivityAvailability(
    val links: Map<CommunityActivity, String>,
    val nativePrivateStudy: Boolean = false,
)

data class Bootstrap(val community: Community, val publicVideo: Boolean)
data class Summary(val page: SongPage?, val avatar: String?, val cover: String?, val description: String)
data class Song(
    val id: String, val authorId: String, val title: String, val artist: String?,
    val audio: String, val artwork: String?, val lyrics: String?, val explicit: Boolean
)
data class SongPage(val songs: List<Song>, val next: String?, val rowCount: Int = songs.size)

// Mirrors apps/web/src/listener/model.ts. An identity mismatch anywhere fails the
// complete reply, including rows with an otherwise unsupported manifest.
class ListenerWire(private val pin: Community) {
    fun linkedId(url: String) = url.removePrefix(pin.origin + "/#song-")
        .takeIf { url.startsWith(pin.origin + "/#song-") && it.matches(bytes32) }

    fun bootstrap(value: JsonElement): Bootstrap {
        val code = "invalid_client_bootstrap"
        val b = value as? JsonObject ?: throw InvalidResponse(code)
        requireWire(
            b.matches(pin) && b["canonicalOrigin"].string() == pin.origin &&
                b["schema"].string() == "pirate.community-client-config/1" &&
                b["apiBase"].string() == "/api" && b["fixture"] != JsonPrimitive(true) &&
                (b["protocolVersions"] as? JsonArray)?.contains(JsonPrimitive(1)) == true &&
                b["defaultLanguage"].string() != null && b["supportedLanguages"] is JsonArray &&
                b["mirrors"] is JsonArray, code
        )
        return Bootstrap(pin, b["publicVideo"] == JsonPrimitive(true))
    }

    // The website owns the account, any consent and the final availability check.
    // Capabilities can select known routes only. They never supply a destination.
    fun activities(value: JsonElement, post: String): Map<CommunityActivity, String> =
        activityAvailability(value, post).links

    fun activityAvailability(value: JsonElement, post: String): ActivityAvailability {
        val code = "invalid_community_capabilities"
        val caps = value as? JsonObject ?: throw InvalidResponse(code)
        requireWire(
            bytes32.matches(post) && caps.matches(pin, optional = true) &&
                caps["schema"].string() == "pirate.community-capabilities/1" &&
                caps["signIn"] == JsonPrimitive(true), code
        )
        fun excludes(source: JsonObject, key: String): Boolean {
            val ids = source[key] as? JsonArray ?: throw InvalidResponse(code)
            requireWire(ids.all { it.string()?.matches(bytes32) == true }, code)
            return JsonPrimitive(post) in ids
        }
        val community = pin.origin
        val studyOn = caps["study"] == JsonPrimitive(true)
        val nativePrivateStudy = studyOn && caps["studyRuntime"].string() == "private-v5"
        val links = buildMap {
            if (studyOn) {
                put(CommunityActivity.STUDY, "$community/?study=$post")
            }
            // As in the web app, older communities omit membership. Web2
            // communities disable it and explicitly advertise internal Karaoke.
            val karaoke = caps["learningServiceMode"].string() == "internal" ||
                "membership" !in caps || caps["membership"] == JsonPrimitive(true)
            if (karaoke && ("songsWithoutKaraoke" !in caps || !excludes(caps, "songsWithoutKaraoke"))) {
                put(CommunityActivity.KARAOKE, "$community/?sing=$post")
            }
            val dance = caps["dance"] as? JsonObject
            if (dance != null && dance.matches(pin)) {
                val supported = when (dance["version"].string()) {
                    "pirate.dance-capability/1" -> "captureProfile" !in dance
                    "pirate.dance-capability/2" -> dance["captureProfile"].string() == "private-v2"
                    else -> false
                }
                val available = if ("danceSongs" in caps) {
                    val songs = caps["danceSongs"] as? JsonObject ?: throw InvalidResponse(code)
                    !excludes(songs, "off") && !excludes(songs, "unsupported")
                } else true
                if (supported && available) {
                    put(CommunityActivity.DANCE, "$community/dance/${pin.id}/posts/$post")
                }
            }
            if (caps["rewardsPage"] == JsonPrimitive(true) || caps["rewards"] == JsonPrimitive(true)) {
                put(CommunityActivity.REWARDS, "$community/wallet")
            }
        }
        return ActivityAvailability(links, nativePrivateStudy)
    }

    fun summary(value: JsonElement): Summary {
        val code = "invalid_public_community"
        val b = value as? JsonObject ?: throw InvalidResponse(code)
        val description = b["description"].string() ?: throw InvalidResponse(code)
        requireWire(b.matches(pin) && b["name"].string() != null, code)
        fun image(key: String, file: String) = b[key].string()
            ?.takeIf { it == "/api/public/community/$file.jpg" }?.let { pin.origin + it }
        return Summary(
            if ("posts" in b) page(b) else null,
            image("avatarUrl", "avatar"), image("coverUrl", "cover"), description
        )
    }

    fun feed(value: JsonElement): SongPage {
        val code = "invalid_public_feed"
        val b = value as? JsonObject ?: throw InvalidResponse(code)
        requireWire(b.matches(pin) && b["schema"].string() == "pirate.community-feed/1", code)
        return page(b)
    }

    fun older(value: JsonElement, after: String, seen: Set<String>): SongPage {
        val code = "invalid_public_songs"
        val b = value as? JsonObject ?: throw InvalidResponse(code)
        requireWire(b.matches(pin) && b["schema"].string() == "pirate.community-songs/1" && "next" in b, code)
        val result = page(b, "next", code)
        requireWire(result.next == null || (result.next != after && result.next !in seen), code)
        return result
    }

    private fun page(b: JsonObject, key: String = "older", error: String = "invalid_public_feed"): SongPage {
        val rows = b["posts"] as? JsonArray ?: throw InvalidResponse(error)
        val cursor = b[key]
        val next = cursor.string()
        requireWire(cursor == null || cursor is JsonNull || next?.matches(bytes32) == true, error)
        return SongPage(rows.mapNotNull(::song).distinctBy { it.id }, next, rows.size)
    }

    fun linked(value: JsonElement, requested: String) = song(value)?.takeIf { it.id == requested }
        ?: throw InvalidResponse("invalid_public_song")

    fun audio(postId: String, raw: String): String {
        val path = "/api/public/posts/$postId/audio"
        requireWire(bytes32.matches(postId) && (raw == path || raw == pin.origin + path), "invalid_audio_url")
        return pin.origin + path
    }

    private fun song(value: JsonElement): Song? {
        val row = value as? JsonObject ?: return null
        requireWire(row.matches(pin, true), "invalid_public_feed")
        val m = row["manifest"] as? JsonObject ?: return null
        requireWire(m.matches(pin, true), "invalid_public_feed")
        if (m["schema"].string() !in postSchemas) return null
        val id = m["postId"].string()?.takeIf(bytes32::matches) ?: return null
        val author = m["authorId"].string()?.takeIf(bytes32::matches) ?: return null
        val title = m["title"].string()?.takeIf { it.isNotBlank() } ?: return null
        val rating = m["rating"].string()
        if (m["language"].string().isNullOrBlank() || rating !in listOf("adult", "general") ||
            row["transactionHash"].string()?.matches(bytes32) != true) return null
        val url = try {
            audio(id, row["audioUrl"].string() ?: return null)
        } catch (_: InvalidResponse) { return null }
        val art = row["artworkUrl"].string()?.takeIf { it == "/api/public/posts/$id/artwork" }
        return Song(
            id, author, title, row["artist"].string()?.takeIf { it.isNotBlank() },
            url, art?.let { pin.origin + it }, row["lyricsText"].string(), rating == "adult"
        )
    }

    fun authors(value: JsonElement, ids: List<String>): Map<String, String?> {
        val code = "invalid_public_authors"
        val b = value as? JsonObject ?: throw InvalidResponse(code)
        requireWire(b.matches(pin) && b["schema"].string() == "pirate.community-profile-list/1", code)
        val profiles = b["profiles"] as? JsonArray ?: throw InvalidResponse(code)
        val names = mutableMapOf<String, String?>()
        for (item in profiles) {
            val p = item as? JsonObject ?: throw InvalidResponse(code)
            val id = p["authorId"].string() ?: throw InvalidResponse(code)
            val revision = (p["revision"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
            requireWire(
                p.matches(pin) && p["schema"].string() == "pirate.community-profile/1" &&
                    id in ids && id !in names && bytes32.matches(id) && revision != null &&
                    revision in 0..9007199254740991L, code
            )
            fun nullable(key: String, limit: Int): String? {
                if (p[key] is JsonNull) return null
                return p[key].string()?.takeIf { it.length <= limit } ?: throw InvalidResponse(code)
            }
            for (key in listOf("avatarRef", "coverRef")) {
                val path = nullable(key, 512) ?: continue
                val resolved = runCatching { URI(path).normalize().path }.getOrNull()
                requireWire(path.startsWith("/api/public/") && ".." !in path && resolved == path &&
                    path.none { it in "\\?#" }, code)
            }
            nullable("bio", 4000)
            names[id] = nullable("displayName", 160)
        }
        return names
    }
}

package club.pirate.community.listener

import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okio.BufferedSink
import org.json.JSONObject

private class StudyJsonBody(json: JSONObject) : RequestBody() {
    private val bytes = json.toString().toByteArray()
    override fun contentType() = "application/json".toMediaType()
    override fun contentLength() = bytes.size.toLong()
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
}

private class StudyAudioBody(private val bytes: ByteArray, private val mime: String) : RequestBody() {
    override fun contentType() = mime.toMediaType()
    override fun contentLength() = bytes.size.toLong()
    override fun isOneShot() = true
    override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
}

// Private Study V5 client serialized through MobileSession for DPoP signing and rotation.
// Never sends Cookie headers, always pins X-Study-Account, and never blindly retries PUT .../audio.
internal class MobileStudyApi(private val pin: Community, private val session: MobileSession) {
    private val http = OkHttpClient.Builder()
        .cookieJar(CookieJar.NO_COOKIES)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(45, TimeUnit.SECONDS)
        .build()
        .let { DebugTransport.configure?.invoke(pin, it) ?: it }

    private fun execute(
        method: String,
        pathWithQuery: String,
        body: RequestBody? = null,
        extraHeaders: Map<String, String> = emptyMap(),
        allowRefreshRetry: Boolean = true,
        isAudioSubmit: Boolean = false,
    ): JSONObject? {
        val url = pin.origin + pathWithQuery
        try {
            return session.withStudyAuth(allowRefreshRetry = allowRefreshRetry) { member, accessToken, signDpop ->
                val builder = Request.Builder()
                    .url(url)
                    .header("Accept", "application/json")
                    .header("Cache-Control", "no-store")
                    .header("Authorization", "DPoP $accessToken")
                    .header("DPoP", signDpop(method, url))
                    .header("X-Study-Account", member.wallet)
                for ((k, v) in extraHeaders) {
                    builder.header(k, v)
                }
                when (method) {
                    "GET" -> builder.get()
                    "POST" -> builder.post(body ?: StudyJsonBody(JSONObject()))
                    "PUT" -> builder.put(requireNotNull(body))
                    else -> error("Unsupported Study method $method")
                }
                val response = try {
                    http.newCall(builder.build()).execute()
                } catch (io: IOException) {
                    if (isAudioSubmit) throw MobileStudyUncertainSubmit(io)
                    throw io
                }
                response.use { res ->
                    require(res.header("Set-Cookie") == null)
                    val input = requireNotNull(res.body)
                    val source = input.source()
                    require(!source.request(1_048_577L))
                    val raw = source.readByteArray().decodeToString(throwOnInvalidSequence = true).trim()
                    if (res.code == 200) {
                        require(input.contentType()?.let { it.type == "application" && it.subtype == "json" } == true)
                        if (raw == "null") return@use null
                        return@use JSONObject(raw)
                    }
                    val errorCode = runCatching { JSONObject(raw).optString("error") }
                        .getOrDefault("")
                        .ifBlank { "study_unavailable" }
                    when {
                        res.code == 401 && errorCode == "invalid_token" -> throw InvalidAccess()
                        res.code == 403 && errorCode == "account_blocked" -> throw MobileAccountBlocked()
                        res.code == 403 && errorCode == "insufficient_scope" -> throw InvalidGrant()
                        res.code == 401 || res.code == 403 -> throw MobileStudyAuthLost(res.code, errorCode)
                        errorCode == "study_account_changed" || errorCode == "dance_private_session_changed" ->
                            throw MobileStudyAccountChanged()
                        errorCode == "public_song_not_found" -> throw MobileStudySongGone()
                        errorCode == "insufficient_study_lines" -> throw MobileStudyInsufficientLines()
                        errorCode == "study_lesson_not_found" || errorCode == "study_history_expired" ->
                            throw MobileStudyLessonNotFound(errorCode)
                        errorCode in MOBILE_STUDY_CLOSED_CODES -> throw MobileStudyClosed(errorCode)
                        errorCode.startsWith("speech_") ||
                            errorCode == "study_speech_retry_later" ||
                            errorCode == "study_recording_unavailable" ||
                            errorCode == "study_recording_too_short" ||
                            errorCode == "study_recording_too_long" ||
                            errorCode == "study_audio_too_large" ||
                            errorCode == "invalid_study_audio" ||
                            errorCode == "unsupported_study_audio" ->
                            throw MobileStudySpeechRefused(errorCode, mobileStudySpeechMessage(errorCode))
                        res.code == 429 || res.code in 500..599 -> {
                            if (isAudioSubmit) throw MobileStudyUncertainSubmit()
                            throw IOException("Study HTTP ${res.code} ($errorCode)")
                        }
                        else -> throw MobileStudySpeechRefused(errorCode, mobileStudySpeechMessage(errorCode))
                    }
                }
            }
        } catch (blocked: MobileAccountBlocked) {
            throw MobileStudyAccountBlocked()
        } catch (_: InvalidGrant) {
            throw MobileStudyAuthLost(401, "invalid_grant")
        } catch (access: InvalidAccess) {
            if (isAudioSubmit) throw MobileStudyUncertainSubmit(access)
            throw MobileStudyAuthLost(401, "invalid_token")
        }
    }

    fun song(postId: String): MobileStudySong {
        val json = requireNotNull(execute("GET", "/api/study/song?postId=${URLEncoder.encode(postId, "UTF-8")}"))
        return MobileStudySong.parse(json, pin, postId)
    }

    fun latest(song: MobileStudySong): MobileStudyLesson? {
        val encoded = URLEncoder.encode(song.toJson().toString(), "UTF-8")
        val json = execute("GET", "/api/study/lessons?song=$encoded") ?: return null
        return MobileStudyLesson.parse(json, pin, song)
    }

    fun startOrResume(requestId: String, song: MobileStudySong, resume: Boolean): MobileStudyLesson {
        val payload = JSONObject()
            .put("requestId", requestId)
            .put("song", song.toJson())
            .put("publication", JSONObject().put("kind", "private"))
        if (resume) payload.put("resume", true)
        val json = requireNotNull(execute("POST", "/api/study/lessons", StudyJsonBody(payload)))
        return MobileStudyLesson.parse(json, pin, song)
    }

    fun getLesson(lessonId: String, expectedSong: MobileStudySong): MobileStudyLesson {
        val encoded = URLEncoder.encode(lessonId, "UTF-8")
        val json = requireNotNull(execute("GET", "/api/study/lessons/$encoded"))
        return MobileStudyLesson.parse(json, pin, expectedSong)
    }

    fun abandon(lessonId: String, expectedSong: MobileStudySong): MobileStudyLesson {
        val encoded = URLEncoder.encode(lessonId, "UTF-8")
        val json = requireNotNull(execute("POST", "/api/study/lessons/$encoded/abandon", StudyJsonBody(JSONObject())))
        return MobileStudyLesson.parse(json, pin, expectedSong)
    }

    fun openAttempt(
        lessonId: String,
        presentationNumber: Int,
        takeNumber: Int,
        expectedSong: MobileStudySong,
    ): Pair<MobileStudyAttempt, MobileStudyLesson> {
        val encoded = URLEncoder.encode(lessonId, "UTF-8")
        val payload = JSONObject()
            .put("presentationNumber", presentationNumber)
            .put("takeNumber", takeNumber)
        val json = requireNotNull(execute("POST", "/api/study/lessons/$encoded/attempts", StudyJsonBody(payload)))
        val attempt = MobileStudyAttempt.parse(json.getJSONObject("attempt"), expectedSong)
        val lesson = MobileStudyLesson.parse(json.getJSONObject("lesson"), pin, expectedSong)
        return attempt to lesson
    }

    fun submitAudio(
        lessonId: String,
        attemptId: String,
        capture: MobileStudyAudioCapture,
        expectedSong: MobileStudySong,
    ): MobileStudySubmission {
        val encodedLesson = URLEncoder.encode(lessonId, "UTF-8")
        val encodedAttempt = URLEncoder.encode(attemptId, "UTF-8")
        val json = requireNotNull(
            execute(
                method = "PUT",
                pathWithQuery = "/api/study/lessons/$encodedLesson/attempts/$encodedAttempt/audio",
                body = StudyAudioBody(capture.bytes, capture.contentType),
                extraHeaders = mapOf("X-Study-Duration-Ms" to capture.durationMs.toString()),
                allowRefreshRetry = false,
                isAudioSubmit = true,
            )
        )
        val attempt = MobileStudyAttempt.parse(json.getJSONObject("attempt"), expectedSong)
        val lesson = MobileStudyLesson.parse(json.getJSONObject("lesson"), pin, expectedSong)
        return MobileStudySubmission(attempt, lesson)
    }
}

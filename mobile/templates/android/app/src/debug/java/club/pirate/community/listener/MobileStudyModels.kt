package club.pirate.community.listener

import org.json.JSONObject

private val studyBytes32 = Regex("0x[0-9a-f]{64}")
private val studyAddress = Regex("0x[0-9a-f]{40}")
private val studyIdPattern = Regex("[a-zA-Z0-9_-]{16,128}")

internal const val STUDY_MIN_RECORDING_MS = 1_000
internal const val STUDY_MAX_RECORDING_MS = 60_000
internal const val STUDY_MAX_AUDIO_BYTES = 524_288

internal data class MobileStudySong(
    val chainId: Long,
    val postsContract: String,
    val communityId: String,
    val postId: String,
    val lyricRevision: Int,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("chainId", chainId)
        .put("postsContract", postsContract)
        .put("communityId", communityId)
        .put("postId", postId)
        .put("lyricRevision", lyricRevision)

    companion object {
        fun parse(json: JSONObject, pin: Community, expectedPostId: String? = null): MobileStudySong {
            val chainId = json.getLong("chainId")
            val postsContract = json.getString("postsContract").lowercase()
            val communityId = json.getString("communityId").lowercase()
            val postId = json.getString("postId").lowercase()
            val lyricRevision = json.getInt("lyricRevision")
            require(chainId > 0L)
            require(studyAddress.matches(postsContract) && postsContract != "0x" + "0".repeat(40))
            require(communityId == pin.id.lowercase())
            require(studyBytes32.matches(postId) && postId != "0x" + "0".repeat(64))
            if (expectedPostId != null) require(postId == expectedPostId.lowercase())
            require(lyricRevision > 0)
            return MobileStudySong(chainId, postsContract, communityId, postId, lyricRevision)
        }
    }
}

internal data class MobileStudyLine(
    val lineId: String,
    val lineVersion: Int,
    val text: String,
    val language: String,
    val manifestDigest: String,
) {
    companion object {
        fun parse(json: JSONObject, expectedSong: MobileStudySong): MobileStudyLine {
            require(json.getLong("chainId") == expectedSong.chainId)
            require(json.getString("postsContract").lowercase() == expectedSong.postsContract)
            require(json.getString("communityId").lowercase() == expectedSong.communityId)
            require(json.getString("postId").lowercase() == expectedSong.postId)
            require(json.getInt("lyricRevision") == expectedSong.lyricRevision)
            val lineId = json.getString("lineId").lowercase()
            val lineVersion = json.getInt("lineVersion")
            val text = json.getString("text")
            val language = json.getString("language")
            val manifestDigest = json.getString("manifestDigest").lowercase()
            require(studyBytes32.matches(lineId) && lineVersion > 0)
            require(text.isNotBlank() && text.length <= 512 && !text.contains('\u0000'))
            require(language.isNotBlank() && studyBytes32.matches(manifestDigest))
            return MobileStudyLine(lineId, lineVersion, text, language, manifestDigest)
        }
    }
}

internal data class MobileStudyGrade(
    val correct: Boolean,
    val matchKind: String,
    val policyRevision: String,
    val rerecordReason: String?,
    val heardTranscript: String?,
) {
    companion object {
        fun parse(json: JSONObject): MobileStudyGrade {
            val correct = json.getBoolean("correct")
            val matchKind = json.getString("matchKind")
            val policyRevision = json.getString("policyRevision")
            require(matchKind in setOf("exact", "phonetic", "none"))
            require(policyRevision in setOf("script_aware_token_phonetic_v4", "script_aware_token_phonetic_v5"))
            val rerecordReason = if (json.has("rerecordReason") && !json.isNull("rerecordReason")) {
                json.getString("rerecordReason")
            } else null
            val heardTranscript = if (json.has("heardTranscript") && !json.isNull("heardTranscript")) {
                json.getString("heardTranscript")
            } else null
            return MobileStudyGrade(correct, matchKind, policyRevision, rerecordReason, heardTranscript)
        }
    }
}

internal data class MobileStudyAttempt(
    val attemptId: String,
    val line: MobileStudyLine,
    val state: String,
    val grade: MobileStudyGrade?,
    val failure: String?,
    val recordingDurationMs: Int?,
    val qualification: String,
) {
    companion object {
        fun parse(json: JSONObject, expectedSong: MobileStudySong): MobileStudyAttempt {
            require(json.getString("schema") == "pirate.study.attempt/1")
            require(json.getString("kind") == "say-it-back")
            val attemptId = json.getString("attemptId")
            require(studyIdPattern.matches(attemptId))
            val state = json.getString("state")
            require(state in setOf("ready", "assessing", "assessed", "unavailable", "uncertain"))
            val qualification = json.getString("qualification")
            require(qualification == "not_evaluated")
            val line = MobileStudyLine.parse(json.getJSONObject("line"), expectedSong)
            val grade = if (json.has("grade") && !json.isNull("grade")) {
                MobileStudyGrade.parse(json.getJSONObject("grade"))
            } else null
            val failure = if (json.has("failure") && !json.isNull("failure")) {
                json.getString("failure")
            } else null
            val durationMs = if (json.has("recordingDurationMs") && !json.isNull("recordingDurationMs")) {
                json.getInt("recordingDurationMs")
            } else null
            return MobileStudyAttempt(attemptId, line, state, grade, failure, durationMs, qualification)
        }
    }
}

internal data class MobileStudyCurrent(
    val line: MobileStudyLine,
    val presentationNumber: Int,
    val takeNumber: Int,
    val attempt: MobileStudyAttempt?,
)

internal data class MobileStudyProgress(
    val total: Int,
    val resolved: Int,
    val mastered: Int,
    val presentations: Int,
    val presentationCap: Int,
    val firstPassGraded: Int,
    val firstPassCorrect: Int,
)

internal data class MobileStudyLesson(
    val lessonId: String,
    val song: MobileStudySong,
    val status: String,
    val completionReason: String?,
    val current: MobileStudyCurrent?,
    val lastAttempt: MobileStudyAttempt?,
    val progress: MobileStudyProgress,
    val speechRetryAfter: Long?,
    val qualification: String,
) {
    companion object {
        fun parse(json: JSONObject, pin: Community, expectedSong: MobileStudySong): MobileStudyLesson {
            require(json.getString("schema") == "pirate.study.lesson/1")
            require(json.getString("kind") == "say-it-back")
            val lessonId = json.getString("lessonId")
            require(studyIdPattern.matches(lessonId))
            val song = MobileStudySong.parse(json.getJSONObject("song"), pin, expectedSong.postId)
            require(song == expectedSong)
            val status = json.getString("status")
            require(status in setOf("active", "completed", "abandoned", "expired"))
            val qualification = json.getString("qualification")
            require(qualification == "not_evaluated")
            val completionReason = if (json.has("completionReason") && !json.isNull("completionReason")) {
                json.getString("completionReason")
            } else null
            val current = if (json.has("current") && !json.isNull("current")) {
                val cur = json.getJSONObject("current")
                val line = MobileStudyLine.parse(cur.getJSONObject("line"), song)
                val presentationNumber = cur.getInt("presentationNumber")
                val takeNumber = cur.getInt("takeNumber")
                require(presentationNumber > 0 && takeNumber > 0)
                val attempt = if (cur.has("attempt") && !cur.isNull("attempt")) {
                    MobileStudyAttempt.parse(cur.getJSONObject("attempt"), song)
                } else null
                MobileStudyCurrent(line, presentationNumber, takeNumber, attempt)
            } else null
            val lastAttempt = if (json.has("lastAttempt") && !json.isNull("lastAttempt")) {
                MobileStudyAttempt.parse(json.getJSONObject("lastAttempt"), song)
            } else null
            val prog = json.getJSONObject("progress")
            val progress = MobileStudyProgress(
                total = prog.getInt("total"),
                resolved = prog.getInt("resolved"),
                mastered = prog.getInt("mastered"),
                presentations = prog.getInt("presentations"),
                presentationCap = prog.getInt("presentationCap"),
                firstPassGraded = prog.getInt("firstPassGraded"),
                firstPassCorrect = prog.getInt("firstPassCorrect"),
            )
            require(progress.total in 4..10 && progress.resolved in 0..progress.total)
            val speechRetryAfter = if (json.has("speechRetryAfter") && !json.isNull("speechRetryAfter")) {
                json.getLong("speechRetryAfter")
            } else null
            return MobileStudyLesson(
                lessonId, song, status, completionReason, current, lastAttempt,
                progress, speechRetryAfter, qualification,
            )
        }
    }
}

internal data class MobileStudySubmission(
    val attempt: MobileStudyAttempt,
    val lesson: MobileStudyLesson,
)

internal sealed class MobileStudyException(val code: String, message: String) : Exception(message)

internal class MobileStudyAuthLost(val status: Int, code: String) :
    MobileStudyException(code, "You were signed out. Sign in again.")

internal class MobileStudyAccountChanged :
    MobileStudyException("study_account_changed", "Your account changed. Sign in again.")

internal class MobileStudyAccountBlocked :
    MobileStudyException("account_blocked", "Your account is restricted. You can still listen.")

internal class MobileStudyClosed(code: String) :
    MobileStudyException(code, "This lesson can’t be opened again.")

internal class MobileStudySongGone :
    MobileStudyException("public_song_not_found", "This song is no longer here.")

internal class MobileStudyLessonNotFound(code: String) :
    MobileStudyException(code, "This lesson is no longer available.")

internal class MobileStudyInsufficientLines :
    MobileStudyException("insufficient_study_lines", "This song doesn’t have enough lines for Study yet.")

internal class MobileStudySpeechRefused(code: String, userMessage: String) :
    MobileStudyException(code, userMessage)

internal class MobileStudyUncertainSubmit(cause: Throwable? = null) :
    Exception("Your answer is being checked.", cause)

internal val MOBILE_STUDY_CLOSED_CODES = setOf(
    "study_private_v5_entry_changed",
    "study_lesson_channel_changed",
    "study_lesson_policy_unavailable",
    "study_lesson_not_bound",
    "study_lesson_binding_changed",
    "study_lesson_binding_invalid",
    "study_binding_changed",
    "study_contract_changed",
    "study_source_changed",
)

internal fun mobileStudySpeechMessage(code: String): String = when (code) {
    "speech_member_daily_limit_reached" -> "You’ve reached today’s spoken Study limit. Try again tomorrow."
    "speech_budget_exhausted" -> "Spoken Study is at capacity right now. Try again later."
    "speech_rate_limited", "study_speech_retry_later" -> "Speech checking is busy. Wait a moment and try again."
    "study_recording_too_short" -> "Record at least one second."
    "study_recording_too_long", "study_audio_too_large" -> "Record a shorter answer."
    "study_recording_unavailable" -> "Recording isn’t available right now. Your lesson is kept."
    "invalid_study_audio", "unsupported_study_audio" -> "Couldn’t read that recording. Record again."
    else -> "Speech checking isn’t available right now. Your lesson is kept."
}

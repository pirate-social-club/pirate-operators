package club.pirate.community.listener

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSessionService
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.io.IOException
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlinx.serialization.json.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.ExternalResource
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.LooperMode

private class JvmMobileKeyBackend : MobileKeyBackend {
    private var proofPair: MobileProof? = null
    private val aesKeys = ConcurrentHashMap<String, SecretKey>()

    override fun openProof(create: Boolean): MobileProof {
        if (create) {
            val gen = KeyPairGenerator.getInstance("EC").apply {
                initialize(ECGenParameterSpec("secp256r1"))
            }
            val kp = gen.generateKeyPair()
            proofPair = MobileProof(kp.private, kp.public as ECPublicKey)
        }
        return requireNotNull(proofPair)
    }

    override fun deleteProof() {
        proofPair = null
    }

    override fun openAesKey(alias: String, create: Boolean): SecretKey {
        if (create) {
            return aesKeys.computeIfAbsent(alias) {
                KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
            }
        }
        return requireNotNull(aesKeys[alias])
    }

    override fun deleteAesKey(alias: String) {
        aesKeys.remove(alias)
    }
}

private class FakeStudyRecorder(
    private val context: Context,
    private val onStopCapture: () -> MobileStudyAudioCapture,
) : MobileStudyRecorder {
    private var active = false
    private var onInterrupt: ((String) -> Unit)? = null
    var starts = 0
    var cancels = 0

    override fun start(onInterrupted: (String) -> Unit) {
        starts++
        active = true
        onInterrupt = onInterrupted
        // Simulate an in-flight temp audio file in cacheDir that must always be cleaned up.
        val dir = mobileStudyAudioCacheDir(context).apply { mkdirs() }
        File(dir, "active-capture.m4a").writeBytes(byteArrayOf(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20))
    }

    override fun stop(): MobileStudyAudioCapture {
        check(active) { "No recording active" }
        active = false
        onInterrupt = null
        purgeMobileStudyAudioCache(context)
        return onStopCapture()
    }

    override fun cancel() {
        if (active) cancels++
        active = false
        onInterrupt = null
        purgeMobileStudyAudioCache(context)
    }

    override fun isRecording(): Boolean = active
}

@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w411dp-h877dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@LooperMode(LooperMode.Mode.PAUSED)
class MobileStudyScreenTest {
    private val post = "0x" + "a".repeat(64)
    private val app get() = ApplicationProvider.getApplicationContext<Application>()
    private val pin get() = app.bundledCommunity()
    private val clock = AtomicLong(10_000L)
    private val permissionAllowed = AtomicBoolean(true)
    private val capabilityCalls = AtomicInteger(0)
    private val songCalls = AtomicInteger(0)
    private val lessonOpenCalls = AtomicInteger(0)
    private val putCount = AtomicInteger(0)
    private val getLessonCount = AtomicInteger(0)
    private val observedHtu = CopyOnWriteArrayList<String>()
    private val failNextPutAsTransport = AtomicBoolean(false)
    private val returnAssessingOnce = AtomicBoolean(false)
    private val returnBlockedOnNextStudy = AtomicBoolean(false)
    private val returnAccountChangedOnNextStudy = AtomicBoolean(false)
    private val includePrivateV5Runtime = AtomicBoolean(true)
    private lateinit var recorder: FakeStudyRecorder

    private val wallet = "0x" + "41".repeat(20)
    private val accountId = "11111111-1111-4111-8111-111111111111"
    private val authorId = "0x" + "55".repeat(32)
    private val postsContract = "0x" + "22".repeat(20)
    private val manifestDigest = "0x" + "33".repeat(32)
    private val lessonLines = listOf(
        "We sail away",
        "The tide is high",
        "We sing tonight",
        "The stars are bright",
    )

    @Volatile private var currentLessonId = "lesson_private_v5_0001"
    @Volatile private var lessonIndex = 0
    @Volatile private var lessonStatus = "active"
    @Volatile private var lessonAttemptPending = false
    @Volatile private var currentAccess = "a".repeat(64)
    @Volatile private var currentRefresh = "b".repeat(64)
    @Volatile private var lastTxState = ""
    @Volatile private var lastCode = "c".repeat(64)
    @Volatile private var sessionScope = "session:read study:private"

    private val data by lazy {
        Json.parseToJsonElement(
            requireNotNull(javaClass.getResourceAsStream("/wire-vectors.json"))
                .bufferedReader().use { it.readText() }
        ).jsonObject
    }

    private fun mp4Bytes(): ByteArray = ByteArray(256).apply {
        this[3] = 0x18
        this[4] = 'f'.code.toByte()
        this[5] = 't'.code.toByte()
        this[6] = 'y'.code.toByte()
        this[7] = 'p'.code.toByte()
        this[8] = 'M'.code.toByte()
        this[9] = '4'.code.toByte()
        this[10] = 'A'.code.toByte()
        this[11] = ' '.code.toByte()
    }

    private fun songJson(): JSONObject = JSONObject()
        .put("chainId", 6343)
        .put("postsContract", postsContract)
        .put("communityId", pin.id)
        .put("postId", post)
        .put("lyricRevision", 1)

    private fun lineJson(idx: Int): JSONObject = JSONObject()
        .put("chainId", 6343)
        .put("postsContract", postsContract)
        .put("communityId", pin.id)
        .put("postId", post)
        .put("lyricRevision", 1)
        .put("lineId", "0x" + (idx + 1).toString(16).padStart(64, '0'))
        .put("lineVersion", 1)
        .put("text", lessonLines[idx])
        .put("language", "en")
        .put("manifestDigest", manifestDigest)

    private fun attemptJson(attemptId: String, idx: Int, state: String, correct: Boolean? = null): JSONObject {
        val obj = JSONObject()
            .put("schema", "pirate.study.attempt/1")
            .put("kind", "say-it-back")
            .put("attemptId", attemptId)
            .put("line", lineJson(idx))
            .put("policy", "script_aware_token_phonetic_v5")
            .put("startedAt", 1_700_000_000_000L)
            .put("completedAt", if (state == "assessed") 1_700_000_002_000L else JSONObject.NULL)
            .put("state", state)
            .put("failure", JSONObject.NULL)
            .put("lesson", JSONObject().put("lessonId", currentLessonId).put("presentationNumber", idx + 1).put("takeNumber", 1))
            .put("recordingDurationMs", if (state == "ready") JSONObject.NULL else 1500)
            .put("qualification", "not_evaluated")
        if (correct != null) {
            obj.put(
                "grade",
                JSONObject()
                    .put("correct", correct)
                    .put("matchKind", if (correct) "exact" else "none")
                    .put("policyRevision", "script_aware_token_phonetic_v5")
                    .put("heardTranscript", lessonLines[idx]),
            )
        } else {
            obj.put("grade", JSONObject.NULL)
        }
        return obj
    }

    private fun lessonJson(lastAttempt: JSONObject? = null): JSONObject {
        val done = lessonStatus == "completed" || lessonIndex >= lessonLines.size
        val status = if (lessonStatus == "abandoned") "abandoned" else if (done) "completed" else "active"
        val current = if (status == "active") {
            JSONObject()
                .put("line", lineJson(lessonIndex))
                .put("presentationNumber", lessonIndex + 1)
                .put("takeNumber", 1)
                .put(
                    "attempt",
                    if (lessonAttemptPending) attemptJson("attempt_pending_0001", lessonIndex, "assessing")
                    else JSONObject.NULL,
                )
        } else JSONObject.NULL
        val resolved = lessonIndex.coerceAtMost(lessonLines.size)
        return JSONObject()
            .put("schema", "pirate.study.lesson/1")
            .put("kind", "say-it-back")
            .put("lessonId", currentLessonId)
            .put("song", songJson())
            .put("startedAt", 1_700_000_000_000L)
            .put("expiresAt", 9_007_199_254_740_991L)
            .put("completedAt", if (status == "completed") 1_700_000_010_000L else JSONObject.NULL)
            .put("status", status)
            .put("completionReason", if (status == "completed") "all_resolved" else if (status == "abandoned") "left" else JSONObject.NULL)
            .put("current", current)
            .put("lastAttempt", lastAttempt ?: JSONObject.NULL)
            .put(
                "progress",
                JSONObject()
                    .put("total", lessonLines.size)
                    .put("resolved", resolved)
                    .put("mastered", resolved)
                    .put("presentations", resolved)
                    .put("presentationCap", 12)
                    .put("firstPassGraded", resolved)
                    .put("firstPassCorrect", resolved),
            )
            .put("qualification", "not_evaluated")
    }

    private fun extractDpopHtu(dpopHeader: String): String {
        val payloadB64 = dpopHeader.split('.')[1]
        val payload = String(Base64.getUrlDecoder().decode(payloadB64))
        return JSONObject(payload).getString("htu")
    }

    @get:Rule(order = 0)
    val binding: ExternalResource = object : ExternalResource() {
        private val service by lazy { Robolectric.buildService(PlaybackService::class.java) }

        override fun before() {
            val ctx = app
            MobileSession.resetForTests()
            MobileStudyTestHooks.reset()
            MobileStudyTestHooks.keyBackend = JvmMobileKeyBackend()
            MobileStudyTestHooks.permissionGranted = { permissionAllowed.get() }
            MobileStudyTestHooks.clockMs = { clock.get() }
            recorder = FakeStudyRecorder(ctx) {
                MobileStudyAudioCapture(mp4Bytes(), "audio/mp4", 1_500)
            }
            MobileStudyTestHooks.recorderFactory = { recorder }
            File(ctx.noBackupFilesDir, "mobile-session").delete()
            File(ctx.noBackupFilesDir, "mobile-study-state").delete()
            purgeMobileStudyAudioCache(ctx)
            check(ctx.getSharedPreferences("listener-saves-v1", 0).edit().clear().commit())

            DebugTransport.configure = { currentPin, client ->
                fun body(group: String) = data.getValue(group).jsonArray[0].jsonObject
                    .getValue("body").toString()
                    .replace("https://alpha.example.club", currentPin.origin)
                    .replace("0x" + "1".repeat(64), currentPin.id)

                client.newBuilder().addInterceptor { chain ->
                    val req = chain.request()
                    val path = req.url.encodedPath
                    // Never send Cookie on any native mobile or Study request.
                    assertNull("Cookie must never be sent by native client", req.header("Cookie"))
                    if (path.startsWith("/api/study/") || (path.startsWith("/api/mobile/") && path != "/api/mobile/auth/start")) {
                        val dpop = requireNotNull(req.header("DPoP")) { "Missing DPoP on $path" }
                        val htu = extractDpopHtu(dpop)
                        assertFalse("RFC 9449 htu must not contain query string: $htu", '?' in htu)
                        assertFalse("RFC 9449 htu must not contain fragment: $htu", '#' in htu)
                        observedHtu.add(htu)
                    }

                    val jsonMedia = "application/json".toMediaType()
                    fun reply(code: Int, payload: String): Response = Response.Builder()
                        .request(req).code(code).protocol(Protocol.HTTP_1_1).message("fixture")
                        .body(payload.toResponseBody(jsonMedia)).build()

                    when {
                        path.endsWith("/artwork") || path == "/api/public/community/avatar.jpg" -> {
                            val image = ctx.resources.openRawResource(R.drawable.ic_launcher_foreground_bitmap).use { it.readBytes() }
                            Response.Builder().request(req).code(200).protocol(Protocol.HTTP_1_1)
                                .message("art").body(image.toResponseBody()).build()
                        }
                        path == "/.well-known/pirate-client.json" -> reply(200, body("bootstrapCases"))
                        path == "/api/public/community" -> reply(200, body("communityCases"))
                        path == "/api/public/authors" -> reply(200, body("authorsCases"))
                        path == "/api/capabilities/opening" -> {
                            capabilityCalls.incrementAndGet()
                            val runtimeField = if (includePrivateV5Runtime.get()) ""","studyRuntime":"private-v5"""" else ""
                            reply(200, """{"schema":"pirate.community-capabilities/1","signIn":true,"membership":false,"study":true$runtimeField}""")
                        }
                        path == "/api/mobile/auth/start" -> {
                            val buf = okio.Buffer()
                            req.body!!.writeTo(buf)
                            val bodyObj = JSONObject(buf.readUtf8())
                            lastTxState = bodyObj.getString("state")
                            sessionScope = bodyObj.getString("scope")
                            val txId = "d".repeat(64)
                            reply(200, JSONObject()
                                .put("transactionId", txId)
                                .put("authorizationUrl", "${currentPin.origin}/mobile/auth?tx=$txId")
                                .put("expiresIn", 300).toString())
                        }
                        path == "/api/mobile/auth/token" -> {
                            currentAccess = "e".repeat(63) + (putCount.get() % 10)
                            currentRefresh = "f".repeat(63) + (putCount.get() % 10)
                            reply(200, JSONObject()
                                .put("token_type", "DPoP")
                                .put("access_token", currentAccess)
                                .put("refresh_token", currentRefresh)
                                .put("expires_in", 300)
                                .put("refresh_expires_in", 86_400)
                                .put("scope", sessionScope).toString())
                        }
                        path == "/api/mobile/session" -> {
                            reply(200, JSONObject()
                                .put("communityId", currentPin.id)
                                .put("origin", currentPin.origin)
                                .put("accountId", accountId)
                                .put("authorId", authorId)
                                .put("wallet", wallet)
                                .put("scope", sessionScope).toString())
                        }
                        path == "/api/mobile/auth/logout" -> {
                            Response.Builder().request(req).code(204).protocol(Protocol.HTTP_1_1)
                                .message("No Content").body(ByteArray(0).toResponseBody()).build()
                        }
                        path.startsWith("/api/study/") -> {
                            assertEquals(wallet, req.header("X-Study-Account"))
                            if (returnBlockedOnNextStudy.getAndSet(false)) {
                                return@addInterceptor reply(403, """{"error":"account_blocked"}""")
                            }
                            if (returnAccountChangedOnNextStudy.getAndSet(false)) {
                                return@addInterceptor reply(409, """{"error":"study_account_changed"}""")
                            }
                            when {
                                path == "/api/study/song" -> {
                                    songCalls.incrementAndGet()
                                    reply(200, songJson().toString())
                                }
                                path == "/api/study/lessons" && req.method == "POST" -> {
                                    lessonOpenCalls.incrementAndGet()
                                    val buf = okio.Buffer()
                                    req.body!!.writeTo(buf)
                                    val obj = JSONObject(buf.readUtf8())
                                    assertEquals("private", obj.getJSONObject("publication").getString("kind"))
                                    if (!obj.optBoolean("resume", false)) {
                                        currentLessonId = "lesson_private_v5_fresh_02"
                                        lessonIndex = 0
                                        lessonStatus = "active"
                                        lessonAttemptPending = false
                                    }
                                    reply(200, lessonJson().toString())
                                }
                                path == "/api/study/lessons/$currentLessonId" && req.method == "GET" -> {
                                    getLessonCount.incrementAndGet()
                                    if (lessonAttemptPending) {
                                        // Server finished grading before Check again!
                                        lessonAttemptPending = false
                                        val gradedIdx = lessonIndex
                                        lessonIndex++
                                        val last = attemptJson("attempt_pending_0001", gradedIdx, "assessed", true)
                                        reply(200, lessonJson(last).toString())
                                    } else {
                                        reply(200, lessonJson().toString())
                                    }
                                }
                                path == "/api/study/lessons/$currentLessonId/abandon" && req.method == "POST" -> {
                                    lessonStatus = "abandoned"
                                    reply(200, lessonJson().toString())
                                }
                                path == "/api/study/lessons/$currentLessonId/attempts" && req.method == "POST" -> {
                                    val attemptId = "attempt_id_00000000${lessonIndex + 1}"
                                    val att = attemptJson(attemptId, lessonIndex, "ready")
                                    reply(200, JSONObject().put("attempt", att).put("lesson", lessonJson()).toString())
                                }
                                path.matches(Regex("/api/study/lessons/[^/]+/attempts/[^/]+/audio")) && req.method == "PUT" -> {
                                    putCount.incrementAndGet()
                                    assertEquals("audio/mp4", req.body!!.contentType().toString().substringBefore(';'))
                                    assertEquals("1500", req.header("X-Study-Duration-Ms"))
                                    if (failNextPutAsTransport.getAndSet(false)) {
                                        // Server actually accepted & graded despite lost response!
                                        lessonIndex++
                                        throw IOException("Simulated lost upload acknowledgement")
                                    }
                                    val attemptId = path.split('/')[6]
                                    if (returnAssessingOnce.getAndSet(false)) {
                                        lessonAttemptPending = true
                                        val att = attemptJson(attemptId, lessonIndex, "assessing")
                                        reply(200, JSONObject().put("attempt", att).put("lesson", lessonJson(att)).toString())
                                    } else {
                                        val gradedIdx = lessonIndex
                                        lessonIndex++
                                        val att = attemptJson(attemptId, gradedIdx, "assessed", true)
                                        reply(200, JSONObject().put("attempt", att).put("lesson", lessonJson(att)).toString())
                                    }
                                }
                                else -> reply(404, """{"error":"study_route_not_found"}""")
                            }
                        }
                        else -> reply(404, "{}")
                    }
                }.build()
            }

            val target = ComponentName(ctx, PlaybackService::class.java)
            val intent = Intent(MediaSessionService.SERVICE_INTERFACE).setComponent(target)
            shadowOf(ctx).setComponentNameAndServiceForBindService(
                target,
                requireNotNull(service.create().get().onBind(intent)),
            )
        }

        override fun after() {
            service.destroy()
            DebugTransport.configure = null
            MobileStudyTestHooks.reset()
            MobileSession.resetForTests()
        }
    }

    @get:Rule(order = 1) val ui = createAndroidComposeRule<MainActivity>()

    private fun awaitMain(timeoutMs: Long = 10_000, condition: () -> Boolean) {
        ui.waitUntil(timeoutMillis = timeoutMs) {
            shadowOf(Looper.getMainLooper()).idle()
            condition()
        }
        ui.waitForIdle()
    }

    private fun awaitText(text: String) {
        try {
            ui.waitUntil(timeoutMillis = 10_000) {
                shadowOf(Looper.getMainLooper()).idle()
                ui.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: Throwable) {
            val tree = runCatching {
                ui.onAllNodes(isRoot()).printToString()
            }.getOrElse { "tree-error: $it" }
            throw AssertionError("Timed out waiting for '$text'. Roots:\n$tree", e)
        }
        ui.waitForIdle()
    }

    private fun awaitAccountSettled() {
        if (!pin.signIn) return
        val session = MobileSession.get(app, pin)
        awaitMain(10_000) { !session.status.value.busy }
    }

    private fun awaitSheetClosed() {
        awaitMain(10_000) {
            ui.onAllNodesWithContentDescription("Close activities").fetchSemanticsNodes().isEmpty()
        }
    }

    private fun openPracticeSheet() {
        awaitAccountSettled()
        awaitSheetClosed()
        awaitText("First Song")
        val beforeCalls = capabilityCalls.get()
        ui.onNodeWithText("Practice").assertIsDisplayed().performClick()
        awaitMain(10_000) {
            ui.onAllNodesWithContentDescription("Close activities").fetchSemanticsNodes().isNotEmpty()
        }
        awaitMain(10_000) { capabilityCalls.get() > beforeCalls }
    }

    private fun awaitActivityRow(label: String) {
        val errors = listOf(
            "Couldn’t load activities.",
            "Couldn’t verify this community’s activities.",
            "No activities are available for this song.",
        )
        try {
            ui.waitUntil(timeoutMillis = 10_000) {
                shadowOf(Looper.getMainLooper()).idle()
                for (err in errors) {
                    if (ui.onAllNodesWithText(err, substring = true).fetchSemanticsNodes().isNotEmpty()) {
                        throw AssertionError("Activities sheet entered error state '$err' while waiting for '$label'")
                    }
                }
                ui.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: AssertionError) {
            throw e
        } catch (e: Throwable) {
            val tree = runCatching {
                ui.onAllNodes(isRoot()).printToString()
            }.getOrElse { "tree-error: $it" }
            throw AssertionError("Timed out waiting for activity '$label' (capabilityCalls=${capabilityCalls.get()}). Roots:\n$tree", e)
        }
        ui.waitForIdle()
    }

    @Test
    fun capabilitiesRequirePrivateV5RuntimeForNativeStudyAndStoreEnforcesAccountIsolation() {
        val wire = ListenerWire(pin)
        val v4Caps = Json.parseToJsonElement(
            """{"schema":"pirate.community-capabilities/1","signIn":true,"study":true}"""
        )
        val v4Avail = wire.activityAvailability(v4Caps, post)
        assertEquals("${pin.origin}/?study=$post", v4Avail.links[CommunityActivity.STUDY])
        assertFalse("Legacy V3/V4 without studyRuntime must not enable native private Study", v4Avail.nativePrivateStudy)

        val v5Caps = Json.parseToJsonElement(
            """{"schema":"pirate.community-capabilities/1","signIn":true,"study":true,"studyRuntime":"private-v5"}"""
        )
        val v5Avail = wire.activityAvailability(v5Caps, post)
        assertTrue(v5Avail.nativePrivateStudy)

        // Verify MobileStudyStore isolates bookmarks per accountId and wipes on account switch.
        val store = MobileStudyStore(app, pin)
        store.save("acct-1", post, "lesson_1234567890123456", null)
        assertEquals("lesson_1234567890123456", store.get("acct-1", post)?.lessonId)
        assertNull("Different account must never read previous account's Study lesson", store.get("acct-2", post))
        assertNull("Account switch must wipe previous account's Study store", store.get("acct-1", post))
    }

    @Test
    fun fullOptInPrivateStudyJourneyLifecycleRecoveryAndAuthorityLoss() {
        // When built from default signed-out alpha config (pin.study == false), Study stays on browser link.
        if (!pin.study) {
            openPracticeSheet()
            awaitActivityRow("Study")
            ui.onNodeWithText("Study").performClick()
            awaitSheetClosed()
            val intent = requireNotNull(shadowOf(app).nextStartedActivity)
            assertEquals(Intent.ACTION_VIEW, intent.action)
            assertEquals("${pin.origin}/?study=$post", intent.dataString)
            return
        }

        // 1. Legacy V3/V4 community (no studyRuntime) keeps Study on verified browser link even when pin.study == true!
        includePrivateV5Runtime.set(false)
        openPracticeSheet()
        awaitActivityRow("Study")
        ui.onNodeWithText("Study").performClick()
        awaitSheetClosed()
        val legacyIntent = requireNotNull(shadowOf(app).nextStartedActivity)
        assertEquals("${pin.origin}/?study=$post", legacyIntent.dataString)

        // 2. Private V5 community opens native Study and requires MOSS sign-in first.
        includePrivateV5Runtime.set(true)
        openPracticeSheet()
        awaitActivityRow("Study")
        ui.onNodeWithText("Study").performClick()
        awaitSheetClosed()
        awaitText("Private Study")
        ui.onNodeWithText("Sign in with MOSS").performClick()
        awaitText("Waiting for MOSS")

        // Complete the mobile callback with the issued state & code (real PKCE + ES256 DPoP!).
        val session = MobileSession.get(app, pin)
        val accepted = AtomicReference<Boolean?>(null)
        session.accept("${pin.origin}/mobile/callback?code=$lastCode&state=$lastTxState") { accepted.set(it) }
        awaitMain(10_000) { accepted.get() != null }
        assertEquals("Callback rejected: ${session.status.value}", true, accepted.get())
        awaitMain(10_000) { session.status.value.member != null || session.status.value.message != null }
        assertNotNull("Expected authenticated member after callback, got ${session.status.value}", session.status.value.member)
        assertNull("Unexpected auth error after callback: ${session.status.value.message}", session.status.value.message)

        // 3. First prompt loads directly from server.
        awaitText(lessonLines[0])
        assertTrue("Expected /api/study/song call", songCalls.get() > 0)
        assertTrue("Expected POST /api/study/lessons call", lessonOpenCalls.get() > 0)
        assertTrue(
            "Expected query-stripped RFC 9449 htu for /api/study/song",
            observedHtu.contains("${pin.origin}/api/study/song"),
        )
        // Confirm resumable lessonId is saved in encrypted MobileStudyStore with zero audio files on disk.
        assertEquals(currentLessonId, session.studyStore().get(accountId, post)?.lessonId)
        assertTrue(mobileStudyAudioCacheDir(app).listFiles().orEmpty().isEmpty())

        // 4. Denied RECORD_AUDIO permission prevents recording without opening an attempt.
        permissionAllowed.set(false)
        ui.onNodeWithText("Record").performClick()
        ui.waitForIdle()
        assertEquals(0, recorder.starts)

        // 5. Grant permission, record line 1, interrupt via ON_PAUSE -> capture aborts and cache is purged!
        permissionAllowed.set(true)
        ui.onNodeWithText("Record").performClick()
        awaitText("Stop and check")
        assertTrue(recorder.isRecording())
        ui.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
        ui.waitForIdle()
        assertFalse("ON_PAUSE must abort active capture", recorder.isRecording())
        assertTrue("Cache dir must be empty after abort", mobileStudyAudioCacheDir(app).listFiles().orEmpty().isEmpty())
        ui.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        awaitText("Recording stopped because you left Study")

        // 6. Complete line 1 normally.
        ui.onNodeWithText("Record").performClick()
        awaitText("Stop and check")
        ui.onNodeWithText("Stop and check").performClick()
        awaitText(lessonLines[1])
        awaitText("Correct")
        assertTrue(mobileStudyAudioCacheDir(app).listFiles().orEmpty().isEmpty())

        // 7. Line 2 returns assessing -> shows Check again -> GET /api/study/lessons/:id advances without re-recording!
        returnAssessingOnce.set(true)
        ui.onNodeWithText("Record").performClick()
        awaitText("Stop and check")
        ui.onNodeWithText("Stop and check").performClick()
        awaitText("Your answer is being checked")
        val putsBeforeCheckAgain = putCount.get()
        ui.onNodeWithText("Check again").performClick()
        awaitText(lessonLines[2])
        assertEquals("Check again must never re-upload audio", putsBeforeCheckAgain, putCount.get())

        // 8. Line 3 simulates lost PUT response -> client MUST call GET lesson instead of blindly re-PUTting!
        failNextPutAsTransport.set(true)
        val putsBeforeUncertain = putCount.get()
        val getsBeforeUncertain = getLessonCount.get()
        ui.onNodeWithText("Record").performClick()
        awaitText("Stop and check")
        ui.onNodeWithText("Stop and check").performClick()
        awaitText(lessonLines[3])
        assertEquals("Uncertain PUT must not blindly retry PUT", putsBeforeUncertain + 1, putCount.get())
        assertTrue("Uncertain PUT must inspect lesson via GET", getLessonCount.get() > getsBeforeUncertain)

        // 9. Line 4 completes lesson -> summary shows server counts ONLY (zero streaks, zero coins!).
        ui.onNodeWithText("Record").performClick()
        awaitText("Stop and check")
        ui.onNodeWithText("Stop and check").performClick()
        awaitText("Lesson complete")
        awaitText("Lines completed: 4 / 4")
        awaitText("First-try accuracy: 4 / 4 (100%)")
        ui.onAllNodesWithText("streak", substring = true, ignoreCase = true).assertCountEquals(0)
        ui.onAllNodesWithText("coin", substring = true, ignoreCase = true).assertCountEquals(0)
        ui.onAllNodesWithText("HARBOR", substring = true, ignoreCase = true).assertCountEquals(0)

        // 10. Activity recreation preserves resumable lessonId without retaining any audio bytes.
        ui.activityRule.scenario.recreate()
        awaitText("Lesson complete")
        assertTrue(mobileStudyAudioCacheDir(app).listFiles().orEmpty().isEmpty())

        // 11. Study again starts a fresh lesson, then account_blocked immediately masks & wipes local Study state!
        ui.onNodeWithText("Study again").performClick()
        awaitText(lessonLines[0])
        returnBlockedOnNextStudy.set(true)
        ui.onNodeWithText("Record").performClick()
        awaitText("Private Study")
        awaitText("Your account is restricted")
        assertNull("Blocked account must wipe local Study store", session.studyStore().get(accountId, post))
        assertTrue(mobileStudyAudioCacheDir(app).listFiles().orEmpty().isEmpty())
    }
}

// Mounted offline Android-to-server private Study V5 loopback E2E runner.
// Starts real communityFetch + studyV5PrivateHttp + livePrivateStudyV5 + D1 + Anvil
// over ephemeral loopback HTTPS, scaffolds an opt-in debug Study Android app, and
// executes a real Robolectric Compose UI journey against the mounted server.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { accounts, keys } from "../../harness/runtime.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { MOBILE_TX_COOKIE_NAME } from "../../packages/community/mobile-auth.ts";
import type { Env } from "../../services/runtime.ts";
import { studyOperatorRoute } from "../../services/study-operator.ts";
import type { StudyPrivateV5Env } from "../../services/study-v5-profile.ts";
import { web2FirstSongFixture } from "../../test/fixtures/web2-first-song.ts";
import { speechRepairFixture } from "../../test/karaoke-admission-repair1-fixture.ts";
import { scaffoldCommunityApp, verifyScaffoldOutput } from "../scripts/scaffold-community-app.ts";
import { generateConstantBitrateTestMp3 } from "./audio-fixture.ts";
import { createEphemeralTls } from "./tls-fixture.ts";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(E2E_DIR, "..");
const REPO_ROOT = resolve(MOBILE_ROOT, "..");
const ALPHA_DIR = join(MOBILE_ROOT, "fixtures", "communities", "alpha");
const HOST = "listener.test";
const APP_ID = "club.pirate.e2e.study";
const SOURCE_COMMIT = "1209147ccf5c751a3fc4e735b39b228eaf2b3d27";
const LYRICS = ["We sail away", "The tide is high", "We sing tonight", "The stars are bright"];

function seedFingerprint(seed: string): string {
  const bytes = createHash("sha256").update(`study-cert:${seed}`).digest();
  return [...bytes].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function mountedLoopbackKotlinTest(params: {
  readonly origin: string;
  readonly host: string;
  readonly caDerB64: string;
  readonly songTitle: string;
}): string {
  return `package club.pirate.community.listener

import android.app.Application
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Looper
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSessionService
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.junit.Assert.*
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

private class LoopbackKeyBackend : MobileKeyBackend {
    private var proof: MobileProof? = null
    private val keys = ConcurrentHashMap<String, SecretKey>()
    override fun openProof(create: Boolean): MobileProof {
        if (create) {
            val kp = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
            proof = MobileProof(kp.private, kp.public as ECPublicKey)
        }
        return requireNotNull(proof)
    }
    override fun deleteProof() { proof = null }
    override fun openAesKey(alias: String, create: Boolean): SecretKey =
        if (create) keys.computeIfAbsent(alias) { KeyGenerator.getInstance("AES").apply { init(256) }.generateKey() }
        else requireNotNull(keys[alias])
    override fun deleteAesKey(alias: String) { keys.remove(alias) }
}

private class LoopbackRecorder(private val context: Context) : MobileStudyRecorder {
    private var active = false
    private var step = 0
    override fun start(onInterrupted: (String) -> Unit) { active = true }
    override fun stop(): MobileStudyAudioCapture {
        check(active)
        active = false
        step++
        purgeMobileStudyAudioCache(context)
        val bytes = ByteArray(2048).apply {
            this[3] = 0x18
            this[4] = 'f'.code.toByte(); this[5] = 't'.code.toByte(); this[6] = 'y'.code.toByte(); this[7] = 'p'.code.toByte()
            this[8] = 'M'.code.toByte(); this[9] = '4'.code.toByte(); this[10] = 'A'.code.toByte(); this[11] = ' '.code.toByte()
            this[size - 1] = step.toByte()
        }
        return MobileStudyAudioCapture(bytes, "audio/mp4", 1500)
    }
    override fun cancel() { active = false; purgeMobileStudyAudioCache(context) }
    override fun isRecording() = active
}

@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w411dp-h877dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@LooperMode(LooperMode.Mode.PAUSED)
class MountedStudyLoopbackTest {
    private val origin = "${params.origin}"
    private val host = "${params.host}"
    private val app get() = ApplicationProvider.getApplicationContext<Application>()
    private val pin get() = app.bundledCommunity()
    private val caBytes = Base64.getUrlDecoder().decode("${params.caDerB64}")
    private val trust: X509TrustManager by lazy {
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(caBytes.inputStream()) as X509Certificate
        TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null, null); setCertificateEntry("ca", cert) })
        }.trustManagers.filterIsInstance<X509TrustManager>().single()
    }
    private val sockets by lazy { SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }.socketFactory }

    private fun connect(base: OkHttpClient): OkHttpClient = base.newBuilder()
        .proxy(Proxy.NO_PROXY)
        .dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                if (hostname != host) throw UnknownHostException("Blocked non-loopback host $hostname")
                return listOf(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)))
            }
        })
        .sslSocketFactory(sockets, trust)
        .build()

    @get:Rule(order = 0)
    val binding: ExternalResource = object : ExternalResource() {
        private val service by lazy { Robolectric.buildService(PlaybackService::class.java) }
        override fun before() {
            MobileSession.resetForTests()
            MobileStudyTestHooks.reset()
            MobileStudyTestHooks.keyBackend = LoopbackKeyBackend()
            MobileStudyTestHooks.permissionGranted = { true }
            MobileStudyTestHooks.recorderFactory = { LoopbackRecorder(app) }
            File(app.noBackupFilesDir, "mobile-session").delete()
            File(app.noBackupFilesDir, "mobile-study-state").delete()
            DebugTransport.configure = { _, base -> connect(base) }
            val target = ComponentName(app, PlaybackService::class.java)
            val intent = Intent(MediaSessionService.SERVICE_INTERFACE).setComponent(target)
            shadowOf(app).setComponentNameAndServiceForBindService(target, requireNotNull(service.create().get().onBind(intent)))
        }
        override fun after() {
            service.destroy()
            DebugTransport.configure = null
            MobileStudyTestHooks.reset()
            MobileSession.resetForTests()
        }
    }

    @get:Rule(order = 1) val ui = createAndroidComposeRule<MainActivity>()

    private fun awaitMain(timeoutMs: Long = 15_000, condition: () -> Boolean) {
        ui.waitUntil(timeoutMillis = timeoutMs) {
            shadowOf(Looper.getMainLooper()).idle()
            condition()
        }
        ui.waitForIdle()
    }

    private fun awaitText(text: String) {
        try {
            ui.waitUntil(timeoutMillis = 20_000) {
                shadowOf(Looper.getMainLooper()).idle()
                ui.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
            }
        } catch (e: Throwable) {
            val tree = runCatching { ui.onAllNodes(isRoot()).printToString() }.getOrElse { "tree-error: $it" }
            throw AssertionError("Timed out waiting for '$text'. Roots:\\n$tree", e)
        }
        ui.waitForIdle()
    }

    @Test
    fun realAndroidClientCompletesMountedPrivateStudyV5LessonOverLoopbackHttps() {
        val lines = listOf("We sail away", "The tide is high", "We sing tonight", "The stars are bright")
        val session = MobileSession.get(app, pin)
        awaitMain(15_000) { !session.status.value.busy }
        awaitText("${params.songTitle}")
        ui.onNodeWithText("Practice").assertIsDisplayed().performClick()
        awaitMain(15_000) {
            ui.onAllNodesWithContentDescription("Close activities").fetchSemanticsNodes().isNotEmpty()
        }
        awaitText("Study")
        ui.onNodeWithText("Study").performClick()
        awaitMain(15_000) {
            ui.onAllNodesWithContentDescription("Close activities").fetchSemanticsNodes().isEmpty()
        }
        awaitText("Private Study")

        // Trigger real /api/mobile/auth/start and drive real mounted browser SIWE sign-in.
        val authUrl = AtomicReference<String?>(null)
        session.begin { url -> authUrl.set(url); true }
        awaitMain(15_000) { authUrl.get() != null }
        val tx = requireNotNull(authUrl.get()).removePrefix("$origin/mobile/auth?tx=")
        val driver = connect(OkHttpClient.Builder().followRedirects(false).build())
        val callback = driver.newCall(
            Request.Builder().url("$origin/__e2e__/mobile/browser")
                .post(JSONObject().put("transactionId", tx).put("action", "approve").toString()
                    .toRequestBody("application/json".toMediaType())).build()
        ).execute().use { res ->
            assertEquals(200, res.code)
            JSONObject(requireNotNull(res.body).string()).getString("redirectUri")
        }
        val accepted = AtomicReference<Boolean?>(null)
        session.accept(callback) { accepted.set(it) }
        awaitMain(15_000) { accepted.get() != null }
        assertEquals("Callback rejected: ${'$'}{session.status.value}", true, accepted.get())
        awaitMain(15_000) { session.status.value.member != null || session.status.value.message != null }
        assertNotNull("Expected authenticated member after callback: ${'$'}{session.status.value}", session.status.value.member)
        assertNull("Unexpected auth error: ${'$'}{session.status.value.message}", session.status.value.message)

        // Complete all 4 server-graded spoken lines through the real Compose UI & real DPoP HTTP client.
        for (i in lines.indices) {
            awaitText("$i / 4 lines")
            ui.waitUntil(timeoutMillis = 20_000) {
                shadowOf(Looper.getMainLooper()).idle()
                ui.onAllNodes(hasText("Record") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
            }
            ui.onNodeWithText("Record").performClick()
            awaitText("Stop and check")
            ui.onNodeWithText("Stop and check").performClick()
        }

        awaitText("Lesson complete")
        awaitText("Lines completed: 4 / 4")
        awaitText("First-try accuracy: 4 / 4 (100%)")
        ui.onAllNodesWithText("streak", substring = true, ignoreCase = true).assertCountEquals(0)
        ui.onAllNodesWithText("coin", substring = true, ignoreCase = true).assertCountEquals(0)
        assertTrue(mobileStudyAudioCacheDir(app).listFiles().orEmpty().isEmpty())

        // Recreate activity and confirm completed lesson restores cleanly, then leave and sign out.
        ui.activityRule.scenario.recreate()
        awaitText("Lesson complete")
        ui.onNodeWithText("Continue").performClick()
        awaitText("${params.songTitle}")
        session.logout()
        awaitMain(15_000) { session.status.value.member == null && !session.status.value.busy }
    }
}
`;
}

export async function runAndroidStudyOfflineE2e(outDir: string) {
  mkdirSync(outDir, { recursive: true });
  const tls = createEphemeralTls(HOST);
  const memberWallet = privateKeyToAccount(`0x${"51".repeat(32)}`);

  // Reserve an ephemeral loopback port first so origin matches exact port.
  const server = createHttpsServer({ key: tls.serverKeyPem, cert: tls.serverCertPem });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const origin = `https://${HOST}:${port}`;
  const songTitle = "Loopback Harbor Song";

  const clientsJson = JSON.stringify([
    {
      clientId: APP_ID,
      platform: "android",
      displayName: "Loopback Study App",
      redirectUri: `${origin}/mobile/callback`,
      allowedScopes: ["session:read", "study:private"],
      androidSha256CertFingerprints: [seedFingerprint("loopback-study")],
    },
  ]);

  const mp3 = generateConstantBitrateTestMp3({ durationSeconds: 186, frequencyHz: 220, bitrateKbps: 64 });
  const audioBytes = new Uint8Array(mp3.bytes);
  const f = await web2FirstSongFixture({
    http: true,
    authorizationVersion: 2,
    origin,
    label: "Loopback Study Community",
    disableIntervalMining: true,
    mobileAppClientsJson: clientsJson,
    evidenceDirectory: join(outDir, "fixture-evidence"),
    lyrics: LYRICS.join("\n"),
    song: { title: songTitle, audio: audioBytes, instrumental: audioBytes, vocals: audioBytes },
  });
  const app = f.application;
  const config = app.configuration();
  const budget = speechRepairFixture({ communityId: config.communityId, dailyUnits: 30 });
  budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());

  try {
    for (const migration of ["0019_community_profiles.sql", "0033_mobile_auth.sql"]) {
      const sql = readFileSync(
        join(REPO_ROOT, "apps/community-wizard/infra/migrations", migration),
        "utf8",
      );
      await app.db.batch(
        sql.replace(/--[^\n]*/g, "").split(";").map((s) => s.trim()).filter(Boolean).map((s) => app.db.prepare(s)),
      );
    }

    const profile = {
      schema: "pirate.study-private-runtime/5",
      version: 5,
      chainId: 6343,
      communityId: config.communityId,
      sourceChainId: 6343,
      contract: config.postsContract,
      releaseHash: hashText("offline loopback android study e2e"),
      speechPolicyHash: hashJson(budget.policy),
    };
    const operatorEnv = {
      ...budget.env,
      PAYMENT_CHAIN_ID: "6343",
      COMMUNITY_ID: config.communityId,
      OPERATOR_ADDRESS: accounts[2].address,
      ISSUER: accounts[1].address,
      STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
    } as Env & StudyPrivateV5Env;

    let providerCalls = 0;
    const provider = {
      providerRetention: "stored" as const,
      async transcribe() {
        providerCalls++;
        for (const entry of budget.store.entries("studySpeech:")) {
          const job = entry.value as {
            receipt?: { state?: string };
            parameters?: { lessonId?: string; lineId?: string };
          };
          if (job.receipt?.state === "assessing" && job.parameters?.lessonId && job.parameters?.lineId) {
            const bound = budget.store.get<{ offer?: { source?: { lines?: Array<{ lineId: string; text: string }> } } }>(
              `studyV5PrivateBinding:${job.parameters.lessonId}`,
            );
            const found = bound?.offer?.source?.lines?.find((l) => l.lineId === job.parameters?.lineId);
            if (found && typeof found.text === "string") return { text: found.text, language: "en" };
          }
        }
        throw new Error("expected assessing studySpeech job with bound exercise text");
      },
    };

    Object.assign(app.env, budget.env, {
      STUDY_RUNTIME: "private-v5",
      STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
        schema: "pirate.community-private-practice/1",
        communityId: config.communityId,
        installationId: app.deployment.directoryProfile.installationId,
        deploymentDigest: hashJson(app.deployment),
        activities: {
          study: { kind: "private-v5", profileHash: hashJson(profile) },
          karaoke: null,
          dance: null,
        },
      }),
      MOBILE_APP_CLIENTS_JSON: clientsJson,
      KARAOKE_SERVICE_MODE: "internal",
      KARAOKE_OPERATOR_ADDRESS: accounts[2].address,
      KARAOKE_SIGNER_PRIVATE_KEY: keys[1],
      KARAOKE_PAYMENT_CHAIN_ID: "6343",
      KARAOKE_OPERATOR: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());
          return (
            (await studyOperatorRoute(new Request(input, init), operatorEnv, budget.store, provider)) ??
            new Response("not_found", { status: 404 })
          );
        },
      },
    });

    const owner = await f.login();
    const published = await f.publish(owner);
    assert.equal(published.job.phase, "published");
    await app.db.batch([
      app.db.prepare("DELETE FROM community_sessions"),
      app.db.prepare("DELETE FROM login_challenges"),
    ]);
    for (const checkPath of ["/.well-known/pirate-client.json", "/api/public/community", "/api/capabilities/opening"]) {
      const checkRes = await app.fetch(checkPath);
      assert.equal(checkRes.status, 200, `preflight ${checkPath} failed with ${checkRes.status}`);
    }
    const caps = (await (await app.fetch("/api/capabilities/opening")).json()) as { study?: boolean; studyRuntime?: string };
    assert.equal(caps.study, true, "preflight capabilities must advertise study=true");
    assert.equal(caps.studyRuntime, "private-v5", "preflight capabilities must advertise studyRuntime=private-v5");

    const trace: Array<{ method: string; path: string; status: number; hasCookie: boolean; hasAuth: boolean }> = [];
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const rawUrl = req.url ?? "/";
        const parsed = new URL(rawUrl, origin);
        if (parsed.pathname === "/__e2e__/mobile/browser" && req.method === "POST") {
          const body = await readJsonBody(req);
          const txId = String(body.transactionId ?? "");
          const pageRes = await app.fetch(`/mobile/auth?tx=${txId}`);
          const html = await pageRes.text();
          const csrf = /data-csrf="([a-f0-9]{64})"/.exec(html)![1]!;
          const txCookie = pageRes.headers.get("set-cookie")!.split(";")[0]!.trim();
          assert.ok(txCookie.startsWith(`${MOBILE_TX_COOKIE_NAME}=`));
          const chalRes = await app.fetch("/api/mobile/auth/challenge", {
            method: "POST",
            headers: { origin, cookie: txCookie, "x-csrf-token": csrf, "content-type": "application/json" },
            body: JSON.stringify({ transactionId: txId, address: memberWallet.address }),
          });
          assert.equal(chalRes.status, 200, "mounted /api/mobile/auth/challenge failed");
          const chal = (await chalRes.json()) as { id: string; message: string };
          const signature = await memberWallet.signMessage({ message: chal.message });
          const authRes = await app.fetch("/api/mobile/auth/authorize", {
            method: "POST",
            headers: { origin, cookie: txCookie, "x-csrf-token": csrf, "content-type": "application/json" },
            body: JSON.stringify({ transactionId: txId, id: chal.id, signature }),
          });
          res.writeHead(authRes.status, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(await authRes.text());
          return;
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        let bodyBuf: Buffer | undefined;
        if (req.method !== "GET" && req.method !== "HEAD") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          bodyBuf = Buffer.concat(chunks);
        }
        const response = await app.fetch(rawUrl, {
          method: req.method ?? "GET",
          headers,
          ...(bodyBuf !== undefined ? { body: new Uint8Array(bodyBuf) } : {}),
        });
        const outHeaders: Record<string, string> = {};
        response.headers.forEach((val, key) => { outHeaders[key] = val; });
        const bytes = Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, outHeaders);
        res.end(bytes);
        trace.push({
          method: req.method ?? "GET",
          path: parsed.pathname,
          status: response.status,
          hasCookie: req.headers.cookie !== undefined,
          hasAuth: req.headers.authorization !== undefined || req.headers.dpop !== undefined,
        });
      })().catch((err) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "internal_error" }));
      });
    });

    // Scaffold opt-in debug Study Android app pointing at loopback origin.
    const inputDir = join(outDir, "input");
    const generatedDir = join(outDir, "generated");
    mkdirSync(inputDir, { recursive: true });
    copyFileSync(join(ALPHA_DIR, "icon-1024.png"), join(inputDir, "icon-1024.png"));
    copyFileSync(join(ALPHA_DIR, "adaptive-foreground.png"), join(inputDir, "adaptive-foreground.png"));
    const alphaBase = JSON.parse(readFileSync(join(ALPHA_DIR, "community-app.json"), "utf8")) as Record<string, any>;
    const inputPath = join(inputDir, "community-app.json");
    writeFileSync(
      inputPath,
      JSON.stringify(
        {
          ...alphaBase,
          communityId: config.communityId,
          canonicalOrigin: origin,
          sourceCommit: SOURCE_COMMIT,
          displayName: "Loopback Study App",
          shortName: "Loop Study",
          ios: { ...alphaBase.ios, bundleId: APP_ID },
          android: { ...alphaBase.android, applicationId: APP_ID },
          legal: { supportUrl: `${origin}/support`, privacyPolicyUrl: `${origin}/privacy` },
          features: { ...alphaBase.features, signIn: true, study: true },
          mobileAuth: { callbackPath: "/mobile/callback", scopes: ["session:read", "study:private"] },
        },
        null,
        2,
      ),
    );
    scaffoldCommunityApp({ inputPath, outDir: generatedDir, platforms: ["android"] });
    verifyScaffoldOutput(generatedDir);

    const androidDir = join(generatedDir, "android");
    const testPath = join(
      androidDir,
      "app/src/testDebug/java/club/pirate/community/listener/MountedStudyLoopbackTest.kt",
    );
    writeFileSync(testPath, mountedLoopbackKotlinTest({ origin, host: HOST, caDerB64: tls.caDerB64, songTitle }));

    await new Promise<void>((resolveRun, rejectRun) => {
      const child = spawn(
        "./gradlew",
        ["--offline", "--no-daemon", "--no-configuration-cache", "--max-workers", "2",
          "-Pkotlin.compiler.execution.strategy=in-process", ":app:testDebugUnitTest", "--tests", "*.MountedStudyLoopbackTest"],
        { cwd: androidDir, stdio: "inherit" },
      );
      child.on("error", rejectRun);
      child.on("exit", (code) =>
        code === 0 ? resolveRun() : rejectRun(new Error(`MountedStudyLoopbackTest exit ${code}`)),
      );
    });

    // Verify D1 & trace invariants after the real Android Compose UI completed the lesson and logged out.
    const count = async (table: string) =>
      (await app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
    assert.equal(await count("community_sessions"), 0, "Zero web sessions allowed");
    assert.equal(await count("login_challenges"), 0, "Zero web login challenges allowed");
    if (await app.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_authorizations'").first()) {
      assert.equal(await count("learning_authorizations"), 0, "Zero V4 learning authorizations allowed");
    }
    assert.equal(trace.some((e) => e.hasCookie), false, "Android client must send zero Cookie headers");
    assert.equal(
      trace.filter((e) => e.path.startsWith("/api/public/") || e.path === "/api/feed").some((e) => e.hasAuth),
      false,
      "Public routes must carry zero Authorization or DPoP headers",
    );
    const lessonRows = (
      await app.db.prepare("SELECT state_json FROM study_lessons").all<{ state_json: string }>()
    ).results;
    assert.equal(lessonRows.length, 1);
    const savedState = JSON.parse(lessonRows[0]!.state_json) as { status: string; privateV5: { publication: { kind: string } } };
    assert.equal(savedState.status, "completed");
    assert.equal(savedState.privateV5.publication.kind, "private");
    assert.equal(providerCalls, 4);
    assert.equal(await count("mobile_access_tokens"), 0, "Logout must clear all active access tokens");
    assert.equal(budget.store.entries("intent:").length, 0);
    assert.equal(budget.store.entries("sponsor:").length, 0);

    const receipt = {
      ok: true,
      origin,
      communityId: config.communityId,
      providerCalls,
      studyRequests: trace.filter((e) => e.path.startsWith("/api/study/")).length,
      mobileAuthRequests: trace.filter((e) => e.path.startsWith("/api/mobile/")).length,
      webSessions: 0,
      financialIntents: 0,
      lessonStatus: savedState.status,
      publicationKind: savedState.privateV5.publication.kind,
    };
    writeFileSync(join(outDir, "mounted-study-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
    console.log(JSON.stringify(receipt, null, 2));
    return receipt;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    budget.close();
    await f.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("Usage: node mobile/e2e/run-android-study-offline.ts <fresh-out-dir>");
    process.exit(2);
  }
  await runAndroidStudyOfflineE2e(resolve(outDir));
}

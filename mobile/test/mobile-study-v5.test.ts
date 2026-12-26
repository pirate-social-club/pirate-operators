// Mounted integration tests for opt-in private spoken Study V5 over DPoP:
// - readStudyAudio fixed byte-offset checks (WAV chunkSize 0xC2 0x80 0x00 0x00 and MP4 ftyp)
// - Separate study:private scope negotiation, HTML disclosure, SIWE statement, and refusal of session:read
// - Real communityFetch + studyV5PrivateHttp + livePrivateStudyV5 + D1 + Anvil + deterministic speech fixture
// - Full say-it-back lesson completion, duplicate submission idempotency, uncertain recovery, abandon
// - Mid-request token/family revocation failing closed before D1 writes and before speech dispatch
// - Blocked accounts refused on /api/study/* while /api/mobile/auth/logout stays usable
// - Browser cookie compatibility on both private-v5 and legacy studyCommunityApi gateways

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { accounts, keys } from "../../harness/runtime.ts";
import { blockKey } from "../../packages/community/blocks.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import {
  MOBILE_TX_COOKIE_NAME,
  sha256Base64Url,
} from "../../packages/community/mobile-auth.ts";
import type { StudyAttempt } from "../../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
  StudySong,
} from "../../packages/study/lesson.ts";
import { StudySpeechError } from "../../packages/study/speech-transcriber.ts";
import type { Env } from "../../services/runtime.ts";
import { firstSong } from "../../services/first-song-profile.ts";
import { studyCommunityApi } from "../../services/study-community-api.ts";
import { studyOperatorRoute } from "../../services/study-operator.ts";
import { readStudyAudio } from "../../services/study-spoken.ts";
import type { StudyPrivateV5Env } from "../../services/study-v5-profile.ts";
import { web2FirstSongFixture } from "../../test/fixtures/web2-first-song.ts";
import { speechRepairFixture } from "../../test/karaoke-admission-repair1-fixture.ts";
import { privateStudyV5Fixture } from "../../test/study-private-v5-runtime-fixture.ts";

const walletMember = privateKeyToAccount(`0x${"41".repeat(32)}`);
const walletOther = privateKeyToAccount(`0x${"42".repeat(32)}`);
const ANDROID_CLIENT_ID = "club.pirate.study.listener";
const TEST_FINGERPRINT =
  "11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00";

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function randomB64url(byteLength = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** Valid WAV container whose RIFF chunkSize bytes are 0xC2 0x80 0x00 0x00 (valid 2-byte UTF-8 sequence). */
function wavFixtureWithUtf8SizeBytes(tag = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(32_970));
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  bytes.set([0xc2, 0x80, 0x00, 0x00], 4); // chunkSize = 32962 -> UTF-8 U+0080 if mis-decoded
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE" at exact byte offsets 8..11
  bytes[bytes.length - 1] = tag;
  return bytes;
}

/** Valid MP4 container with ftyp box at exact byte offsets 4..7 and multi-byte UTF-8 size prefix. */
function mp4Fixture(tag = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(2048));
  bytes.set([0x00, 0x00, 0x00, 0x18], 0);
  bytes.set([0x66, 0x74, 0x79, 0x70], 4); // "ftyp"
  bytes.set([0x4d, 0x34, 0x41, 0x20], 8); // "M4A "
  bytes[bytes.length - 1] = tag;
  return bytes;
}

interface DpopSigner {
  readonly jkt: string;
  sign(params: {
    readonly htm: "GET" | "POST" | "PUT";
    readonly htu: string;
    readonly iat: number;
    readonly ath?: string;
  }): Promise<string>;
}

async function createDpopSigner(): Promise<DpopSigner> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { kty: "EC" as const, crv: "P-256" as const, x: pub.x!, y: pub.y! };
  const jkt = await sha256Base64Url(
    JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }),
  );
  return {
    jkt,
    async sign(params) {
      const header = { typ: "dpop+jwt", alg: "ES256", jwk };
      const cleanUrl = new URL(params.htu);
      const payload = {
        jti: randomB64url(16),
        htm: params.htm,
        htu: `${cleanUrl.origin}${cleanUrl.pathname}`,
        iat: params.iat,
        ...(params.ath !== undefined ? { ath: params.ath } : {}),
      };
      const headerB64 = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
      const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signingInput),
      );
      return `${headerB64}.${payloadB64}.${b64url(sig)}`;
    },
  };
}

async function okJson<T>(response: Response): Promise<T> {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body as T;
}

async function applyMobileAuthMigration(db: D1Database) {
  const sql = await readFile(
    new URL("../../apps/community-wizard/infra/migrations/0033_mobile_auth.sql", import.meta.url),
    "utf8",
  );
  await db.batch(
    sql
      .replace(/--[^\n]*/g, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => db.prepare(s)),
  );
}

test("readStudyAudio validates container magic bytes at fixed offsets without UTF-8 length shifting", async () => {
  // 1. WAV with chunkSize bytes 0xC2 0x80 0x00 0x00 (shifts WAVE -> AVE under UTF-8 TextDecoder).
  const wav = wavFixtureWithUtf8SizeBytes(7);
  const wavParsed = await readStudyAudio(
    new Request("https://study.example/upload", {
      method: "PUT",
      headers: {
        "content-type": "audio/wav",
        "x-study-duration-ms": "1200",
      },
      body: wav,
    }),
  );
  assert.equal(wavParsed.contentType, "audio/wav");
  assert.equal(wavParsed.audio.byteLength, wav.byteLength);

  // 2. WAV with arbitrary non-UTF-8 size bytes (0xFF 0xFE 0x80 0x00).
  const rawWav = new Uint8Array(128);
  rawWav.set([0x52, 0x49, 0x46, 0x46, 0xff, 0xfe, 0x80, 0x00, 0x57, 0x41, 0x56, 0x45], 0);
  const rawWavParsed = await readStudyAudio(
    new Request("https://study.example/upload", {
      method: "PUT",
      headers: { "content-type": "audio/wav", "x-study-duration-ms": "1000" },
      body: rawWav,
    }),
  );
  assert.equal(rawWavParsed.contentType, "audio/wav");

  // 3. MP4 with multi-byte UTF-8 prefix before ftyp at exact offsets 4..7.
  const mp4Utf8Prefix = new Uint8Array(64);
  mp4Utf8Prefix.set([0xc2, 0x80, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20], 0);
  const mp4Parsed = await readStudyAudio(
    new Request("https://study.example/upload", {
      method: "PUT",
      headers: { "content-type": "audio/mp4", "x-study-duration-ms": "2000" },
      body: mp4Utf8Prefix,
    }),
  );
  assert.equal(mp4Parsed.contentType, "audio/mp4");

  // 4. Invalid magic bytes at offset 4..7 for MP4 or 8..11 for WAV must still fail closed with 415.
  const badWav = new Uint8Array(64);
  badWav.set([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x20, 0x57, 0x41, 0x56, 0x58], 0);
  await assert.rejects(
    () =>
      readStudyAudio(
        new Request("https://study.example/upload", {
          method: "PUT",
          headers: { "content-type": "audio/wav", "x-study-duration-ms": "1000" },
          body: badWav,
        }),
      ),
    (err: unknown) =>
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code: string; status: number }).code === "invalid_study_audio" &&
      (err as { code: string; status: number }).status === 415,
  );
});

test(
  "Mounted Web2 private Study V5 over DPoP enforces separate scope, full spoken lesson, retries, guards, blocks, and session isolation",
  { timeout: 120_000 },
  async (t) => {
    const f = await web2FirstSongFixture({
      lyrics:
        "We sail away\nThe tide is high\nWe sing tonight\nThe stars are bright\nWe find our way\nWe greet the day",
    });
    t.after(f.close);

    const app = f.application;
    const config = app.configuration();
    const origin = config.app.origin;
    await applyMobileAuthMigration(app.db);

    const budget = speechRepairFixture({ communityId: config.communityId, dailyUnits: 30 });
    t.after(budget.close);
    budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());

    const profile = {
      schema: "pirate.study-private-runtime/5",
      version: 5,
      chainId: 6343,
      communityId: config.communityId,
      sourceChainId: 6343,
      contract: config.postsContract,
      releaseHash: hashText("offline native private Study runtime fixture"),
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

    let heard = "";
    let speechCalls = 0;
    let loseNextSpeechAck = false;
    let speechMode: "ok" | "known_failed" | "unknown" = "ok";
    const provider = {
      providerRetention: "stored" as const,
      async transcribe() {
        speechCalls++;
        if (speechMode === "known_failed") {
          speechMode = "ok";
          throw new StudySpeechError("speech_unavailable", "known_failed");
        }
        if (speechMode === "unknown") {
          speechMode = "ok";
          throw new StudySpeechError("speech_unavailable", "unknown");
        }
        return { text: heard, language: "en" };
      },
    };

    const studyClientsJson = (scopes: readonly string[]) =>
      JSON.stringify([
        {
          clientId: ANDROID_CLIENT_ID,
          platform: "android",
          displayName: "Pirate Study Android",
          redirectUri: `${origin}/mobile/callback`,
          allowedScopes: scopes,
          androidSha256CertFingerprints: [TEST_FINGERPRINT],
        },
      ]);

    const selectedPractice = {
      schema: "pirate.community-private-practice/1",
      communityId: config.communityId,
      installationId: app.deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(app.deployment),
      activities: {
        study: { kind: "private-v5", profileHash: hashJson(profile) },
        karaoke: null,
        dance: null,
      },
    };

    Object.assign(app.env, budget.env, {
      STUDY_RUNTIME: "private-v5",
      STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify(selectedPractice),
      MOBILE_APP_CLIENTS_JSON: studyClientsJson(["session:read", "study:private"]),
      KARAOKE_SERVICE_MODE: "internal",
      KARAOKE_OPERATOR_ADDRESS: accounts[2].address,
      KARAOKE_SIGNER_PRIVATE_KEY: keys[1],
      KARAOKE_PAYMENT_CHAIN_ID: "6343",
      KARAOKE_OPERATOR: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          budget.advance(Math.floor(Date.now() / 1000) - budget.store.now());
          const req = new Request(input, init);
          const response =
            (await studyOperatorRoute(
              req,
              operatorEnv,
              budget.store,
              provider,
            )) ?? new Response("not_found", { status: 404 });
          if (loseNextSpeechAck && new URL(req.url).pathname === "/study/v5/private/speech") {
            loseNextSpeechAck = false;
            throw new Error("fixture_lost_speech_ack");
          }
          return response;
        },
      },
    });

    // Publish one song with owner session, then clear all web sessions/challenges so mobile starts clean.
    const owner = await f.login();
    const published = await f.publish(owner);
    assert.equal(published.job.phase, "published");
    const feed = await okJson<{ posts: { manifest: { postId: string } }[] }>(
      await app.fetch("/api/feed"),
    );
    const postId = feed.posts[0]!.manifest.postId;

    // Verify capabilities advertise private-v5 explicitly.
    const caps = await okJson<{ signIn: boolean; study: boolean; studyRuntime?: string }>(
      await app.fetch("/api/capabilities/opening"),
    );
    assert.equal(caps.signIn, true);
    assert.equal(caps.study, true);
    assert.equal(caps.studyRuntime, "private-v5");

    // Verify browser cookie session STILL works on studyV5PrivateHttp.
    const browserSongRes = await app.fetch(`/api/study/song?postId=${postId}`, {
      headers: {
        cookie: owner.cookie,
        "x-study-account": owner.session.mossAddress,
      },
    });
    assert.equal(browserSongRes.status, 200);

    // Clear web sessions and challenges so we can prove zero rows are created by mobile sign-in & Study.
    await app.db.batch([
      app.db.prepare("DELETE FROM community_sessions"),
      app.db.prepare("DELETE FROM login_challenges"),
    ]);

    // Helper: complete a real mobile PKCE + browser MOSS SIWE + DPoP token grant for a chosen scope.
    async function mobileSignIn(
      account: typeof walletMember,
      scope: "session:read" | "session:read study:private",
    ) {
      const dpop = await createDpopSigner();
      const state = randomB64url(32);
      const verifier = randomB64url(32);
      const startRes = await app.fetch("/api/mobile/auth/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: ANDROID_CLIENT_ID,
          redirectUri: `${origin}/mobile/callback`,
          communityId: config.communityId,
          state,
          code_challenge: await sha256Base64Url(verifier),
          code_challenge_method: "S256",
          jkt: dpop.jkt,
          scope,
        }),
      });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as {
        transactionId: string;
        authorizationUrl: string;
      };
      const authUrl = new URL(started.authorizationUrl);
      const pageRes = await app.fetch(`${authUrl.pathname}${authUrl.search}`);
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      if (scope === "session:read study:private") {
        assert.match(html, /study:private/);
        assert.match(html, /private spoken Study/i);
      } else {
        assert.doesNotMatch(html, /study:private/);
      }
      const csrf = /data-csrf="([a-f0-9]{64})"/.exec(html)![1]!;
      const txCookie = pageRes.headers.get("set-cookie")!.split(";")[0]!.trim();
      assert.ok(txCookie.startsWith(`${MOBILE_TX_COOKIE_NAME}=`));

      const chalRes = await app.fetch("/api/mobile/auth/challenge", {
        method: "POST",
        headers: {
          origin,
          cookie: txCookie,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transactionId: started.transactionId, address: account.address }),
      });
      assert.equal(chalRes.status, 200);
      const chal = (await chalRes.json()) as { id: string; message: string };
      assert.ok(chal.message.includes(`scope ${scope}`));
      const signature = await account.signMessage({ message: chal.message });

      const authRes = await app.fetch("/api/mobile/auth/authorize", {
        method: "POST",
        headers: {
          origin,
          cookie: txCookie,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ transactionId: started.transactionId, id: chal.id, signature }),
      });
      assert.equal(authRes.status, 200);
      const { redirectUri } = (await authRes.json()) as { redirectUri: string };
      const code = new URL(redirectUri).searchParams.get("code")!;

      const tokenRes = await app.fetch("/api/mobile/auth/token", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          dpop: await dpop.sign({
            htm: "POST",
            htu: `${origin}/api/mobile/auth/token`,
            iat: Math.floor(Date.now() / 1000),
          }),
        },
        body: JSON.stringify({
          grant_type: "authorization_code",
          clientId: ANDROID_CLIENT_ID,
          redirectUri: `${origin}/mobile/callback`,
          code,
          code_verifier: verifier,
        }),
      });
      assert.equal(tokenRes.status, 200);
      const grant = (await tokenRes.json()) as {
        access_token: string;
        refresh_token: string;
        scope: string;
      };
      assert.equal(grant.scope, scope);

      const sessRes = await app.fetch("/api/mobile/session", {
        method: "GET",
        headers: {
          authorization: `DPoP ${grant.access_token}`,
          dpop: await dpop.sign({
            htm: "GET",
            htu: `${origin}/api/mobile/session`,
            iat: Math.floor(Date.now() / 1000),
            ath: await sha256Base64Url(grant.access_token),
          }),
        },
      });
      assert.equal(sessRes.status, 200);
      const session = (await sessRes.json()) as {
        accountId: string;
        wallet: string;
        scope: string;
      };
      assert.equal(session.scope, scope);

      const studyCall = async (
        method: "GET" | "POST" | "PUT",
        path: string,
        opts: {
          body?: BodyInit;
          headers?: Record<string, string>;
          accountHeader?: string | null;
          cookie?: string;
        } = {},
      ) => {
        const headers: Record<string, string> = {
          authorization: `DPoP ${grant.access_token}`,
          dpop: await dpop.sign({
            htm: method,
            htu: `${origin}${path}`,
            iat: Math.floor(Date.now() / 1000),
            ath: await sha256Base64Url(grant.access_token),
          }),
          ...(opts.accountHeader === undefined
            ? { "x-study-account": session.wallet }
            : opts.accountHeader === null
              ? {}
              : { "x-study-account": opts.accountHeader }),
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
          ...(opts.headers ?? {}),
        };
        return app.fetch(path, { method, headers, ...(opts.body !== undefined ? { body: opts.body } : {}) });
      };

      return { dpop, grant, session, studyCall };
    }

    // 1. Signed-out request to /api/study/song fails with 401.
    assert.equal((await app.fetch(`/api/study/song?postId=${postId}`)).status, 401);

    // 2. session:read-only token CANNOT access /api/study/* (403 insufficient_scope).
    const readOnly = await mobileSignIn(walletMember, "session:read");
    const roSong = await readOnly.studyCall("GET", `/api/study/song?postId=${postId}`);
    assert.equal(roSong.status, 403);
    assert.deepEqual(await roSong.json(), { error: "insufficient_scope" });

    // 3. Client configured with only session:read refuses study:private at /api/mobile/auth/start.
    app.env.MOBILE_APP_CLIENTS_JSON = studyClientsJson(["session:read"]);
    const disallowedStart = await app.fetch("/api/mobile/auth/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${origin}/mobile/callback`,
        communityId: config.communityId,
        state: randomB64url(32),
        code_challenge: await sha256Base64Url(randomB64url(32)),
        code_challenge_method: "S256",
        jkt: readOnly.dpop.jkt,
        scope: "session:read study:private",
      }),
    });
    assert.equal(disallowedStart.status, 400);
    assert.deepEqual(await disallowedStart.json(), { error: "invalid_scope" });
    app.env.MOBILE_APP_CLIENTS_JSON = studyClientsJson(["session:read", "study:private"]);

    // 4. Sign in with explicit study:private consent.
    const mobile = await mobileSignIn(walletMember, "session:read study:private");

    // 5. Mixed Cookie + Authorization: DPoP is refused with 400 invalid_request.
    const mixedRes = await mobile.studyCall("GET", `/api/study/song?postId=${postId}`, {
      cookie: "__Host-community_session=" + "a".repeat(64),
    });
    assert.equal(mixedRes.status, 400);
    assert.deepEqual(await mixedRes.json(), { error: "invalid_request" });

    // 6. Missing X-Study-Account -> 400; mismatched X-Study-Account -> 409 study_account_changed.
    const missingAccount = await mobile.studyCall("GET", `/api/study/song?postId=${postId}`, {
      accountHeader: null,
    });
    assert.equal(missingAccount.status, 400);
    assert.deepEqual(await missingAccount.json(), { error: "study_account_required" });

    const wrongAccount = await mobile.studyCall("GET", `/api/study/song?postId=${postId}`, {
      accountHeader: walletOther.address,
    });
    assert.equal(wrongAccount.status, 409);
    assert.deepEqual(await wrongAccount.json(), { error: "study_account_changed" });

    // 7. Full say-it-back private Study V5 lesson using real DPoP + MP4 + UTF-8-offset WAV fixtures!
    const song = await okJson<StudySong>(
      await mobile.studyCall("GET", `/api/study/song?postId=${postId}`),
    );
    assert.equal(song.postId, postId);
    assert.equal(song.communityId, config.communityId);

    const requestId = crypto.randomUUID();
    let lesson = await okJson<StudyLesson>(
      await mobile.studyCall("POST", "/api/study/lessons", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId,
          song,
          publication: { kind: "private" },
          resume: true,
        }),
      }),
    );
    const lessonId = lesson.lessonId;
    assert.equal(lesson.status, "active");
    assert.equal(lesson.progress.total, 6);
    assert.equal(lesson.qualification, "not_evaluated");

    // GET /api/study/lessons?song=... with query string succeeds under RFC 9449 htu stripping!
    const latestRes = await mobile.studyCall(
      "GET",
      `/api/study/lessons?song=${encodeURIComponent(JSON.stringify(song))}`,
    );
    assert.equal(latestRes.status, 200);
    const latest = (await latestRes.json()) as StudyLesson;
    assert.equal(latest.lessonId, lessonId);

    let step = 0;
    while (lesson.current) {
      step++;
      assert.ok(step <= 10);
      const opened = await okJson<{ attempt: StudyAttempt; lesson: StudyLesson }>(
        await mobile.studyCall("POST", `/api/study/lessons/${lessonId}/attempts`, {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            presentationNumber: lesson.current.presentationNumber,
            takeNumber: lesson.current.takeNumber,
          }),
        }),
      );
      heard = opened.attempt.line.text;
      // Alternate between MP4 and the UTF-8-offset WAV (chunkSize 0xC2 0x80 0x00 0x00)!
      const useWav = step % 2 === 0;
      const audioBytes = useWav ? wavFixtureWithUtf8SizeBytes(step) : mp4Fixture(step);
      const contentType = useWav ? "audio/wav" : "audio/mp4";

      // On step 2, exercise lost operator acknowledgement -> attempt returns uncertain,
      // then GET /api/study/lessons/:id recovers the operator receipt without re-recording or extra provider calls!
      if (step === 2) {
        const callsBefore = speechCalls;
        loseNextSpeechAck = true;
        const uncertain = await okJson<StudyLessonSubmission>(
          await mobile.studyCall(
            "PUT",
            `/api/study/lessons/${lessonId}/attempts/${opened.attempt.attemptId}/audio`,
            {
              headers: {
                "content-type": contentType,
                "x-study-duration-ms": "1500",
              },
              body: audioBytes,
            },
          ),
        );
        assert.equal(uncertain.attempt.state, "uncertain");
        assert.equal(uncertain.lesson.status, "active");
        assert.equal(speechCalls, callsBefore + 1);
        const recovered = await okJson<StudyLesson>(
          await mobile.studyCall("GET", `/api/study/lessons/${lessonId}`),
        );
        assert.equal(recovered.lessonId, lessonId);
        assert.equal(recovered.progress.resolved, 2);
        assert.equal(speechCalls, callsBefore + 1, "recovery must not invoke speech provider again");
        lesson = recovered;
        continue;
      }

      const submitted = await okJson<StudyLessonSubmission>(
        await mobile.studyCall(
          "PUT",
          `/api/study/lessons/${lessonId}/attempts/${opened.attempt.attemptId}/audio`,
          {
            headers: {
              "content-type": contentType,
              "x-study-duration-ms": "1500",
            },
            body: audioBytes,
          },
        ),
      );
      assert.equal(submitted.attempt.state, "assessed");
      assert.equal(submitted.attempt.grade?.correct, true);
      lesson = submitted.lesson;

      // On step 1, test duplicate PUT idempotency: no extra provider call!
      if (step === 1) {
        const callsBefore = speechCalls;
        const dup = await okJson<StudyLessonSubmission>(
          await mobile.studyCall(
            "PUT",
            `/api/study/lessons/${lessonId}/attempts/${opened.attempt.attemptId}/audio`,
            {
              headers: {
                "content-type": contentType,
                "x-study-duration-ms": "1500",
              },
              body: audioBytes,
            },
          ),
        );
        assert.deepEqual(dup.attempt, submitted.attempt);
        assert.equal(speechCalls, callsBefore);
      }
    }

    assert.equal(lesson.status, "completed");
    assert.equal(lesson.progress.resolved, 6);
    assert.equal(lesson.qualification, "not_evaluated");

    // Reopen completed lesson via GET /api/study/lessons/:id.
    const reopened = await okJson<StudyLesson>(
      await mobile.studyCall("GET", `/api/study/lessons/${lessonId}`),
    );
    assert.equal(reopened.status, "completed");
    assert.equal(reopened.progress.resolved, 6);

    // 8. Start a second lesson, test known_failed refusal + unknown uncertain idempotency, then abandon cleanly.
    const lesson2 = await okJson<StudyLesson>(
      await mobile.studyCall("POST", "/api/study/lessons", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          song,
          publication: { kind: "private" },
        }),
      }),
    );
    assert.equal(lesson2.status, "active");
    const att2a = await okJson<{ attempt: StudyAttempt; lesson: StudyLesson }>(
      await mobile.studyCall("POST", `/api/study/lessons/${lesson2.lessonId}/attempts`, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          presentationNumber: lesson2.current!.presentationNumber,
          takeNumber: lesson2.current!.takeNumber,
        }),
      }),
    );
    speechMode = "known_failed";
    const refusedSub = await okJson<StudyLessonSubmission>(
      await mobile.studyCall(
        "PUT",
        `/api/study/lessons/${lesson2.lessonId}/attempts/${att2a.attempt.attemptId}/audio`,
        {
          headers: { "content-type": "audio/mp4", "x-study-duration-ms": "1200" },
          body: mp4Fixture(21),
        },
      ),
    );
    assert.equal(refusedSub.attempt.state, "unavailable");
    assert.equal(refusedSub.attempt.failure, "speech_unavailable");

    const att2b = await okJson<{ attempt: StudyAttempt; lesson: StudyLesson }>(
      await mobile.studyCall("POST", `/api/study/lessons/${lesson2.lessonId}/attempts`, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          presentationNumber: refusedSub.lesson.current!.presentationNumber,
          takeNumber: refusedSub.lesson.current!.takeNumber,
        }),
      }),
    );
    speechMode = "unknown";
    const callsBeforeUnknown = speechCalls;
    const unknownBytes = mp4Fixture(22);
    const unknownSub = await okJson<StudyLessonSubmission>(
      await mobile.studyCall(
        "PUT",
        `/api/study/lessons/${lesson2.lessonId}/attempts/${att2b.attempt.attemptId}/audio`,
        {
          headers: { "content-type": "audio/mp4", "x-study-duration-ms": "1200" },
          body: unknownBytes,
        },
      ),
    );
    assert.equal(unknownSub.attempt.state, "uncertain");
    // Re-uploading the exact same audio after unknown failure must not invoke provider a second time.
    const unknownDup = await okJson<StudyLessonSubmission>(
      await mobile.studyCall(
        "PUT",
        `/api/study/lessons/${lesson2.lessonId}/attempts/${att2b.attempt.attemptId}/audio`,
        {
          headers: { "content-type": "audio/mp4", "x-study-duration-ms": "1200" },
          body: unknownBytes,
        },
      ),
    );
    assert.equal(unknownDup.attempt.state, "uncertain");
    assert.equal(speechCalls, callsBeforeUnknown + 1);

    const abandoned = await okJson<StudyLesson>(
      await mobile.studyCall("POST", `/api/study/lessons/${lesson2.lessonId}/abandon`),
    );
    assert.equal(abandoned.status, "abandoned");

    // 9. Blocked account is immediately refused on /api/study/* (403 account_blocked),
    //    while /api/mobile/auth/logout stays usable (204).
    await app.db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(blockKey(mobile.session.accountId), JSON.stringify({ blockedAt: Date.now() }))
      .run();
    const blockedStudy = await mobile.studyCall("GET", `/api/study/song?postId=${postId}`);
    assert.equal(blockedStudy.status, 403);
    assert.deepEqual(await blockedStudy.json(), { error: "account_blocked" });

    // Unblock and verify removing study:private from MOBILE_APP_CLIENTS_JSON fails closed immediately!
    await app.db
      .prepare("DELETE FROM karaoke_state WHERE key=?")
      .bind(blockKey(mobile.session.accountId))
      .run();
    app.env.MOBILE_APP_CLIENTS_JSON = studyClientsJson(["session:read"]);
    const scopeRevokedStudy = await mobile.studyCall("GET", `/api/study/song?postId=${postId}`);
    assert.equal(scopeRevokedStudy.status, 401);
    const scopeRevokedRefresh = await app.fetch("/api/mobile/auth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await mobile.dpop.sign({
          htm: "POST",
          htu: `${origin}/api/mobile/auth/token`,
          iat: Math.floor(Date.now() / 1000),
        }),
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        clientId: ANDROID_CLIENT_ID,
        refresh_token: mobile.grant.refresh_token,
      }),
    });
    assert.equal(scopeRevokedRefresh.status, 400);
    app.env.MOBILE_APP_CLIENTS_JSON = studyClientsJson(["session:read", "study:private"]);

    // Re-block and verify logout still works (204) and kills the family for Study too!
    await app.db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(blockKey(mobile.session.accountId), JSON.stringify({ blockedAt: Date.now() }))
      .run();
    const logoutBlocked = await app.fetch("/api/mobile/auth/logout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        dpop: await mobile.dpop.sign({
          htm: "POST",
          htu: `${origin}/api/mobile/auth/logout`,
          iat: Math.floor(Date.now() / 1000),
        }),
      },
      body: JSON.stringify({
        clientId: ANDROID_CLIENT_ID,
        refresh_token: mobile.grant.refresh_token,
      }),
    });
    assert.equal(logoutBlocked.status, 204);

    // 10. Confirm ZERO web session rows, ZERO login challenges, ZERO V4 authorizations, ZERO financial intents!
    const count = async (table: string) =>
      (await app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
    assert.equal(await count("community_sessions"), 0);
    assert.equal(await count("login_challenges"), 0);
    const hasAuthTable = await app.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_authorizations'")
      .first();
    if (hasAuthTable) {
      assert.equal(await count("learning_authorizations"), 0);
    }
    assert.equal(budget.store.entries("intent:").length, 0);
    assert.equal(budget.store.entries("sponsor:").length, 0);
  },
);

test(
  "Mid-request mobile token revocation fails closed before D1 write batches and before speech dispatch, and legacy Study gateway refuses DPoP",
  { timeout: 120_000 },
  async (t) => {
    const f = await privateStudyV5Fixture(19772, { dailyUnits: 20 });
    t.after(() => f.dispose());

    await applyMobileAuthMigration(f.db);
    const origin = firstSong.origin;
    f.env.MOBILE_APP_CLIENTS_JSON = JSON.stringify([
      {
        clientId: ANDROID_CLIENT_ID,
        platform: "android",
        displayName: "Pirate Study Guard Test",
        redirectUri: `${origin}/mobile/callback`,
        allowedScopes: ["session:read", "study:private"],
        androidSha256CertFingerprints: [TEST_FINGERPRINT],
      },
    ]);

    // Seed a valid mobile account + family + access token directly via the real browser+mobile tables
    // by using mobile-auth functions against f.db.
    const { mobileAuthStart, mobileAuthBindBrowser, mobileAuthChallenge, mobileAuthAuthorize, mobileAuthToken } =
      await import("../../packages/community/mobile-auth.ts");
    const { verifyLoginOffline } = await import("../../harness/login-verifier.ts");

    const dpop = await createDpopSigner();
    const verifier = randomB64url(32);
    const context = { communityId: f.config.communityId, origin };
    const clients = JSON.parse(f.env.MOBILE_APP_CLIENTS_JSON);
    const started = await mobileAuthStart({
      db: f.db,
      context,
      clients,
      body: {
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${origin}/mobile/callback`,
        communityId: f.config.communityId,
        state: randomB64url(32),
        code_challenge: await sha256Base64Url(verifier),
        code_challenge_method: "S256",
        jkt: dpop.jkt,
        scope: "session:read study:private",
      },
      nowMs: f.clock(),
    });
    const bound = await mobileAuthBindBrowser({
      db: f.db,
      context,
      clients,
      transactionId: started.transactionId,
      cookieHeader: null,
      nowMs: f.clock(),
    });
    const txCookie = bound.setCookie!.split(";")[0]!;
    const chal = await mobileAuthChallenge({
      db: f.db,
      context,
      clients,
      cookieHeader: txCookie,
      csrfHeader: bound.csrfToken,
      body: { transactionId: started.transactionId, address: walletMember.address },
      nowMs: f.clock(),
    });
    const sig = await walletMember.signMessage({ message: chal.message });
    const authorized = await mobileAuthAuthorize({
      db: f.db,
      context,
      clients,
      cookieHeader: txCookie,
      csrfHeader: bound.csrfToken,
      body: { transactionId: started.transactionId, id: chal.id, signature: sig },
      verifyLogin: verifyLoginOffline,
      now: f.clock,
    });
    const code = new URL(authorized.redirectUri).searchParams.get("code")!;
    const grant = await mobileAuthToken({
      db: f.db,
      context,
      clients,
      dpopHeader: await dpop.sign({
        htm: "POST",
        htu: `${origin}/api/mobile/auth/token`,
        iat: Math.floor(f.clock() / 1000),
      }),
      body: {
        grant_type: "authorization_code",
        clientId: ANDROID_CLIENT_ID,
        redirectUri: `${origin}/mobile/callback`,
        code,
        code_verifier: verifier,
      },
      nowMs: f.clock(),
    });

    const dpopHeaders = async (method: "GET" | "POST" | "PUT", urlPath: string) => ({
      authorization: `DPoP ${grant.access_token}`,
      dpop: await dpop.sign({
        htm: method,
        htu: `${origin}${urlPath}`,
        iat: Math.floor(f.clock() / 1000),
        ath: await sha256Base64Url(grant.access_token),
      }),
      "x-study-account": walletMember.address.toLowerCase(),
    });

    // 1. Legacy studyCommunityApi (without privateV5) MUST refuse DPoP with 401 session_required.
    await assert.rejects(
      () =>
        studyCommunityApi(
          new Request(`${origin}/api/study/song?postId=${f.config.communityId}`, {
            method: "GET",
            headers: { authorization: `DPoP ${grant.access_token}` },
          }),
          { env: f.env, db: f.db, config: f.config, reads: f.ports.publicReads!, now: f.clock },
          context,
          new Headers(),
        ),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string; status: number }).code === "session_required" &&
        (err as { code: string; status: number }).status === 401,
    );

    // 2. Get song & start lesson via studyV5PrivateHttp, then test mid-request revocation before D1 write!
    const songRes = await f.call(`/api/study/song?postId=${(await f.song(await f.login())).postId}`, {
      headers: await dpopHeaders("GET", "/api/study/song"),
    });
    const song = await okJson<StudySong>(songRes);

    // Start one lesson normally so we can also test mid-request revocation before speech dispatch.
    const startedLesson = await okJson<StudyLesson>(
      await f.call("/api/study/lessons", {
        method: "POST",
        headers: {
          ...(await dpopHeaders("POST", "/api/study/lessons")),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          song,
          publication: { kind: "private" },
        }),
      }),
    );
    const openedAttempt = await okJson<{ attempt: StudyAttempt; lesson: StudyLesson }>(
      await f.call(`/api/study/lessons/${startedLesson.lessonId}/attempts`, {
        method: "POST",
        headers: {
          ...(await dpopHeaders("POST", `/api/study/lessons/${startedLesson.lessonId}/attempts`)),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          presentationNumber: startedLesson.current!.presentationNumber,
          takeNumber: startedLesson.current!.takeNumber,
        }),
      }),
    );

    // Revoke token family inside beforeBatch right before the INSERT into study_lessons -> SQL fence MUST abort!
    let revokedInBatch = false;
    f.beforeBatch(async (sql) => {
      if (!revokedInBatch && sql.some((s) => s.includes("INSERT INTO study_lessons"))) {
        revokedInBatch = true;
        await f.db
          .prepare("UPDATE mobile_token_families SET revoked_at=? WHERE revoked_at IS NULL")
          .bind(f.clock())
          .run();
      }
    });
    const lessonsBefore = (
      await f.db.prepare("SELECT COUNT(*) AS n FROM study_lessons").first<{ n: number }>()
    )!.n;
    const fencedWrite = await f.call("/api/study/lessons", {
      method: "POST",
      headers: {
        ...(await dpopHeaders("POST", "/api/study/lessons")),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        song,
        publication: { kind: "private" },
      }),
    });
    assert.equal(revokedInBatch, true);
    assert.equal(fencedWrite.status, 409);
    const lessonsAfter = (
      await f.db.prepare("SELECT COUNT(*) AS n FROM study_lessons").first<{ n: number }>()
    )!.n;
    assert.equal(lessonsAfter, lessonsBefore, "SQL fence must abort lesson INSERT when family is revoked");

    // Un-revoke family, then revoke mid-request during PUT .../audio right before speech dispatch!
    f.beforeBatch(async () => {});
    await f.db.prepare("UPDATE mobile_token_families SET revoked_at=NULL").run();
    let revokedBeforeSpeech = false;
    f.beforeBatch(async (sql) => {
      if (!revokedBeforeSpeech && sql.some((s) => s.includes("UPDATE study_attempts"))) {
        revokedBeforeSpeech = true;
        await f.db
          .prepare("UPDATE mobile_token_families SET revoked_at=? WHERE revoked_at IS NULL")
          .bind(f.clock())
          .run();
      }
    });
    const callsBefore = f.calls();
    const audioPath = `/api/study/lessons/${startedLesson.lessonId}/attempts/${openedAttempt.attempt.attemptId}/audio`;
    const speechRevoked = await f.call(audioPath, {
      method: "PUT",
      headers: {
        ...(await dpopHeaders("PUT", audioPath)),
        "content-type": "audio/mp4",
        "x-study-duration-ms": "1500",
      },
      body: mp4Fixture(9),
    });
    assert.equal(revokedBeforeSpeech, true);
    assert.equal(speechRevoked.status, 409);
    assert.equal(f.calls(), callsBefore, "revoked session must never dispatch to speech provider");
  },
);

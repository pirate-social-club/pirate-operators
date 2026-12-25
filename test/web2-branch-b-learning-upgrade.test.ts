/** What a Branch B upgrade to Study grader v5 and automatic Karaoke timing
 * does for a community that was already practising.
 *
 * Written against these failures: the upgraded database still refuses v5; v4
 * history is lost, changed or re-graded; a provider's split dropped-g word
 * still fails the learner; Rewards ignore a v5 lesson; Song 1 is never timed;
 * a missing key, an absent host, a refusal or a restart spends its one
 * alignment or buys a second. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Miniflare } from "miniflare";
import type { Address, Hex } from "viem";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import { listenCommunitySpeech } from "../deploy/linux/community-speech-socket.ts";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import { fixtureWebmOpus } from "./fixtures/study-audio.ts";
import type { Web2PreMigrationBackupManifest } from "../deploy/linux/web2-append-only-backup.ts";
import type { CompletedWeb2UpgradeReceipt } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
} from "../harness/karaoke-elevenlabs-simulator.ts";
import {
  CommunityError,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
  StudySong,
} from "../packages/study/lesson.ts";
import {
  alignmentRequestMessage,
  type AlignmentRequest,
} from "../services/karaoke-song.ts";
import {
  web2SimulatedSongRewardSources,
  web2StudyRewardSourceHash,
} from "../services/web2-song-rewards.ts";
import { MAINTENANCE_TICK_PATH } from "./fixtures/disposable-web2-maintenance.ts";
import {
  createBranchBInstallation,
  SONG_LYRICS,
  type BranchBInstallation,
} from "./fixtures/web2-branch-b-installation.ts";
import { runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

const V4 = "script_aware_token_phonetic_v4";
const V5 = "script_aware_token_phonetic_v5";

/** The host's ElevenLabs connection: no key saved, and no answers, until set. */
async function speechHost(t: TestContext, f: BranchBInstallation) {
  const host = {
    key: "",
    heard: "",
    alignments: 0,
    async align(_text: string): Promise<Response> {
      throw new Error("unexpected_alignment");
    },
  };
  const listener = await listenCommunitySpeech(
    f.readbackKeyFile,
    communitySpeechService({
      vault: {
        async useApiKey(use) {
          if (!host.key)
            throw new CommunityError("speech_credential_missing", 409);
          return use(host.key);
        },
      },
      async send(request) {
        assert.equal(request.headers.get("xi-api-key"), host.key);
        const form = await request.formData();
        if (new URL(request.url).pathname === "/v1/speech-to-text")
          return Response.json({ text: host.heard });
        host.alignments++;
        return host.align(String(form.get("text")));
      },
    }),
  );
  t.after(() => listener.close());
  return host;
}

async function database(f: BranchBInstallation, write = false) {
  for (const name of await readdir(f.dirs.database, { recursive: true })) {
    if (!name.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(f.dirs.database, name), {
      readOnly: !write,
    });
    if (
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='song_alignments'")
        .get()
    )
      return db;
    db.close();
  }
  throw new Error("application_database_missing");
}
/** What the running application has stored, read beside it. */
async function rows<T>(f: BranchBInstallation, sql: string) {
  const db = await database(f);
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row })) as T[];
  } finally {
    db.close();
  }
}
const alignments = (f: BranchBInstallation) =>
  rows<{ post_id: string; state: string; started_at: number | null }>(
    f,
    "SELECT * FROM song_alignments",
  );
const attempts = (f: BranchBInstallation) =>
  rows<{ attempt_id: string; policy: string; grade_json: string }>(
    f,
    "SELECT * FROM study_attempts ORDER BY attempt_id",
  );

async function read(f: BranchBInstallation, path: string, cookie?: string) {
  const response = await f.call(path, cookie ? { headers: { cookie } } : {});
  return {
    status: response.status,
    body: JSON.parse(response.body.toString("utf8")) as Record<string, any>,
  };
}
/** One maintenance tick, as the scheduler gives the application. */
async function tick(f: BranchBInstallation) {
  const response = await f.call(MAINTENANCE_TICK_PATH, {
    method: "POST",
    body: "{}",
  });
  assert.equal(response.status, 204, response.body.toString("utf8"));
}
async function upgrade(f: BranchBInstallation) {
  const upgraded = await runOperatorCli(await f.writeOperation(), "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
}
async function successorId(f: BranchBInstallation) {
  const running = (await f.docker.readState()).containers.filter(
    (row) => row.State.Running,
  );
  assert.equal(running.length, 1);
  return running[0]!.Id;
}
/** The control service brings a stopped generation 5 back. */
async function resume(f: BranchBInstallation) {
  const service = await f.restartControlService(f.gen5Bootstrap, f.gen5Policy);
  await service.close();
}

/** The application does a job once a minute, however often a tick comes. A
 * restarted one does every job on its first tick. */
async function restart(f: BranchBInstallation) {
  await f.stopContainer(await successorId(f));
  await resume(f);
}

test(
  "a Branch B upgrade keeps v4 Study history, grades and rewards new Study under v5, and times Song 1 for Karaoke exactly once",
  { timeout: 900_000 },
  async (t) => {
    const f = await createBranchBInstallation(t);
    const before = await f.observe();
    const history = await attempts(f);
    assert.deepEqual(
      history.map((row) => row.policy),
      [V4, V4],
    );
    assert.deepEqual(await alignments(f), []);
    const refusesV5 = await database(f, false);
    const check = refusesV5
      .prepare("SELECT sql FROM sqlite_master WHERE name='study_attempts'")
      .get() as { sql: string };
    refusesV5.close();
    assert(!check.sql.includes(V5), "generation 4 stores only v4 and older");

    await upgrade(f);

    const finished = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
      join(f.dirs.plan, "web2-upgrade-completed.json"),
    );
    const manifest = JSON.parse(
      await readFile(finished.backupManifestPath!, "utf8"),
    ) as Web2PreMigrationBackupManifest;
    assert.deepEqual(
      manifest.appendedMigrations.map((migration) => migration.name),
      ["0028_study_grader_v5.sql"],
    );
    assert.deepEqual(await attempts(f), history);
    assert.deepEqual(await f.observe(), before);

    await t.test(
      "Song 1 is timed once, whatever goes wrong first",
      async (t) => {
        const karaoke = () =>
          read(f, `/api/public/posts/${f.song.postId}/karaoke`);
        // The application can be up before the control service that holds the key.
        await tick(f);
        assert.deepEqual(await alignments(f), []);

        // Then the host is up, but nobody has saved a key.
        const host = await speechHost(t, f);
        await restart(f);
        await tick(f);
        assert.equal(host.alignments, 0);
        assert.deepEqual(await alignments(f), []);
        assert.equal((await karaoke()).status, 404);

        // ElevenLabs does not accept the first key that is saved. Nothing was
        // restarted for that key: the application asks within the minute.
        host.key = "fixture-elevenlabs-key-mistyped";
        host.align = async () => new Response(null, { status: 401 });
        await delay(46_000);
        await f.freshSafeBlock();
        await tick(f);
        assert.equal(host.alignments, 1);
        assert.deepEqual(
          (await alignments(f)).map((row) => row.state),
          ["planned"],
        );
        // It is not asked again straight away, not even after a restart.
        await restart(f);
        await tick(f);
        assert.equal(host.alignments, 1);

        // A quarter of an hour later, with the key put right and after a
        // restart, two ticks overlap.
        host.key = "fixture-elevenlabs-key";
        await f.stopContainer(await successorId(f));
        const db = await database(f, true);
        db.exec("UPDATE song_alignments SET started_at=started_at-900000");
        db.close();
        await resume(f);
        host.align = async (text) =>
          Response.json(
            simulatedAlignment(text, { ...DEFAULT_ALIGNMENT, charMs: 30 }),
          );
        await Promise.all([tick(f), tick(f)]);
        assert.equal(host.alignments, 2);
        const [timed, ...others] = await alignments(f);
        assert.deepEqual(others, []);
        assert.equal(timed!.state, "complete");
        assert.equal(timed!.post_id, f.song.postId);

        const song = await karaoke();
        assert.equal(song.status, 200, JSON.stringify(song.body));
        const lines = (song.body.manifest ?? song.body).lines as Array<{
          text: string;
          startMs: number;
          endMs: number;
        }>;
        assert.deepEqual(
          lines.map((line) => line.text),
          SONG_LYRICS,
        );
        assert(lines.every((line) => line.endMs > line.startMs));

        // Nothing sends it again: not more ticks, a restart, or the operator.
        await tick(f);
        await restart(f);
        await Promise.all([tick(f), tick(f)]);
        await f.freshSafeBlock();
        const vocal = (
          await rows<{ sha256: Hex }>(
            f,
            "SELECT sha256 FROM media_stems WHERE slot='vocals'",
          )
        )[0]!.sha256;
        const request: AlignmentRequest = {
          schema: "pirate.song-alignment-request/1",
          communityId: f.song.manifest.communityId as Hex,
          postId: f.song.postId,
          lyricsRevision: f.song.lyrics.revision,
          lyricsSha256: hashJson(f.song.lyrics) as Hex,
          vocalSha256: vocal,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        };
        const asked = await f.call("/api/operator/song-alignment", {
          method: "POST",
          headers: { origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({
            request,
            signature: await f.hosted.accounts.controller.signMessage({
              message: alignmentRequestMessage(request),
            }),
          }),
        });
        assert.equal(asked.status, 200, asked.body.toString("utf8"));
        assert.equal(JSON.parse(asked.body.toString("utf8")).state, "complete");
        assert.equal(host.alignments, 2);
        assert.deepEqual(await alignments(f), [timed]);
      },
    );

    await t.test("a new lesson is graded and rewarded under v5", async (t) => {
      const host = await speechHost(t, f);
      host.key = "fixture-elevenlabs-key";
      const headers = {
        origin: f.origin,
        cookie: f.member.cookie,
        "x-csrf-token": f.member.csrf,
        "x-study-account": f.member.wallet,
      };
      const write = async <T>(
        path: string,
        body: string | Uint8Array,
        method = "POST",
        extra: Record<string, string> = { "content-type": "application/json" },
      ) => {
        const response = await f.call(path, {
          method,
          headers: { ...headers, ...extra },
          body,
        });
        const value = JSON.parse(response.body.toString("utf8")) as T;
        assert.equal(response.status, 200, JSON.stringify(value));
        return value;
      };
      const song = await f.call(`/api/study/song?postId=${f.song.postId}`, {
        headers,
      });
      assert.equal(song.status, 200, song.body.toString("utf8"));
      const opensAt = Date.now() - 1000;
      let lesson = await write<StudyLesson>(
        "/api/study/lessons",
        JSON.stringify({
          requestId: randomUUID(),
          song: JSON.parse(song.body.toString("utf8")) as StudySong,
          publication: { kind: "private" },
        }),
      );
      const base = `/api/study/lessons/${lesson.lessonId}`;
      const said = new Map<string, string>();
      while (lesson.current) {
        const { attempt } = await write<{ attempt: StudyAttempt }>(
          `${base}/attempts`,
          JSON.stringify({
            presentationNumber: lesson.current.presentationNumber,
            takeNumber: lesson.current.takeNumber,
          }),
        );
        // What a provider writes down when somebody sings the line correctly.
        host.heard = attempt.line.text
          .replace("nothin'", "nothing")
          .replace("jazzin'", "jazz and");
        said.set(attempt.line.text, host.heard);
        const audio = fixtureWebmOpus(1000, 1, { minBytes: 40_000 });
        const submitted = await write<StudyLessonSubmission>(
          `${base}/attempts/${attempt.attemptId}/audio`,
          audio,
          "PUT",
          { "content-type": "audio/webm", "x-study-duration-ms": "1000" },
        );
        assert.equal(submitted.attempt.state, "assessed");
        assert.equal(submitted.attempt.grade?.policyRevision, V5);
        assert.equal(submitted.attempt.grade?.correct, true, host.heard);
        lesson = submitted.lesson;
      }
      assert.equal(lesson.status, "completed");
      assert.equal(
        said.get(SONG_LYRICS[1]!),
        SONG_LYRICS[1]!.replace("nothin'", "nothing"),
      );
      assert.equal(
        said.get(SONG_LYRICS[2]!),
        SONG_LYRICS[2]!.replace("jazzin'", "jazz and"),
      );

      // Beside the new v5 attempts, v4's are the rows they always were.
      const all = await attempts(f);
      const old = all.filter((row) => row.policy === V4);
      assert.deepEqual(old, history);
      assert.equal(all.length, old.length + SONG_LYRICS.length);
      assert(all.every((row) => old.includes(row) || row.policy === V5));

      // The operator signed the v5 result, and a Study offer pays it.
      await f.stopContainer(await successorId(f));
      const mf = new Miniflare({
        modules: true,
        script: "export default { fetch() { return new Response(); } }",
        compatibilityDate: "2026-08-06",
        d1Databases: { DB: `database-${f.durableScope}` },
        d1Persist: f.dirs.database,
      });
      try {
        const db = (await mf.getD1Database("DB")) as unknown as D1Database;
        const sourceHash = web2StudyRewardSourceHash({
          communityId: f.song.manifest.communityId,
          profileHash: f.studyProfileHash,
          operatorAddress: f.owner.wallet,
          signatureChainId: 6343,
        });
        const wallet = "0x" + "72".repeat(20);
        const qualifiers = await web2SimulatedSongRewardSources({
          db,
          config: {
            chainId: 6343,
            postsContract: f.song.manifest.postsContract,
            communityId: f.song.manifest.communityId,
          } as CommunityConfig,
          profile: {
            schema: "pirate.manual-rewards/1",
            programId: hashText("branch-b-v5"),
            mode: "simulated",
            chainId: 6343,
            token: wallet,
            decimals: 6,
            operatorWallet: f.owner.wallet,
            payoutWallet: wallet,
            ticketWallet: wallet,
            veryAppId: "branch-b-v5",
            rpcUrl: "https://reward-chain.test/rpc",
            resultSourceHash: hashText("branch-b-karaoke-source"),
          } as RewardsProfile,
          study: {
            sourceHash,
            profileHash: f.studyProfileHash,
            operatorAddress: f.owner.wallet as Address,
            signatureChainId: 6343,
          },
          prizeUsdcAtomic: "10000000",
        }).qualifiers({
          offerId: "offer_branch_b_v5",
          drawingId: "1",
          songKey: f.songKey,
          opensAt,
          cutoffAt: Date.now() + 1000,
          purchaseHash: hashText("branch-b-purchase"),
          ticketIds: ["1"],
          resultSources: [sourceHash],
        });
        assert.deepEqual(
          qualifiers.map((entry) => [entry.accountId, entry.wallet]),
          [[f.member.accountId, f.member.wallet]],
        );
        const signed = await db
          .prepare(
            "SELECT json_extract(value,'$.result.body.graderRevision') AS grader FROM karaoke_state WHERE key GLOB 'studyV5RewardResult:*'",
          )
          .all<{ grader: string }>();
        assert.deepEqual(signed.results, [{ grader: V5 }]);
      } finally {
        await mf.dispose();
      }
    });
  },
);

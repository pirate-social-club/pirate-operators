// Dance is on for every published song without the controller asking for it.
// Real publication queue, scheduler, HTTP routes, D1 and local chain; the
// catalog providers and IPFS are the fixture's explicit simulations.
//
// Ways this can fail:
// - a published song waits for a controller click, or only the first song gets Dance;
// - a repeat, a race or a restart writes a second selection or changes the first;
// - a song published before the upgrade, or whose first attempt was lost, never gets Dance;
// - a tick works on a waiting song while another is being published or a Live
//   broadcast is on, takes more than one at a time, or waits for good on a job
//   that is itself waiting for a person;
// - a song whose audio Dance cannot use is fetched again on every tick;
// - an MP3 that is not 48 kHz is refused, or its dance is cut at the wrong time;
// - the receipt of a 48 kHz song changes, which would break saved selections;
// - a community that did not choose Dance gets Dance state;
// - someone other than the controller switches a song;
// - off still admits new takes, breaks a take already started, or is undone by a tick;
// - on does not bring back the same selection;
// - the public verdict list is refused before Dance has started, or because the
//   policy changed; new takes are admitted under a policy that differs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { sha256 } from "viem";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import type {
  MediaRecord,
  PublishedMediaSong,
} from "../packages/community-media/contracts.ts";
import { FFmpegMediaProcessor } from "../packages/community-media/ffmpeg.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { communityScheduled } from "../services/community-application.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { probeDanceSongAudio } from "../services/dance-song-projection.ts";
import { keptSongProofs } from "../services/kept-song-proof.ts";
import { ChainUnreachable } from "../services/public-chain-watch.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import {
  web2Controller,
  web2Other,
} from "./fixtures/web2-first-song-chain.ts";

type Signer = typeof web2Controller;
const exec = promisify(execFile);

const songOf = (audio: Uint8Array<ArrayBuffer>) => ({
  title: "Dance song",
  audio,
  instrumental: audio,
  vocals: audio,
});
/** 128 kbit/s MP3 frames at 48 kHz, 24 ms each; 38.4 seconds by default. */
function song48k(frames = 1600) {
  const audio = new Uint8Array(frames * 384);
  for (let i = 0; i < frames; i++) audio.set([0xff, 0xfb, 0x94, 0], i * 384);
  return songOf(audio);
}

async function danceCommunity(
  options: Parameters<typeof web2FirstSongFixture>[0] = {},
) {
  const f = await web2FirstSongFixture(options);
  try {
    const { env, deployment, configuration, db, fetch } = f.application,
      config = configuration();
    for (const path of [
      "apps/community-wizard/infra/migrations/0015_community_media.sql",
      "packages/dance/schema.sql",
      "apps/community-wizard/infra/migrations/0022_dance_private_practice.sql",
    ])
      await db.batch(
        (await readFile(path, "utf8"))
          .replace(/^--.*$/gm, "")
          .split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
          .map((sql) => sql.trim())
          .filter(Boolean)
          .map((sql) => db.prepare(sql)),
      );
    const terms = "Private practice terms.";
    const policy = (rubricText: string): DancePrivatePolicyV2 => ({
      version: "pirate.dance-private-policy/2",
      configurationRevision: config.configurationRevision,
      rulesEpoch: 0,
      mediaEpoch: 0,
      captureTtlMs: 600_000,
      consent: {
        version: "private-review-v2",
        termsHash: hashText(terms),
        publicityPolicyHash: hashText("publicity"),
        text: terms,
        admission: "admitted",
      },
      rulesDocument: "rules",
      rubricText,
      mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
    });
    /** Install the community with or without Dance. */
    const install = (dance: DancePrivatePolicyV2 | null) =>
      Object.assign(env, {
        DANCE_PRIVATE_V2_INPUTS: dance
          ? {
              policy: dance,
              renderer: {
                fetch: async () => new Response("unused", { status: 503 }),
              },
            }
          : undefined,
        COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
          schema: "pirate.community-private-practice/1",
          communityId: config.communityId,
          installationId: deployment.directoryProfile.installationId,
          deploymentDigest: hashJson(deployment),
          activities: {
            study: null,
            karaoke: null,
            dance: dance
              ? { kind: "private-v2", policyHash: hashJson(dance) }
              : null,
          },
        }),
      });
    async function signIn(account: Signer) {
      const headers = {
        origin: deployment.origin,
        "content-type": "application/json",
      };
      const challenge = (await (
        await fetch("/api/auth/challenge", {
          method: "POST",
          headers,
          body: JSON.stringify({ address: account.address }),
        })
      ).json()) as { id: string; message: string };
      const verified = await fetch("/api/auth/verify", {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: challenge.id,
          signature: await account.signMessage({ message: challenge.message }),
        }),
      });
      assert.equal(verified.status, 200, await verified.clone().text());
      const cookie = verified.headers.get("set-cookie")!.split(";")[0]!,
        { csrf } = (await verified.json()) as { csrf: string },
        accountId = await db
          .prepare(
            "SELECT account_id FROM credential_bindings WHERE lower(subject)=lower(?)",
          )
          .bind(account.address)
          .first<string>("account_id");
      const auth = { cookie, "x-dance-account": accountId! };
      return {
        get: (path: string) => fetch(path, { headers: auth }),
        post: (path: string, body: unknown) =>
          fetch(path, {
            method: "POST",
            headers: { ...auth, ...headers, "x-csrf-token": csrf },
            body: JSON.stringify(body),
          }),
      };
    }
    return {
      ...f,
      policy,
      install,
      signIn,
      tick: () => communityScheduled(env),
      count: async (table: string) =>
        (await db
          .prepare(`SELECT count(*) AS n FROM ${table}`)
          .first<number>("n"))!,
      selections: async () =>
        (
          await db
            .prepare(
              "SELECT song_key,reference_id,offer_id,revision,body_json FROM dance_host_selections",
            )
            .all<Record<string, unknown>>()
        ).results,
      async posted() {
        const feed = (await (await fetch("/api/feed")).json()) as {
          posts: { manifest: { postId: `0x${string}` } }[];
        };
        return feed.posts[0]!.manifest.postId;
      },
      songKey: (postId: `0x${string}`) =>
        songKeyOf({
          chainId: 6343,
          posts: config.postsContract,
          communityId: config.communityId,
          postId,
        }),
      capabilities: async () =>
        (await (await fetch("/api/capabilities")).json()) as {
          dance?: { version: string };
          danceSongs?: { off: string[]; unsupported: string[] };
        },
      async verdicts() {
        const response = await fetch("/api/public/dance/verdicts");
        return { status: response.status, body: await response.json() };
      },
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

test(
  "publishing a song turns Dance on by itself, and only the controller can turn it off and on",
  { timeout: 300_000 },
  async (t) => {
    const f = await danceCommunity({ song: song48k() });
    t.after(f.close);
    const policy = f.policy("Stay on the beat.");
    f.install(policy);

    // Before the first song there is nothing to list, which is not an error.
    assert.equal(await f.count("dance_host_context"), 0);
    assert.deepEqual(await f.verdicts(), {
      status: 200,
      body: {
        version: "pirate.dance-public-verdicts/1",
        communityId: f.communityId,
        items: [],
      },
    });
    assert.equal(await f.count("dance_host_context"), 0);

    await f.publish(await f.login());
    const postId = await f.posted(),
      songKey = f.songKey(postId),
      selected = await f.selections();
    assert.deepEqual(
      selected.map((row) => [row.song_key, row.reference_id, row.offer_id, row.revision]),
      [[songKey, "", "", 1]],
    );
    assert.equal((await f.capabilities()).dance?.version, "pirate.dance-capability/2");
    assert.equal((await f.capabilities()).danceSongs, undefined);

    await Promise.all([f.tick(), f.tick()]);
    assert.deepEqual(await f.selections(), selected);

    const learner = await f.signIn(web2Other as Signer),
      controller = await f.signIn(web2Controller);
    const catalogue = async () => {
      const response = await learner.get(`/api/dance/catalogue?songKey=${songKey}`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as {
        choices: Record<string, unknown>[];
        consent: { version: string; termsHash: string; publicityPolicyHash: string };
      };
    };
    const open = await catalogue();
    assert.equal(open.choices.length, 1);
    const choice = open.choices[0]!;
    const take = (commandId: string) =>
      learner.post("/api/dance/captures", {
        version: "pirate.dance-capture-request/2",
        commandId,
        target: {
          communityId: choice.communityId,
          songKey: choice.songKey,
          songRevision: choice.songRevision,
          audioSha256: choice.audioSha256,
          reference: choice.reference,
          offerId: choice.offerId,
        },
        publication: { kind: "private" },
        consent: {
          accepted: true,
          version: open.consent.version,
          termsHash: open.consent.termsHash,
          publicityPolicyHash: open.consent.publicityPolicyHash,
        },
      });
    const started = await take("take-before-off");
    assert.equal(started.status, 200, await started.clone().text());
    const { captureId } = (await started.json()) as { captureId: string };

    const path = `/api/dance/songs/${postId}/switch`;
    const refused = await learner.post(path, { enabled: false });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), {
      error: "dance_song_selection_forbidden",
    });
    assert.equal((await catalogue()).choices.length, 1);
    assert.equal((await controller.post(path, { enabled: "no" })).status, 400);
    assert.equal(
      (
        await controller.post(`/api/dance/songs/0x${"9".repeat(64)}/switch`, {
          enabled: false,
        })
      ).status,
      404,
    );

    const off = await controller.post(path, { enabled: false });
    assert.equal(off.status, 200, await off.clone().text());
    assert.deepEqual(await off.json(), {
      version: "pirate.dance-song-switch/1",
      communityId: f.communityId,
      postId,
      enabled: false,
    });
    await f.tick();
    assert.deepEqual((await f.capabilities()).danceSongs, {
      off: [postId],
      unsupported: [],
    });
    assert.deepEqual((await catalogue()).choices, []);
    const late = await take("take-after-off");
    assert.equal(late.status, 409);
    assert.deepEqual(await late.json(), { error: "dance_song_off" });
    const kept = await learner.get(`/api/dance/captures/${captureId}/access`);
    assert.equal(kept.status, 200, await kept.clone().text());

    const on = await controller.post(path, { enabled: true });
    assert.equal(on.status, 200, await on.clone().text());
    assert.equal((await f.capabilities()).danceSongs, undefined);
    assert.equal((await catalogue()).choices.length, 1);
    assert.deepEqual(await f.selections(), selected);

    // A policy that differs from the saved one stops new takes. Published
    // verdicts stay readable; this community has none.
    f.install(f.policy("Another rubric."));
    const other = await take("take-under-another-policy");
    assert.equal(other.status, 409);
    assert.deepEqual(await other.json(), { error: "dance_private_policy_changed" });
    assert.deepEqual(await f.verdicts(), {
      status: 200,
      body: {
        version: "pirate.dance-public-verdicts/1",
        communityId: f.communityId,
        items: [],
      },
    });
  },
);

test(
  "older songs get Dance one tick at a time, only while nothing is published or broadcast, and never against the controller",
  { timeout: 300_000 },
  async (t) => {
    const f = await danceCommunity({ song: song48k() });
    t.after(f.close);
    const { db } = f.application,
      owner = await f.login();
    f.install(null);
    await f.publish(owner);
    const first = await f.posted();
    await f.publish(owner);
    const second = await f.posted();
    assert.notEqual(second, first);
    await f.tick();
    for (const table of [
      "dance_host_context",
      "dance_host_song_keys",
      "dance_host_selections",
    ])
      assert.equal(await f.count(table), 0, table);
    assert.equal((await f.verdicts()).status, 404);

    f.install(f.policy("Stay on the beat."));
    const nothingStarted = async (why: string) => {
      await f.tick();
      assert.equal(await f.count("dance_host_context"), 0, why);
      assert.equal(await f.count("dance_host_audio_probes"), 0, why);
      assert.equal(await f.count("dance_host_selections"), 0, why);
    };

    // A third song on its way. Its next step is never due, so the tick's own
    // job recovery leaves it alone.
    const reserved = await f.reserve(owner);
    assert.equal(reserved.status, 201, await reserved.clone().text());
    const { submissionId } = (await reserved.json()) as { submissionId: string };
    await db
      .prepare(
        `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
         VALUES('waiting-job',?,'','{}','admission',?,0,0)`,
      )
      .bind(submissionId, Number.MAX_SAFE_INTEGER)
      .run();
    const phase = (value: string) =>
      db
        .prepare("UPDATE publication_jobs SET phase=? WHERE job_id='waiting-job'")
        .bind(value)
        .run();
    for (const busy of ["admission", "publication", "catalog_confirm", "uncertain"]) {
      await phase(busy);
      await nothingStarted(busy);
    }
    await phase("held");

    await db.batch(
      (
        await readFile("apps/community-wizard/infra/migrations/0029_live.sql", "utf8")
      )
        .replace(/^--.*$/gm, "")
        .split(";")
        .map((sql) => sql.trim())
        .filter(Boolean)
        .map((sql) => db.prepare(sql)),
    );
    await db
      .prepare(
        `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
         VALUES(?,'broadcast','setup','account','post','slug','preparing','{}',0,0)`,
      )
      .bind(f.communityId)
      .run();
    const broadcast = (state: string) =>
      db.prepare("UPDATE live_broadcasts SET admission_state=?").bind(state).run();
    await nothingStarted("preparing");
    await broadcast("live");
    await nothingStarted("live");
    await broadcast("ended");

    const controller = await f.signIn(web2Controller),
      path = `/api/dance/songs/${first}/switch`;
    const off = await controller.post(path, { enabled: false });
    assert.equal(off.status, 200, await off.clone().text());
    const enabled = async () =>
      (await f.selections()).map((row) => row.song_key).sort();
    await f.tick();
    await f.tick();
    assert.deepEqual(await enabled(), [f.songKey(second)]);

    const on = await controller.post(path, { enabled: true });
    assert.equal(on.status, 200, await on.clone().text());
    const both = [f.songKey(first), f.songKey(second)].sort();
    assert.deepEqual(await enabled(), both);

    // As if both first attempts had been lost: each tick makes one again.
    await db.exec("DELETE FROM dance_host_selections");
    await f.tick();
    assert.equal(await f.count("dance_host_selections"), 1);
    await f.tick();
    assert.deepEqual(await enabled(), both);
  },
);

test(
  "a song too short to dance to is set aside once and never blocks publication",
  { timeout: 300_000 },
  async (t) => {
    // 4.8 seconds; the shortest dance is 6.
    const f = await danceCommunity({ song: song48k(200) });
    t.after(f.close);
    f.install(f.policy("Stay on the beat."));
    await f.publish(await f.login());
    const postId = await f.posted();
    assert.deepEqual((await f.capabilities()).danceSongs, {
      off: [],
      unsupported: [postId],
    });
    const marks = async () =>
      (
        await f.application.db
          .prepare(
            "SELECT after_id,revision FROM community_media_recovery WHERE community_id LIKE 'dance-song:%'",
          )
          .all()
      ).results;
    const first = await marks();
    assert.equal(first.length, 1);
    await f.tick();
    await f.tick();
    // A second attempt would have advanced the saved mark.
    assert.deepEqual(await marks(), first);
    assert.equal(await f.count("dance_host_selections"), 0);
  },
);

test("a 48 kHz song keeps its receipt, and other rates are placed on the same clock", async () => {
  const measured = await probeDanceSongAudio(song48k().audio);
  assert.equal(measured.samples, 1600 * 1152);
  // Written out, because saved selections are bound to the hash of these bytes.
  assert.equal(
    measured.receiptBytes,
    `{"audioSha256":"${sha256(song48k().audio)}","bitrateBps":128000,"bitrateMode":"constant","container":"mp3","durationMs":38400,"frames":1600,"mimeType":"audio/mpeg","sampleRateHz":48000,"samples":1843200,"schema":"pirate.dance-song-audio-probe/1"}`,
  );

  for (const [header, bytes, rate, samples] of [
    // 1600 frames of 1152 at 44.1 kHz, then of 576 at 22.05 kHz.
    [[0xff, 0xfb, 0x90, 0], 417, 44_100, 2_006_204],
    [[0xff, 0xf3, 0x80, 0], 208, 22_050, 2_006_204],
  ] as const) {
    const audio = new Uint8Array(1600 * bytes);
    for (let i = 0; i < 1600; i++) audio.set(header, i * bytes);
    const other = await probeDanceSongAudio(audio);
    assert.equal(other.sampleRate, 48_000);
    assert.equal(other.samples, samples);
    const receipt = JSON.parse(other.receiptBytes) as Record<string, unknown>;
    assert.equal(receipt.schema, "pirate.dance-song-audio-probe/2");
    assert.equal(receipt.sourceSampleRateHz, rate);
    assert.equal(receipt.frames, 1600);
  }
});

test(
  "a real 44.1 kHz MP3 gets Dance on publication and is rendered from the right moment",
  { timeout: 300_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pirate-dance-44k-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const songPath = join(dir, "song.mp3"),
      takePath = join(dir, "take.mp4"),
      outputPath = join(dir, "rendition.mp4");
    // Low tone for ten seconds, then a high one: the cut can be heard.
    await exec("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=10",
      "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:duration=10",
      "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1",
      "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", "-ac", "2",
      songPath,
    ]);
    await exec("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30:d=6",
      "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p",
      takePath,
    ]);
    const audio = new Uint8Array(await readFile(songPath)),
      take = new Uint8Array(await readFile(takePath));

    const f = await danceCommunity({ song: songOf(audio) });
    t.after(f.close);
    f.install(f.policy("Stay on the beat."));
    await f.publish(await f.login());
    const [row, ...others] = await f.selections();
    assert.ok(row);
    assert.equal(others.length, 0);
    assert.equal((await f.capabilities()).danceSongs, undefined);
    const selected = JSON.parse(String(row.body_json)) as {
      audioSha256: string;
      songDurationSamples: number;
      startSample: number;
      durationSamples: number;
    };
    assert.equal(selected.audioSha256, sha256(audio));
    // Twenty seconds on the 48 kHz clock, give or take the encoder's padding.
    assert.ok(Math.abs(selected.songDurationSamples / 48_000 - 20) < 0.15);
    assert.deepEqual([selected.startSample, selected.durationSamples], [0, 336_000]);

    const song = {
      communityId: f.communityId,
      songKey: String(row.song_key),
      songRevision: 1,
      audioSha256: sha256(audio).slice(2),
      durationSamples: selected.songDurationSamples,
      title: "Dance song",
    } satisfies PublishedMediaSong;
    const processor = new FFmpegMediaProcessor({
      tempRoot: dir,
      loadSong: async () => audio,
    });
    /** Upward zero crossings a second in the rendered sound: its pitch. */
    const pitch = async (startSeconds: number) => {
      const rendered = await processor.render(
        take,
        {
          recordingSha256: sha256(take).slice(2),
          audioSha256: song.audioSha256,
          startSample: startSeconds * 48_000,
          durationSamples: 6 * 48_000,
        } as MediaRecord,
        song,
      );
      assert.ok(Math.abs(rendered.facts.durationMs - 6_000) <= 100);
      await writeFile(outputPath, rendered.bytes);
      const { stdout } = await exec(
        "ffmpeg",
        [
          "-v", "error", "-i", outputPath, "-map", "0:a:0",
          "-ss", "0.5", "-t", "5", "-ac", "1", "-ar", "48000", "-f", "s16le", "-",
        ],
        { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 },
      );
      let crossings = 0;
      for (let i = 2; i + 1 < stdout.length; i += 2)
        if (stdout.readInt16LE(i - 2) < 0 && stdout.readInt16LE(i) >= 0) crossings++;
      return crossings / 5;
    };
    // Ten seconds counted at 44.1 kHz instead would land at 10.9 seconds, and
    // four seconds at 4.35, whose six-second cut would run into the high tone.
    assert.ok(Math.abs((await pitch(10)) - 880) < 10);
    assert.ok(Math.abs((await pitch(4)) - 440) < 5);
  },
);

// Ways this can fail: the page's reads prove the song again although that was
// done a moment ago; the question before a post writes something, or stands on a
// configuration it did not read; a withdrawn song still gets a yes; a take
// starts on a kept proof; a song switched off stays listed.
test("opening Dance stands on the song's proof of a moment ago, and a take does not", { timeout: 300_000 }, async (t) => {
  const CHAIN_REPLY_MS = 100;
  // With the local pin service and the owner's grant, so members may post here.
  const f = await danceCommunity({ song: song48k(), http: true, authorizationVersion: 2, localStorage: true, allowsDerivatives: true });
  t.after(f.close);
  f.install(f.policy("Stay on the beat."));
  await f.publish(await f.login());
  const postId = await f.posted(),
    songKey = f.songKey(postId),
    { env, db, fetch } = f.application,
    learner = await f.signIn(web2Other as Signer),
    controller = await f.signIn(web2Controller),
    refreshes: Promise<unknown>[] = [];
  const measured = async (request: () => Promise<Response>) => {
    const chain = f.chain.rpcMethods.length, start = performance.now(), response = await request(), text = await response.text();
    return { status: response.status, text, ms: Math.round(performance.now() - start), chain: f.chain.rpcMethods.length - chain };
  };
  const reads = {
    list: () => learner.get(`/api/dance/catalogue?songKey=${songKey}`),
    facts: () => learner.get(`/api/media/songs/${postId}`),
    mayPost: () => learner.post(`/api/media/songs/${postId}/preflight`, { song_post_id: postId, dance_intent: "new_choreography" }),
    capabilities: () => fetch("/api/capabilities"),
  };
  const all = async () => {
    const answers = {} as Record<keyof typeof reads, Awaited<ReturnType<typeof measured>>>;
    for (const name of Object.keys(reads) as (keyof typeof reads)[]) answers[name] = await measured(reads[name]);
    return answers;
  };
  const plain = await all();
  const at = Date.now();
  env.PUBLIC_RESULTS = createPublicResults(() => at);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  assert.equal((await fetch("/api/feed")).status, 200);
  f.chain.delayReplies(CHAIN_REPLY_MS);
  const first = await all(),
    second = await all();
  f.chain.delayReplies(0);
  const times = (answers: typeof first) =>
    Object.fromEntries(Object.entries(answers).map(([name, { ms, chain }]) => [name, [ms, chain]]));
  console.log("practice-speed-server " + JSON.stringify({ chainReplyMs: CHAIN_REPLY_MS, first: times(first), second: times(second) }));
  for (const name of ["list", "facts", "mayPost"] as const)
    for (const answer of [plain, first, second])
      assert.equal(answer[name].status, 200, `${name} ${answer[name].text}`);
  assert.deepEqual([first.facts.text, second.facts.text, second.mayPost.text], [plain.facts.text, plain.facts.text, plain.mayPost.text]);
  const choices = (text: string) => (JSON.parse(text) as { choices: unknown[] }).choices;
  assert.deepEqual(choices(second.list.text), choices(plain.list.text));
  assert.deepEqual([second.list.chain, second.facts.chain], [0, 0]);
  assert.ok(second.mayPost.chain > 0, "the question before a post reads the configuration itself");

  const open = JSON.parse(plain.list.text) as {
    choices: { communityId: string; songKey: string; songRevision: number; audioSha256: string; reference: null; offerId: null }[];
    consent: { version: string; termsHash: string; publicityPolicyHash: string };
  };
  const { communityId, songRevision, audioSha256, reference, offerId } = open.choices[0]!,
    { version, termsHash, publicityPolicyHash } = open.consent;
  const receipts = () => f.chain.rpcMethods.filter((method) => method === "eth_call").length,
    before = receipts(),
    take = await learner.post("/api/dance/captures", {
      version: "pirate.dance-capture-request/2", commandId: "take-beside-a-kept-proof",
      target: { communityId, songKey, songRevision, audioSha256, reference, offerId },
      publication: { kind: "private" },
      consent: { accepted: true, version, termsHash, publicityPolicyHash },
    });
  assert.equal(take.status, 200, await take.clone().text());
  assert.ok(receipts() > before, "a take proves its song itself");

  const change = `publicSong:${communityId}:${postId}`;
  await db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(change, JSON.stringify({ withdrawnAt: Date.now() })).run();
  assert.deepEqual([(await reads.facts()).status, (await reads.mayPost()).status], [404, 404]);
  await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(change).run();
  assert.equal((await controller.post(`/api/dance/songs/${postId}/switch`, { enabled: false })).status, 200);
  assert.deepEqual(choices((await measured(reads.list)).text), []);
  await Promise.all(refreshes);
});

// Ways a kept proof of a song can fail its reader:
// 1. It is given to another member with the first one's own rights.
// 2. It ends with a silent chain although it is young, or lasts longer than 90 s.
// 3. A new configuration leaves it in use.
// 4. After a replaced block the list refuses with 409 until the index has passed
//    the old height, because the proof names the index's former place.
test("a kept song proof ends with its 90 s, a new configuration or a replaced block, and outlasts a silent chain", { timeout: 300_000 }, async (t) => {
  const f = await danceCommunity({ song: song48k() });
  t.after(f.close);
  f.install(f.policy("Stay on the beat."));
  await f.publish(await f.login());
  const postId = await f.posted(),
    { env, db, fetch } = f.application,
    learner = await f.signIn(web2Other as Signer),
    controller = await f.signIn(web2Controller),
    list = `/api/dance/catalogue?songKey=${f.songKey(postId)}`,
    facts = `/api/media/songs/${postId}`;
  let now = Date.now(), refreshes: Promise<unknown>[] = [];
  const settle = async () => { await Promise.all(refreshes); refreshes = []; };
  /** The status, and whether the chain was asked before the answer. */
  const read = async (path: string, who = learner) => {
    const start = f.chain.rpcMethods.length, response = await who.get(path),
      asked = f.chain.rpcMethods.length > start, body = (await response.json()) as { owner?: boolean; choices?: unknown[] };
    await settle();
    return { status: response.status, asked, body };
  };
  const both = async () => {
    const answers = [await read(list), await read(facts)];
    return answers.map(({ status, asked }) => [status, asked]);
  };
  const open = async (path: string) => {
    assert.equal((await fetch(path)).status, 200, path);
    await settle();
  };
  const kept = [[200, false], [200, false]], proved = [[200, true], [200, true]];
  await both(); // Measures the sound once.
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  await open("/api/feed");
  await both();
  assert.deepEqual(await both(), kept);

  await t.test("two members share the proof and not what each may do", async () => {
    const [mine, theirs] = [await read(list), await read(list, controller)];
    assert.deepEqual([mine.asked, theirs.asked], [false, false]);
    assert.deepEqual([mine.body.owner, theirs.body.owner], [false, true]);
    assert.deepEqual(mine.body.choices, theirs.body.choices);
  });

  await t.test("a silent chain leaves a young proof, and none after 90 s", async () => {
    now += 20_000;
    f.chain.unavailable(true);
    assert.deepEqual((await both()).map(([status]) => status), [200, 200]);
    now += 71_000;
    const late = await both();
    f.chain.unavailable(false);
    assert.ok(late.every(([status]) => (status as number) >= 500), JSON.stringify(late));
    await open("/api/feed");
    await both();
    assert.deepEqual(await both(), kept, "it is kept again once the chain answers");
  });

  await t.test("a proof ends after 90 s although the configuration is new", async () => {
    now += 91_000;
    await open("/api/public/dance/verdicts");
    assert.deepEqual(await both(), proved);
    assert.deepEqual(await both(), kept);
  });

  await t.test("a replaced block has the list proved again, and refuses nobody", async () => {
    // The chain made a block every second until here, past the height compared below.
    await f.chain.rpc("evm_setAutomine", [true]);
    const place = () => db.prepare("SELECT next_block,checkpoint_hash FROM chain_scan_state WHERE contract_address=?")
        .bind(f.application.configuration().postsContract).first<{ next_block: string; checkpoint_hash: string }>(),
      height = async () => Number(await f.chain.rpc("eth_blockNumber")),
      snapshot = await f.chain.rpc("evm_snapshot", []),
      top = (await height()) + 4,
      mineToTop = async () => {
        for (let at = await height(); at < top; at = await height())
          await f.chain.rpc("anvil_mine", ["0x" + (top - at).toString(16), "0x0"]);
        assert.equal(await height(), top);
      };
    await mineToTop();
    now += 91_000;
    await open("/api/feed");
    await both();
    assert.deepEqual(await both(), kept);
    const before = (await place())!;
    assert.equal(await f.chain.rpc("evm_revert", [snapshot]), true);
    await f.chain.rpc("anvil_setCoinbase", ["0x00000000000000000000000000000000000000aa"]);
    await mineToTop();
    now += 20_000;
    await open("/api/feed");
    const after = (await place())!;
    assert.ok(BigInt(after.next_block) <= BigInt(before.next_block), "it is not past the old height");
    assert.notEqual(after.checkpoint_hash, before.checkpoint_hash, "the index has followed the chain");
    const again = await read(list);
    assert.deepEqual([again.status, again.asked], [200, true]);
    assert.equal((await read(list)).asked, false);
  });

  // On the song's facts only: the list needs the policy Dance was set up with,
  // and that one names the configuration.
  await t.test("a new configuration has a song proved again", async () => {
    await both();
    assert.deepEqual(await both(), kept);
    await f.chain.transferController(web2Other);
    const policy = f.policy("Stay on the beat.");
    f.install({ ...policy, configurationRevision: policy.configurationRevision + 1 });
    now += 20_000;
    // Another page finds the new configuration, and keeps no song.
    await open("/api/public/dance/verdicts");
    const answer = await read(facts);
    assert.deepEqual([answer.status, answer.asked], [200, true]);
    assert.equal((await read(facts)).asked, false);
  });
});

// Kept alone because no request can be stopped between two of these steps. Ways
// it can fail: an answer that no longer fits is given after the second try; what
// was built on a kept song counts its own 90 s from its own start.
test("a kept song proof is compared before every answer, and is as old as what it stands on", { timeout: 120_000 }, async (t) => {
  const f = await web2FirstSongFixture();
  t.after(f.close);
  const config = f.application.configuration();
  let now = Date.now(), refreshes: Promise<unknown>[] = [];
  const kept = keptSongProofs({
    store: createPublicResults(() => now),
    db: f.application.db,
    background: (work) => { refreshes.push(work); },
  });
  let truth = 1, proofs = 0;
  const answer = await kept("song", "changing", config, async () => {
    const seen = truth;
    if (++proofs <= 2) truth++;
    return seen;
  }, { holds: async (value) => value === truth });
  assert.deepEqual([answer, truth], [3, 3]);

  let away = false;
  const song = (provedAt?: (at: number) => void) => kept("song", "older", config, async () => {
      if (away) throw new ChainUnreachable("chain_unreachable", { cause: new Error("away") });
      return "song";
    }, provedAt ? { provedAt } : {}),
    facts = () => kept("songfacts", "older", config, (standsOn) => song(standsOn));
  assert.equal(await song(), "song");
  away = true;
  now += 80_000;
  assert.equal(await facts(), "song", "80 s old");
  await Promise.all(refreshes);
  refreshes = [];
  now += 20_000;
  await assert.rejects(facts(), /away/, "100 s old");
});

// The question before a post reads the configuration at its start and at its end.
// The second look may stand on the first at the very same safe block. Ways this
// can fail: it does so at a new block, at another block of the same height, after
// another configuration, without asking for the block at all when the node is
// gone, or for what the database holds; or it stands on another request's look.
test("the question before a post asks the chain twice only when the block has changed", { timeout: 300_000 }, async (t) => {
  const f = await danceCommunity({ song: song48k(), http: true, authorizationVersion: 2, localStorage: true, allowsDerivatives: true });
  t.after(f.close);
  f.install(f.policy("Stay on the beat."));
  await f.publish(await f.login());
  const postId = await f.posted(),
    { env, db, fetch } = f.application,
    learner = await f.signIn(web2Other as Signer),
    refreshes: Promise<unknown>[] = [],
    at = Date.now(),
    settle = async () => { await Promise.all(refreshes.splice(0)); };
  env.PUBLIC_RESULTS = createPublicResults(() => at);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const measured = async (request: () => Promise<Response>) => {
      await settle();
      const calls = f.chain.rpcMethods.length, tags = f.chain.blockTags.length,
        response = await request(), text = await response.text();
      return {
        status: response.status,
        text,
        receipts: f.chain.rpcMethods.slice(calls).filter((method) => method === "eth_getTransactionReceipt").length,
        looks: f.chain.blockTags.slice(tags).filter((tag) => tag === "safe").length,
      };
    },
    ask = () => measured(() => learner.post(`/api/media/songs/${postId}/preflight`, { song_post_id: postId, dance_intent: "new_choreography" })),
    mine = (blocks = "0x1") => f.chain.rpc("anvil_mine", [blocks, "0x0"]),
    /** Does something once the first look has read its block again to confirm it. */
    between = async (action: () => Promise<unknown>) => {
      const { number } = (await f.chain.rpc("eth_getBlockByNumber", ["safe", false])) as { number: string };
      let done = false;
      f.chain.afterNextRead(BigInt(number), async () => { await action(); done = true; });
      const answer = await ask();
      assert.ok(done, "it happened during the request");
      return answer;
    };
  // Measures the song's sound and keeps its proof, so that only the
  // configuration is counted below.
  assert.equal((await fetch("/api/feed")).status, 200);
  await ask();
  // The chain made a block every second until here. Now only this test does.
  await f.chain.rpc("evm_setAutomine", [true]);
  const one = (await measured(() => fetch("/.well-known/pirate-community.json"))).receipts;
  assert.ok(one > 0);

  await mine();
  const plain = await ask();
  assert.equal(plain.status, 200, plain.text);
  assert.equal(plain.receipts, one, "one whole proof");
  assert.ok(plain.looks >= 2, "and a second look at the block");

  await t.test("no other request's look is used", async () => {
    assert.equal((await measured(() => fetch("/api/capabilities"))).status, 200);
    assert.equal((await ask()).receipts, one);
  });

  await t.test("a new block in between is proved from the start", async () => {
    await mine();
    const answer = await between(() => mine());
    assert.deepEqual([answer.status, answer.text, answer.receipts], [200, plain.text, 2 * one]);
  });

  await t.test("so is another block of the same height", async () => {
    const before = await f.chain.rpc("evm_snapshot", []),
      height = async () => ((await f.chain.rpc("eth_getBlockByNumber", ["safe", false])) as { number: string; hash: string });
    await mine("0x40");
    const old = await height();
    const answer = await between(async () => {
      await f.chain.rpc("evm_revert", [before]);
      await f.chain.rpc("anvil_setCoinbase", ["0x00000000000000000000000000000000000000aa"]);
      await mine("0x40");
    });
    const now = await height();
    assert.equal(now.number, old.number);
    assert.notEqual(now.hash, old.hash);
    assert.ok(answer.receipts >= 2 * one, JSON.stringify(answer));
  });

  await t.test("a node that fails in between refuses, and leaves nothing behind", async () => {
    await mine();
    const answer = await between(async () => { f.chain.unavailable(true); });
    f.chain.unavailable(false);
    assert.ok(answer.status >= 500, `${answer.status} ${answer.text}`);
    const next = await ask();
    assert.deepEqual([next.status, next.receipts], [200, one]);
  });

  await t.test("what the database holds is read again at the same block", async () => {
    await mine();
    const answer = await between(() => db.prepare(
      `INSERT INTO public_configurations(community_id,revision,publisher,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash)
       SELECT community_id,revision+1,publisher,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash
       FROM public_configurations ORDER BY revision DESC LIMIT 1`).run());
    assert.notEqual(answer.status, 200, answer.text);
    await db.prepare("DELETE FROM public_configurations WHERE revision=(SELECT max(revision) FROM public_configurations)").run();
    assert.equal((await ask()).status, 200);
  });

  await t.test("another configuration in between refuses", async () => {
    await mine();
    const answer = await between(() => f.chain.nextRevision());
    assert.notEqual(answer.status, 200, answer.text);
  });
});

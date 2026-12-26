// Timing a Web2 community's songs for Karaoke. The application, its D1 and R2,
// the first-song publication, the local chain and the host's speech proxy are
// the real ones; only ElevenLabs, ACRCloud and IPFS are offline stand-ins.
//
// Failures first: a published song waits for somebody to sign for it; a key
// that is not saved yet, a full speech budget or a refusal spends the song's
// one alignment; a lost answer, an ElevenLabs error or a stop of the site ends
// Karaoke for the song, is tried again without end, at once or past the day's
// budget, or is not charged; a second tick buys a second; a refused answer is
// judged again more than once, or is bought again; corrected words are never timed, or
// cost the first ones theirs; a smart-account host is turned away; or its
// signing key overrules it.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createWalletClient,
  http,
  serializeErc6492Signature,
  size,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { foundry } from "viem/chains";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
} from "../harness/karaoke-elevenlabs-simulator.ts";
import { accounts, keys } from "../harness/runtime.ts";
import { SPEECH_UNSENT_HEADER } from "../packages/alignment/speech-proxy.ts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  createLyrics,
  validateLyrics,
} from "../packages/community/lyric-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { validatePost } from "../packages/community/post-manifest.ts";
import {
  communityFetch,
  communityScheduled,
} from "../services/community-application.ts";
import {
  alignmentRequestTypedData,
  verifyAlignmentSignature,
} from "../services/alignment-request-signature.ts";
import {
  alignmentRequestMessage,
  type AlignmentRequest,
} from "../services/karaoke-song.ts";
import { karaokeAttempt } from "../services/karaoke-community.ts";
import { walletAuthorityFixture } from "./fixtures/wallet-account-authority.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import {
  web2Controller,
  web2Other,
  web2Publisher,
} from "./fixtures/web2-first-song-chain.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";

const LYRICS = [
  "We sail away",
  "The tide is high",
  "We sing tonight",
  "The stars are bright",
];

const HOUR = 3_600_000;
const timed = async (text: string): Promise<Response> =>
  Response.json(simulatedAlignment(text, DEFAULT_ALIGNMENT));

/** A community that chose private Karaoke, and the host's speech proxy. */
async function karaokeCommunity(
  options: Parameters<typeof web2FirstSongFixture>[0] = {},
) {
  const f = await web2FirstSongFixture({
    lyrics: LYRICS.join("\n"),
    ...options,
  });
  const { env, deployment, configuration, db, fetch } = f.application,
    { communityId, postsContract } = configuration(),
    budget = speechRepairFixture({
      communityId,
      dailyUnits: 2,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
    });
  const host = {
    key: "",
    sent: [] as string[],
    answer: timed as (text: string) => Promise<Response>,
    /** ElevenLabs answers, but the site has stopped waiting. */
    late: false,
  };
  const proxy = communitySpeechService({
    vault: {
      async useApiKey(use) {
        if (!host.key)
          throw new CommunityError("speech_credential_missing", 409);
        return use(host.key);
      },
    },
    async send(request) {
      assert.equal(new URL(request.url).pathname, "/v1/forced-alignment");
      assert.equal(request.headers.get("xi-api-key"), host.key);
      const text = String((await request.formData()).get("text"));
      host.sent.push(text);
      return host.answer(text);
    },
  });
  const profile = {
    schema: "pirate.study-private-runtime/5",
    version: 5,
    chainId: 6343,
    communityId,
    sourceChainId: 6343,
    contract: postsContract,
    releaseHash: hashText("offline private runtime identity"),
    speechPolicyHash: hashJson(budget.policy),
  };
  const clock = () =>
    budget.advance(
      Math.max(0, Math.floor(Date.now() / 1000) - budget.store.now()),
    );
  Object.assign(env, budget.env, {
    STUDY_RUNTIME: "private-v5",
    STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
    KARAOKE_SERVICE_MODE: "internal",
    KARAOKE_OPERATOR_ADDRESS: accounts[2].address,
    KARAOKE_OPERATOR_ORIGIN: "https://operator.web2.example",
    KARAOKE_COMMUNITY_ADDRESS: accounts[1].address,
    KARAOKE_PAYMENT_ASSET: accounts[2].address,
    KARAOKE_RPC_URL: deployment.rpcUrl,
    KARAOKE_SIGNER_PRIVATE_KEY: keys[1],
    KARAOKE_PAYMENT_CHAIN_ID: "6343",
    KARAOKE_OPERATOR: {
      fetch: async (url: string) => url === "http://service/practice-cleanup"
        ? Response.json({})
        : new Response("not_found", { status: 404 }),
    },
    COMMUNITY_SPEECH_SERVICE: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        clock();
        const request = new Request(input, init),
          response = await proxy(request);
        if (host.late && new URL(request.url).pathname !== "/ready")
          throw new DOMException("timed out", "TimeoutError");
        return response;
      },
    },
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1",
      communityId,
      installationId: deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(deployment),
      activities: {
        study: null,
        karaoke: { kind: "private-v5", profileHash: hashJson(profile) },
        dance: null,
      },
    }),
  });
  const alignments = async () =>
    (
      await db
        .prepare("SELECT * FROM song_alignments")
        .all<Record<string, unknown> & { post_id: Hex; state: string }>()
    ).results;
  return {
    ...f,
    budget,
    host,
    alignments,
    tick: () => communityScheduled(env),
    /** A song's wait before it is tried again, gone by. */
    wait: (ms = HOUR / 4) =>
      db.exec(`UPDATE song_alignments SET started_at=started_at-${ms}`),
    /** What a send without an answer leaves behind. */
    cutOff: (state: "running" | "uncertain") =>
      db
        .prepare(
          "UPDATE song_alignments SET state=?,response_json=NULL,result_json=NULL,completed_at=NULL,started_at=?",
        )
        .bind(state, Date.now())
        .run(),
    async posted() {
      const feed = (await (await fetch("/api/feed")).json()) as {
        posts: { manifest: { postId: Hex } }[];
      };
      return feed.posts[0]!.manifest.postId;
    },
    /** The songs this community says it can never offer Karaoke for. */
    async withoutKaraoke() {
      const told = await Promise.all(
        ["/api/capabilities", "/api/capabilities/opening"].map(
          async (path) =>
            ((await (await fetch(path)).json()) as {
              songsWithoutKaraoke?: Hex[];
            }).songsWithoutKaraoke,
        ),
      );
      assert.deepEqual(told[0], told[1]);
      return told[0];
    },
    async karaoke(postId: Hex) {
      const response = await fetch(`/api/public/posts/${postId}/karaoke`);
      return {
        status: response.status,
        body: (await response.json()) as Record<string, any>,
      };
    },
    /** The publisher's next revision of a song, with other words. */
    async correct(postId: Hex, words: string) {
      const { chain } = f,
        saved = await db
          .prepare(
            "SELECT manifest_json FROM public_post_revisions WHERE post_id=? ORDER BY revision DESC LIMIT 1",
          )
          .bind(postId)
          .first<string>("manifest_json"),
        post = validatePost(JSON.parse(saved!)),
        pinned = async (value: unknown) => {
          const bytes = new TextEncoder().encode(canonical(value)),
            pin = await preparePin(bytes, "application/json");
          chain.contents.set(pin.uri.slice(7), bytes);
          return pin;
        },
        media = post.media.find(({ role }) => role === "lyrics")!,
        old = validateLyrics(
          JSON.parse(
            new TextDecoder().decode(chain.contents.get(media.uri.slice(7))),
          ),
        ),
        lyrics = await pinned({
          ...createLyrics(
            {
              chainId: old.chainId,
              postsContract: old.postsContract,
              communityId: old.communityId,
              postId: old.postId,
            },
            words,
            old.language,
          ),
          revision: old.revision + 1,
        }),
        manifest = await pinned({
          ...post,
          revision: post.revision + 1,
          media: post.media.map((entry) =>
            entry.role === "lyrics"
              ? {
                  ...entry,
                  uri: lyrics.uri,
                  sha256: lyrics.sha256,
                  byteLength: lyrics.byteLength,
                }
              : entry,
          ),
        });
      const publisher = createWalletClient({
        account: web2Publisher,
        chain: { ...foundry, id: 6343 },
        transport: http(deployment.rpcUrl),
      });
      const transaction = await publisher.writeContract({
        address: deployment.posts.address as Hex,
        abi: postsAbi,
        functionName: "publishRevision",
        gasPrice: 1_000_000_000n,
        args: [
          post.communityId,
          postId,
          BigInt(post.revision),
          BigInt(post.configurationRevision),
          post.authorId,
          0,
          manifest.sha256,
          manifest.uri,
        ],
      });
      const receipt = await chain.client.waitForTransactionReceipt({
        hash: transaction,
      });
      assert.equal(receipt.status, "success");
      await chain.rpc("evm_mine", []);
    },
    async close() {
      budget.close();
      await f.close();
    },
  };
}

async function timing(f: Awaited<ReturnType<typeof karaokeCommunity>>, cookie: string, jobId: string) {
  const response = await f.application.fetch(`/api/jobs/${jobId}`, {
    headers: { cookie, "x-pirate-posting-steps": "1" },
  });
  assert.equal(response.status, 200);
  const { steps } = await response.json() as { steps: { key: string; state: string }[] };
  return steps.find(step => step.key === "timing")?.state;
}

test(
  "publishing a song times it for Karaoke by itself, once",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    const owner = await f.login(), { jobId } = await f.publish(owner);
    assert.equal(await timing(f, owner.cookie, jobId), "done");
    const postId = await f.posted();
    assert.deepEqual(
      (await f.alignments()).map((row) => [row.post_id, row.state]),
      [[postId, "complete"]],
    );
    assert.deepEqual(f.host.sent, [LYRICS.join("\n")]);

    const song = await f.karaoke(postId);
    assert.equal(song.status, 200, JSON.stringify(song.body));
    const lines = (song.body.manifest ?? song.body).lines as {
      text: string;
      startMs: number;
      endMs: number;
    }[];
    assert.deepEqual(
      lines.map((line) => line.text),
      LYRICS,
    );
    for (const [index, line] of lines.entries())
      assert(
        line.endMs > line.startMs &&
          line.startMs >= (lines[index - 1]?.endMs ?? 0),
      );
    assert.deepEqual(
      f.budget.resolutions.map((row) => row.state),
      ["succeeded"],
    );

    assert.equal(await f.withoutKaraoke(), undefined);
    const timed = await f.alignments();
    await Promise.all([f.tick(), f.tick()]);
    assert.equal(f.host.sent.length, 1);
    assert.deepEqual(await f.alignments(), timed);

    // When private Karaoke runtime verification fails, posting steps omit timing, matching /api/capabilities.
    const savedMode = f.application.env.KARAOKE_SERVICE_MODE;
    f.application.env.KARAOKE_SERVICE_MODE = "disabled";
    try {
      assert.equal(await timing(f, owner.cookie, jobId), undefined);
    } finally {
      f.application.env.KARAOKE_SERVICE_MODE = savedMode;
    }
  },
);

test(
  "a song whose host is not ready waits, and one that was answered is never sent again",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);

    // Published with no key saved: it costs nothing, and waits.
    const owner = await f.login(), { jobId } = await f.publish(owner);
    assert.equal(await timing(f, owner.cookie, jobId), "current");
    const postId = await f.posted();
    await f.tick();
    assert.deepEqual(await f.alignments(), []);
    assert.deepEqual(f.host.sent, []);
    assert.equal((await f.karaoke(postId)).status, 404);
    assert.equal(await f.withoutKaraoke(), undefined, "it only waits");

    // Nothing ElevenLabs plainly refused, or never got, is held against it.
    f.host.key = "fixture-elevenlabs-key";
    let sent = 0;
    for (const [label, refuse] of [
      [
        "key refused",
        async () =>
          Response.json({ detail: { status: "invalid" } }, { status: 401 }),
      ],
      [
        "key refused without a word",
        async () => new Response(null, { status: 401 }),
      ],
      ["no credit", async () => new Response(null, { status: 402 })],
      ["not allowed", async () => new Response("no", { status: 403 })],
      ["too many requests", async () => new Response(null, { status: 429 })],
      [
        "out of reach",
        async () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect"), {
              code: "ECONNREFUSED",
            }),
          });
        },
      ],
    ] as const) {
      f.host.answer = refuse;
      await f.tick();
      await f.tick();
      assert.equal(f.host.sent.length, ++sent, label);
      assert.deepEqual(
        (await f.alignments()).map((row) => row.state),
        ["planned"],
        label,
      );
      await f.wait();
    }
    assert.deepEqual(
      f.budget.resolutions.map((row) => row.state),
      Array(sent).fill("refused"),
      "a refusal is not charged to the day's speech budget",
    );

    // Today's other speech budget is spent, so there is nothing to send with.
    f.budget.admission.reserve({
      communityId: f.budget.policy.communityId,
      keyGeneration: f.budget.policy.keyGeneration,
      channel: "website-karaoke",
      requestId: "another-song",
      payloadDigest: hashText("another song"),
      units: 1,
    });
    assert(f.budget.admission.dispatch("another-song").dispatch);
    await f.tick();
    assert.equal(f.host.sent.length, sent);
    assert.deepEqual(
      (await f.alignments()).map((row) => row.state),
      ["planned"],
    );

    // An answer that settles the matter ends it at once, with that answer kept.
    for (const [label, answer] of [
      [
        "a recording ElevenLabs cannot use",
        async () =>
          Response.json({ detail: { status: "invalid_audio" } }, { status: 400 }),
      ],
      ["an answer nobody can use", async () => Response.json({})],
    ] as const) {
      // Each is a song's first real answer, on a day with budget for it.
      await f.application.db.exec("DELETE FROM song_alignments");
      f.budget.advance(86_400);
      f.host.answer = answer;
      await f.tick();
      assert.equal(f.host.sent.length, ++sent, label);
      assert.equal(f.budget.resolutions.at(-1)?.state, "unknown", label);
      f.budget.advance(86_400);
      f.host.answer = timed;
      await f.wait(48 * HOUR);
      await f.tick();
      assert.equal(f.host.sent.length, sent, label);
      const [row] = await f.alignments();
      assert.equal(row!.state, "unavailable", label);
      assert.equal(await timing(f, owner.cookie, jobId), "unavailable");
      assert.equal(
        JSON.parse(String(row!.response_json)).status,
        (await answer()).status,
        label,
      );
      assert.deepEqual(await f.withoutKaraoke(), [postId], label);
    }
  },
);

test(
  "a song whose answer was lost is sent again by itself, later each time, within the day's budget, and three times at most",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    const states = async () => (await f.alignments()).map((row) => row.state);

    f.host.answer = async () =>
      Response.json({ detail: { status: "down" } }, { status: 503 });
    const owner = await f.login(), { jobId } = await f.publish(owner);
    const postId = await f.posted();
    assert.equal(f.host.sent.length, 1);
    assert.deepEqual(await states(), ["uncertain"]);
    assert.equal(await timing(f, owner.cookie, jobId), "current");
    assert.equal(await f.withoutKaraoke(), undefined, "it is tried again");
    f.budget.advance(86_400);
    await f.tick();
    assert.equal(f.host.sent.length, 1, "it has not waited yet");

    // The day's one unit goes to other work: the try is kept for another day.
    f.budget.admission.reserve({
      communityId: f.budget.policy.communityId,
      keyGeneration: f.budget.policy.keyGeneration,
      channel: "website-karaoke",
      requestId: "another-song",
      payloadDigest: hashText("another song"),
      units: 1,
    });
    assert(f.budget.admission.dispatch("another-song").dispatch);
    for (let refused = 0; refused < 5; refused++) {
      await f.wait();
      await f.tick();
      assert.equal(f.host.sent.length, 1, "no budget");
      assert.deepEqual(await states(), ["planned"]);
      assert.equal(await f.withoutKaraoke(), undefined);
    }

    // Three more sends, each after a longer pause and each charged.
    let sent = 1;
    for (const [label, pause, lose] of [
      [
        "a timeout on the way",
        0.25 * HOUR,
        () => {
          f.host.answer = timed;
          f.host.late = true;
        },
      ],
      [
        "ElevenLabs gave up waiting",
        2 * HOUR,
        () => {
          f.host.late = false;
          f.host.answer = async () => new Response(null, { status: 408 });
        },
      ],
      [
        "an outage in the proxy's own words",
        12 * HOUR,
        () => {
          f.host.answer = async () =>
            Response.json(
              { error: "speech_credential_unavailable" },
              { status: 503, headers: { [SPEECH_UNSENT_HEADER]: "true" } },
            );
        },
      ],
    ] as const) {
      lose();
      f.budget.advance(86_400);
      await f.wait(pause - 60_000);
      await f.tick();
      assert.equal(f.host.sent.length, sent, `${label}: too early`);
      await f.wait(60_000);
      await Promise.all([f.tick(), f.tick()]);
      assert.equal(f.host.sent.length, ++sent, label);
      assert.deepEqual(await states(), ["uncertain"], label);
    }
    assert.deepEqual(
      f.budget.resolutions.map((row) => row.state),
      Array(4).fill("unknown"),
      "each may have been paid for",
    );

    // Then it ends, and is named.
    f.host.answer = timed;
    f.budget.advance(86_400);
    await f.wait(48 * HOUR);
    await f.tick();
    assert.equal(f.host.sent.length, 4);
    assert.deepEqual(await f.withoutKaraoke(), [postId]);
    assert.equal(await timing(f, owner.cookie, jobId), "unavailable");
    await f.cutOff("running");
    assert.equal(await timing(f, owner.cookie, jobId), "current");
    await f.wait();
    assert.equal(await timing(f, owner.cookie, jobId), "unavailable");
    assert.equal(f.host.sent.length, 4);
  },
);

test(
  "a song whose timing makes no Karaoke is named, until its words are corrected",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    // Two of the four lines last no time at all, so they cannot be sung.
    f.host.answer = async (text) =>
      Response.json(
        simulatedAlignment(text, {
          ...DEFAULT_ALIGNMENT,
          lasting: Object.fromEntries(
            [...LYRICS.slice(0, 2).join("\n")].map((_, place) => [place, 0]),
          ),
        }),
      );
    await f.publish(await f.login());
    const postId = await f.posted();
    assert.equal((await f.alignments())[0]!.state, "complete");
    assert.notEqual((await f.karaoke(postId)).status, 200);
    assert.deepEqual(await f.withoutKaraoke(), [postId]);

    f.host.answer = async (text) =>
      Response.json(simulatedAlignment(text, DEFAULT_ALIGNMENT));
    await f.correct(postId, [...LYRICS.slice(0, 3), "And so are we"].join("\n"));
    f.budget.advance(86_400);
    await f.tick();
    assert.equal((await f.karaoke(postId)).status, 200);
    assert.equal(await f.withoutKaraoke(), undefined);
  },
);

test(
  "a song whose alignment a stop cut off is sent again once no send can be running, and keeps its answer",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    await f.publish(await f.login());
    const postId = await f.posted();
    await f.cutOff("running");
    f.budget.advance(86_400);
    await f.tick();
    assert.equal(f.host.sent.length, 1, "it may still answer");
    assert.equal(await f.withoutKaraoke(), undefined);
    await f.wait();
    assert.equal(await f.withoutKaraoke(), undefined, "it is tried again");
    await Promise.all([f.tick(), f.tick(), f.tick()]);
    assert.equal(f.host.sent.length, 2);
    assert.equal((await f.karaoke(postId)).status, 200);

    const finished = await f.alignments();
    f.budget.advance(86_400);
    await f.wait(48 * HOUR);
    await f.tick();
    assert.equal(f.host.sent.length, 2);
    assert.equal((await f.alignments())[0]!.result_json, finished[0]!.result_json);
  },
);

test(
  "a song that an earlier release gave up is sent again once",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    await f.publish(await f.login());
    const postId = await f.posted();
    let sent = 1;
    for (const state of ["uncertain", "running"] as const)
      for (const [answer, end] of [
        [async () => new Response(null, { status: 500 }), "uncertain"],
        [timed, "complete"],
      ] as const) {
        const label = `${state}, then ${end}`;
        await f.cutOff(state);
        // An earlier release kept no count.
        await f.application.db.exec(
          "DELETE FROM karaoke_state WHERE key LIKE 'karaokeTries:%'",
        );
        await f.wait();
        f.host.answer = answer;
        for (let day = 0; day < 3; day++) {
          f.budget.advance(86_400);
          await f.tick();
          if (!day) sent++;
          assert.equal(f.host.sent.length, sent, label);
          assert.deepEqual(
            (await f.alignments()).map((row) => row.state),
            [end],
            label,
          );
          await f.wait(48 * HOUR);
        }
        assert.deepEqual(
          await f.withoutKaraoke(),
          end === "complete" ? undefined : [postId],
          label,
        );
      }
  },
);

test(
  "a song refused for a phrase in brackets is judged again from its stored answer, once and unpaid",
  { timeout: 300_000 },
  async (t) => {
    const words = ["We sail away (sail away)", ...LYRICS.slice(1)].join("\n"),
      f = await karaokeCommunity({ lyrics: words });
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    f.host.answer = async (text) =>
      Response.json(
        simulatedAlignment(text, { ...DEFAULT_ALIGNMENT, mode: "phrases" }),
      );
    await f.publish(await f.login());
    const postId = await f.posted(),
      { db } = f.application,
      [timedRow] = await f.alignments(),
      receipt = JSON.parse(String(timedRow!.response_json)) as {
        body: string;
      },
      state = async () => (await f.alignments())[0]!.state;
    assert.equal(timedRow!.state, "complete", "a new song is not refused");

    type Answer = ReturnType<typeof simulatedAlignment>;
    /** The row as an earlier release left it, with this answer. */
    const refused = async (change: (answer: Answer) => void = () => {}) => {
      const answer = JSON.parse(receipt.body) as Answer;
      change(answer);
      const body = JSON.stringify(answer);
      await db
        .prepare(
          "UPDATE song_alignments SET state='unavailable',result_json=NULL,response_json=?",
        )
        .bind(canonical({ ...receipt, body, bodySha256: hashText(body) }))
        .run();
    };
    const earlierRelease = () =>
      db.exec("DELETE FROM karaoke_state WHERE key LIKE 'karaokeJudgedAgain:%'");

    // Even with no key and no budget left, by ticks that overlap.
    f.host.key = "";
    await refused();
    await earlierRelease();
    assert.equal((await f.karaoke(postId)).status, 404);
    assert.deepEqual(await f.withoutKaraoke(), [postId]);
    await Promise.all([f.tick(), f.tick()]);
    await f.tick();
    assert.equal((await f.alignments())[0]!.result_json, timedRow!.result_json);
    const song = await f.karaoke(postId);
    assert.equal(song.status, 200, JSON.stringify(song.body));
    assert.equal(await f.withoutKaraoke(), undefined);

    // One of its four lines has no length: the song is sung without it.
    await refused((answer) => {
      const from = words.indexOf(LYRICS[1]!),
        { start } = answer.characters[from]!;
      for (const c of answer.characters.slice(from, from + LYRICS[1]!.length))
        c.start = c.end = start;
    });
    await earlierRelease();
    await f.tick();
    const shorter = await f.karaoke(postId);
    assert.equal(shorter.status, 200, JSON.stringify(shorter.body));
    assert.deepEqual(
      (shorter.body.manifest ?? shorter.body).lines.map(
        (line: { text: string }) => line.text,
      ),
      words.split("\n").filter((line) => line !== LYRICS[1]),
    );
    assert.equal(await f.withoutKaraoke(), undefined);

    // Another fault still refuses the answer, and it has had its turn.
    f.host.key = "fixture-elevenlabs-key";
    f.budget.advance(86_400);
    await refused((answer) => (answer.words[0]!.loss = -1));
    await earlierRelease();
    await f.tick();
    assert.equal(await state(), "unavailable");
    await refused();
    await f.tick();
    assert.equal(await state(), "unavailable", "once");

    // Refused for something else: not judged again, whatever today's rules say.
    await refused((answer) => (answer.words = []));
    await earlierRelease();
    await f.tick();
    assert.equal(await state(), "unavailable", "no phrase in it");
    assert.deepEqual(await f.withoutKaraoke(), [postId]);

    assert.deepEqual(f.host.sent, [words], "never sent again");
    assert.equal(f.budget.resolutions.length, 1, "never charged again");
  },
);

test(
  "the answer for long lyrics is kept, and one too large to store is paid for once",
  { timeout: 300_000 },
  async (t) => {
    const words = Array.from(
        { length: 100 },
        (_, index) => `Row the lantern boat along the shore ${index}`,
      ).join("\n"),
      f = await karaokeCommunity({ lyrics: words });
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    const answer = (text: string) =>
        JSON.stringify(
          simulatedAlignment(text, {
            ...DEFAULT_ALIGNMENT,
            startMs: 0,
            charMs: 1,
            spaceMs: 1,
            lineGapMs: 1,
          }),
          null,
          2,
        ),
      json = { headers: { "content-type": "application/json" } };
    f.host.answer = async (text) =>
      new Response(answer(text).padEnd(1024 * 1024 + 1), json);
    await f.publish(await f.login());
    const postId = await f.posted();
    for (let day = 0; day < 4; day++) {
      f.budget.advance(86_400);
      await f.wait(48 * HOUR);
      await f.tick();
    }
    assert.equal(f.host.sent.length, 1, "never asked for again");
    assert.deepEqual(
      (await f.alignments()).map((row) => row.state),
      ["unavailable"],
    );
    assert.deepEqual(
      f.budget.resolutions.map((row) => row.state),
      ["unknown"],
      "it may have been paid for",
    );
    assert.deepEqual(await f.withoutKaraoke(), [postId]);

    await f.application.db.exec("DELETE FROM song_alignments");
    assert(answer(words).length > 270_000, "more than the longest known song");
    f.host.answer = async (text) => new Response(answer(text), json);
    await f.tick();
    assert.equal(f.host.sent.length, 2);
    const song = await f.karaoke(postId);
    assert.equal(song.status, 200, JSON.stringify(song.body));
    assert.equal((song.body.manifest ?? song.body).lines.length, 100);
  },
);

test(
  "a correction read while an older alignment is judged leaves that one without a verdict",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    await f.publish(await f.login());
    const postId = await f.posted(),
      { db, env, fetch } = f.application,
      verdicts = async () =>
        (
          await db
            .prepare(
              "SELECT value FROM karaoke_state WHERE key LIKE 'karaokeVerdict:%'",
            )
            .all<{ value: string }>()
        ).results.map((row) => row.value);
    assert.deepEqual(await verdicts(), ['"usable"']);
    await db.exec("DELETE FROM karaoke_state WHERE key LIKE 'karaokeVerdict:%'");
    // The correction arrives after the judge chose its song.
    let corrected = 0;
    const real = env.DB;
    env.DB = new Proxy(real, {
      get(target, name) {
        if (name === "prepare")
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes("a.result_json")) return statement;
            return {
              bind: (...values: unknown[]) => ({
                async all() {
                  const chosen = await statement.bind(...values).all();
                  assert.equal(chosen.results.length, 1);
                  corrected++;
                  env.DB = real;
                  await f.correct(postId, "Other words\nIn fewer lines");
                  await fetch("/api/feed");
                  return chosen;
                },
              }),
            };
          };
        const value = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await f.tick();
    assert.equal(corrected, 1);
    assert.equal((await f.karaoke(postId)).status, 404, "the new words wait");
    assert.deepEqual(await verdicts(), []);
  },
);

test(
  "words corrected after publication are timed too, and the first words keep their timing",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity();
    t.after(f.close);
    f.host.key = "fixture-elevenlabs-key";
    await f.publish(await f.login());
    const postId = await f.posted(),
      [first] = await f.alignments();
    assert.equal(first!.state, "complete");
    assert.equal(first!.lyrics_revision, 1);

    const corrected = [...LYRICS.slice(0, 3), "The stars were bright"];
    await f.correct(postId, corrected.join("\n"));
    f.budget.advance(86_400);
    // Nobody has opened the community since, and two ticks overlap.
    await Promise.all([f.tick(), f.tick()]);
    await f.tick();
    assert.deepEqual(f.host.sent, [LYRICS.join("\n"), corrected.join("\n")]);
    const [kept, second, ...others] = (await f.alignments()).sort(
      (a, b) => Number(a.lyrics_revision) - Number(b.lyrics_revision),
    );
    assert.deepEqual(others, []);
    assert.deepEqual(kept, first);
    assert.equal(second!.post_id, postId);
    assert.equal(second!.state, "complete");
    assert.equal(second!.lyrics_revision, 2);

    const song = await f.karaoke(postId);
    assert.equal(song.status, 200, JSON.stringify(song.body));
    assert.deepEqual(
      (song.body.manifest ?? song.body).lines.map(
        (line: { text: string }) => line.text,
      ),
      corrected,
    );
  },
);

test(
  "a smart-account host can sign for an alignment, and nobody else can",
  { timeout: 300_000 },
  async (t) => {
    const f = await karaokeCommunity({
      http: true,
      authorizationVersion: 2,
      contractController: true,
    });
    t.after(f.close);
    // Published without a key, then timed by ticks that overlap.
    await f.publish(await f.login());
    f.host.key = "fixture-elevenlabs-key";
    await Promise.all([f.tick(), f.tick(), f.tick()]);
    assert.deepEqual(
      (await f.alignments()).map((row) => row.state),
      ["complete"],
    );
    const postId = await f.posted(),
      config = f.application.configuration(),
      vocal = (await f.application.db
        .prepare("SELECT sha256 FROM media_stems WHERE slot='vocals'")
        .first<string>("sha256")) as Hex,
      { lyricsSha256 } = JSON.parse(
        String((await f.alignments())[0]!.request_json),
      ).intent as { lyricsSha256: Hex };
    const request = (
      change: Partial<AlignmentRequest> = {},
    ): AlignmentRequest => ({
      schema: "pirate.song-alignment-request/1",
      communityId: config.communityId as Hex,
      postId,
      lyricsRevision: 1,
      lyricsSha256,
      vocalSha256: vocal,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      ...change,
    });
    /** A MOSS-sized signature: the account's own, wrapped for ERC-6492. */
    const smart = async (
      value: AlignmentRequest,
      signer: PrivateKeyAccount = web2Controller,
    ) =>
      serializeErc6492Signature({
        address: config.directory as Hex,
        data: `0x${"00".repeat(400)}`,
        signature: await signer.signTypedData(
          alignmentRequestTypedData(value, config),
        ),
      });
    const ask = async (value: AlignmentRequest, signature: Hex) => {
      const response = await f.application.fetch(
        "/api/operator/song-alignment",
        {
          method: "POST",
          headers: {
            origin: f.application.deployment.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ request: value, signature }),
        },
      );
      const body = (await response.json()) as {
        state?: string;
        error?: string;
      };
      return `${response.status} ${body.state ?? body.error}`;
    };

    const good = request(),
      signed = await smart(good);
    assert(size(signed) >= 609 && size(signed) <= 737, String(size(signed)));
    assert.equal(await ask(good, signed), "200 complete");
    assert.equal(
      await ask(
        good,
        await web2Controller.signTypedData(
          alignmentRequestTypedData(good, config),
        ),
      ),
      "200 complete",
    );

    // The key behind the account is not the account.
    assert.equal(
      await ask(
        good,
        await web2Controller.signMessage({
          message: alignmentRequestMessage(good),
        }),
      ),
      "403 untrusted_alignment_controller",
    );
    assert.equal(
      await ask(good, await smart(good, web2Other)),
      "403 untrusted_alignment_controller",
    );
    // A signature is for one request, for a few minutes.
    assert.equal(
      await ask(request({ expiresAt: good.expiresAt + 1 }), signed),
      "403 untrusted_alignment_controller",
    );
    for (const expiresAt of [
      Math.floor(Date.now() / 1000) - 1,
      Math.floor(Date.now() / 1000) + 700,
    ]) {
      const late = request({ expiresAt });
      assert.equal(
        await ask(late, await smart(late)),
        "409 invalid_alignment_request",
      );
    }
    for (const [change, refusal] of [
      [{ lyricsSha256: hashText("other words") }, "alignment_lyrics_changed"],
      [{ vocalSha256: hashText("another voice") }, "alignment_vocal_changed"],
    ] as [Partial<AlignmentRequest>, string][]) {
      const other = request(change);
      assert.equal(await ask(other, await smart(other)), `409 ${refusal}`);
    }
    for (const malformed of ["0x", "0x1", `0x${"00".repeat(16_385)}`])
      assert.notEqual(
        (await ask(good, malformed as Hex)).slice(0, 3),
        "200",
        malformed.slice(0, 8),
      );
    assert.equal(f.host.sent.length, 1);
    assert.equal((await f.alignments()).length, 1);
  },
);

test(
  "an account with code decides for itself who signs its alignments",
  { timeout: 300_000 },
  async (t) => {
    const f = await walletAuthorityFixture();
    t.after(f.close);
    const key = f.controller;
    const request: AlignmentRequest = {
      schema: "pirate.song-alignment-request/1",
      communityId: f.config.communityId as Hex,
      postId: hashText("post") as Hex,
      lyricsRevision: 1,
      lyricsSha256: hashText("lyrics") as Hex,
      vocalSha256: hashText("vocal") as Hex,
      expiresAt: f.now() + 300,
    };
    const personal = await key.signMessage({
        message: canonical(request),
      }),
      typed = await key.signTypedData(
        alignmentRequestTypedData(request, f.config),
      );
    const decide = (signature: Hex) =>
      verifyAlignmentSignature(request, signature, f.config, {
        client: f.client,
        currentConfiguration: async () => f.config,
        now: f.now,
        maxSafeBlockAgeSeconds: 300n,
      }).then(
        () => "accepted",
        (error: Error) => error.message,
      );
    for (const [state, personally, formally] of [
      ["plain", "accepted", "accepted"],
      [
        "code-deny",
        "untrusted_alignment_controller",
        "untrusted_alignment_controller",
      ],
      [
        "delegated-deny",
        "untrusted_alignment_controller",
        "untrusted_alignment_controller",
      ],
      ["code-valid", "untrusted_alignment_controller", "accepted"],
    ] as const) {
      await f.setState(state);
      assert.equal(await decide(personal), personally, `${state} personal`);
      assert.equal(await decide(typed), formally, `${state} typed`);
    }
    // An account whose state cannot be read signs nothing.
    f.failEthCall(true);
    assert.equal(
      await decide(typed),
      "alignment_signature_verification_unavailable",
    );
    f.failEthCall(false);
    await f.setState("plain");
    assert.equal(
      await verifyAlignmentSignature(request, typed, f.config, {
        client: f.client,
        currentConfiguration: async () =>
          ({ ...f.config, configurationRevision: 99 }) as typeof f.config,
        now: f.now,
        maxSafeBlockAgeSeconds: 300n,
      }).catch((error: Error) => error.message),
      "alignment_controller_changed",
    );
  },
);

test(
  "Karaoke readiness reports preparing, coming tomorrow, and unavailable from D1 without asking the chain",
  { timeout: 300_000 },
  async (t) => {
    // A song with only section cues (no sung words) is never sent for alignment,
    // is listed in songsWithoutKaraoke, and answers karaoke_timing_unavailable.
    const instrumental = await karaokeCommunity({ lyrics: "[Instrumental]" });
    t.after(instrumental.close);
    instrumental.host.key = "fixture-elevenlabs-key";
    await instrumental.publish(await instrumental.login());
    const cueOnlyPostId = await instrumental.posted();
    assert.deepEqual(instrumental.host.sent, []);
    assert.deepEqual(await instrumental.withoutKaraoke(), [cueOnlyPostId]);
    assert.deepEqual(await instrumental.karaoke(cueOnlyPostId), {
      status: 404,
      body: { error: "karaoke_timing_unavailable" },
    });

    // A song with sung words transitions cleanly across readiness states using D1 only.
    const f = await karaokeCommunity();
    t.after(f.close);
    await f.publish(await f.login());
    const postId = await f.posted();
    const { env, deployment, configuration, db } = f.application;
    const noChainKaraoke = async () => {
      const config = configuration();
      const response = await communityFetch(
        new Request(`${deployment.origin}/api/public/posts/${postId}/karaoke`),
        env,
        {
          deployment,
          configuration: async () => config,
          freshConfiguration: async () => config,
          verifyLogin: async () => true,
          creatorHealth: async () => false,
          publicReads: {
            client: new Proxy(
              {},
              {
                get() {
                  throw new Error("waiting karaoke must not ask the chain");
                },
              },
            ) as never,
            profile: {
              ...deployment.posts,
              deploymentBlock: BigInt(deployment.posts.deploymentBlock),
            },
          },
        },
      );
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    };

    // An empty learner attempt returns { state: "none" } from D1 without asking the chain.
    const emptyAttempt = await karaokeAttempt(
      {
        env,
        db,
        config: configuration(),
        reads: {
          client: new Proxy(
            {},
            {
              get() {
                throw new Error("empty attempt must not ask the chain");
              },
            },
          ) as never,
          profile: {
            ...deployment.posts,
            deploymentBlock: BigInt(deployment.posts.deploymentBlock),
          },
        },
      },
      { wallet: accounts[2].address.toLowerCase() },
      postId,
    );
    assert.deepEqual(emptyAttempt, { state: "none" });

    // /ready checks activeGeneration without opening the key agent, and distinguishes missing vs transient error.
    let activeGen: number | null | "error" = 1;
    const readyOnlyProxy = communitySpeechService({
      vault: {
        async useApiKey() {
          throw new Error("/ready must not open the key via useApiKey");
        },
        async activeGeneration() {
          if (activeGen === "error") throw new Error("io_busy");
          return activeGen;
        },
      },
    });
    const readyCall = async () => {
      const res = await readyOnlyProxy(
        new Request("https://api.elevenlabs.io/ready", { method: "POST" }),
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    assert.deepEqual(await readyCall(), { status: 200, body: { ready: true } });
    activeGen = null;
    assert.deepEqual(await readyCall(), {
      status: 503,
      body: { error: "speech_credential_missing" },
    });
    activeGen = "error";
    assert.deepEqual(await readyCall(), {
      status: 503,
      body: { error: "speech_credential_unavailable" },
    });

    // No speech key saved: not available (no polling), without adding to songsWithoutKaraoke.
    assert.deepEqual(await noChainKaraoke(), {
      status: 404,
      body: { error: "karaoke_timing_unavailable" },
    });
    assert.equal(await f.withoutKaraoke(), undefined);

    // A transient speech /ready failure answers karaoke_preparing ("not yet"), never unavailable.
    const originalSpeech = env.COMMUNITY_SPEECH_SERVICE;
    for (const transient of [
      async () => {
        throw new Error("socket_temporarily_away");
      },
      async () =>
        Response.json(
          { error: "speech_credential_unavailable" },
          { status: 503 },
        ),
    ]) {
      env.COMMUNITY_SPEECH_SERVICE = { fetch: transient as never };
      assert.deepEqual(await noChainKaraoke(), {
        status: 404,
        body: { error: "karaoke_preparing" },
      });
    }
    env.COMMUNITY_SPEECH_SERVICE = originalSpeech;

    // Speech key saved and voice limit has room: coming (karaoke_preparing).
    f.host.key = "fixture-elevenlabs-key";
    assert.deepEqual(await noChainKaraoke(), {
      status: 404,
      body: { error: "karaoke_preparing" },
    });

    // Day's voice limit used up: coming tomorrow (karaoke_coming_tomorrow), still not permanent.
    f.budget.admission.reserve({
      communityId: f.budget.policy.communityId,
      keyGeneration: f.budget.policy.keyGeneration,
      channel: "website-karaoke",
      requestId: "spent-today",
      payloadDigest: hashText("spent today"),
      units: 1,
    });
    assert(f.budget.admission.dispatch("spent-today").dispatch);
    assert.deepEqual(await noChainKaraoke(), {
      status: 404,
      body: { error: "karaoke_coming_tomorrow" },
    });
    assert.equal(await f.withoutKaraoke(), undefined);

    // An alignment actively running right now still reports preparing even if budget is full.
    const lyricsSha = (
      await db
        .prepare(
          `SELECT json_extract(l.value,'$.sha256') AS sha
           FROM public_post_revisions p, json_each(p.manifest_json,'$.media') l
           WHERE p.post_id=? AND json_extract(l.value,'$.role')='lyrics'
           ORDER BY p.revision DESC LIMIT 1`,
        )
        .bind(postId)
        .first<{ sha: string }>()
    )!.sha;
    await db
      .prepare(
        `INSERT INTO song_alignments(operation_id,community_id,post_id,lyrics_revision,grant_hash,request_hash,request_json,state,started_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        "op-readiness-test",
        configuration().communityId,
        postId,
        1,
        hashText("grant"),
        hashText("request"),
        JSON.stringify({ intent: { lyricsSha256: lyricsSha } }),
        "running",
        Date.now(),
      )
      .run();
    assert.deepEqual(await noChainKaraoke(), {
      status: 404,
      body: { error: "karaoke_preparing" },
    });

    // Failed for good: unavailable, and hidden from Karaoke after next load.
    await db
      .prepare("UPDATE song_alignments SET state='unavailable' WHERE operation_id='op-readiness-test'")
      .run();
    assert.deepEqual(await noChainKaraoke(), {
      status: 404,
      body: { error: "karaoke_timing_unavailable" },
    });
    assert.deepEqual(await f.withoutKaraoke(), [postId]);

    // Tries spent on an uncertain alignment: unavailable and listed in songsWithoutKaraoke.
    await db
      .prepare("UPDATE song_alignments SET state='uncertain' WHERE operation_id='op-readiness-test'")
      .run();
    await db
      .prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,'3')")
      .bind(`karaokeTries:${configuration().communityId}:${postId}:1`)
      .run();
    assert.deepEqual(await noChainKaraoke(), {
      status: 404,
      body: { error: "karaoke_timing_unavailable" },
    });
    assert.deepEqual(await f.withoutKaraoke(), [postId]);
  },
);

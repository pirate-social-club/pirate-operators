// One lyrics file that no gateway and no local copy has any more, and a song
// that a hundred newer ones pushed out of the list. Both over the installed
// routes, the mounted bot and a local chain. Guarded here: a feed, a reward
// list or a bot that fails as a whole because of one file, a song that stays
// without lyrics after its file is back, a bot that forgets older songs or
// still serves a withdrawn one, and a list that waits for each file in turn.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createWalletClient, http, type Hex } from "viem";
import { canonical, hashJson } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import type { PostManifest } from "../packages/community/post-manifest.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import {
  communityFetch,
  TelegramSignupFreeStateImplementation,
  type CommunityEnv,
} from "../services/community-application.ts";
import { readableLyrics } from "../services/community-public.ts";
import { publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Controller, web2Publisher } from "./fixtures/web2-first-song-chain.ts";
import { journalFixture } from "./telegram-fixture.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
interface Button { text: string; callback_data?: string; url?: string }
interface Sent { method: string; text: string; message: number; buttons: Button[]; audio?: number }

/** The site's own bot object. Only the host's Telegram proxy is simulated. */
function mountedBot(f: Fixture) {
  const journal = journalFixture(),
    sent: Sent[] = [],
    bot = { botId: "8342015672", generation: 1 },
    chat = 5001;
  let alarm: number | null = null,
    update = 1000;
  const alarms = {
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => { alarm = at; },
    deleteAlarm: async () => { alarm = null; },
  };
  const service = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init),
        { pathname } = new URL(request.url);
      if (pathname === "/v1/verify-webhook" || pathname === "/v1/active") return Response.json(bot);
      const method = pathname.slice("/v1/bot/".length),
        message = 700 + sent.length;
      if (method === "sendAudio") {
        const form = await request.formData();
        sent.push({ method, text: String(form.get("title")), message, buttons: [], audio: (form.get("audio") as File).size });
        return Response.json({ ok: true, result: { message_id: message } });
      }
      const body = (await request.json()) as {
        text?: string; message_id?: number; reply_markup?: { inline_keyboard?: Button[][] };
      };
      if (method === "pinChatMessage" || method === "unpinChatMessage") return Response.json({ ok: true, result: true });
      const id = body.message_id ?? message;
      sent.push({ method, text: body.text ?? "", message: id, buttons: body.reply_markup?.inline_keyboard?.flat() ?? [] });
      return Response.json({ ok: true, result: { message_id: id } });
    },
  } as unknown as Fetcher;
  const env = f.application.env;
  env.COMMUNITY_TELEGRAM_SERVICE = service;
  const object = new TelegramSignupFreeStateImplementation(
    { storage: { ...journal.storage, ...alarms, transaction: async (run: (t: typeof alarms) => unknown) => run(alarms) } } as unknown as DurableObjectState,
    env,
  );
  env.TELEGRAM_SIGNUP_FREE = { getByName: () => object } as unknown as DurableObjectNamespace;
  const person = { id: chat, is_bot: false },
    place = { date: Math.floor(Date.now() / 1000), chat: { id: chat, type: "private" } };
  /** What the bot sends for one update. */
  const deliver = async (body: object, expected = 1): Promise<Sent[]> => {
    const start = sent.length,
      reply = await f.application.fetch("/api/telegram/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "proxied" },
        body: JSON.stringify({ update_id: ++update, ...body }),
      });
    assert.equal(reply.status, 200, await reply.clone().text());
    for (let seen = start, run = 0; run < 10 && sent.length < start + expected; run++) {
      await object.alarm();
      if (sent.length > seen) {
        seen = sent.length;
        run = -1;
      }
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.equal(sent.length, start + expected, JSON.stringify(sent.slice(start)));
    return sent.slice(start);
  };
  const message = (text: string) => ({ message: { ...place, message_id: update, from: person, text } }),
    callback = (on: Sent, button: Button) => ({
      callback_query: {
        id: `press-${update}`, from: person, data: button.callback_data,
        message: { ...place, message_id: on.message, from: { id: Number(bot.botId), is_bot: true } },
      },
    });
  return {
    close: journal.close,
    say: async (text: string): Promise<Sent> => (await deliver(message(text)))[0]!,
    sayMany: (text: string, expected: number) => deliver(message(text), expected),
    press: async (on: Sent, button: Button): Promise<Sent> => (await deliver(callback(on, button)))[0]!,
    pressMany: (on: Sent, button: Button, expected: number) => deliver(callback(on, button), expected),
  };
}

/** The same community with simulated prizes, and nothing else, selected. */
function withRewards(f: Fixture): CommunityEnv {
  const { deployment, env } = f.application,
    address = (byte: string) => `0x${byte.repeat(20)}` as Hex,
    profile: RewardsProfile = {
      schema: "pirate.manual-rewards/1",
      programId: hashJson("missing lyrics program") as Hex,
      mode: "simulated",
      chainId: 6343,
      token: address("71"),
      decimals: 6,
      payoutWallet: address("72"),
      ticketWallet: address("73"),
      operatorWallet: web2Controller.address.toLowerCase() as Hex,
      veryAppId: "offline-missing-lyrics",
      rpcUrl: "https://reward-chain.test/rpc",
      resultSourceHash: hashJson("missing lyrics source") as Hex,
    };
  return {
    ...env,
    REWARDS_PROFILE_JSON: JSON.stringify(profile),
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1",
      communityId: deployment.directoryProfile.communityId,
      installationId: deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(deployment),
      activities: {
        study: null, karaoke: null, dance: null,
        rewards: { kind: "web2-song-rewards/1", profileHash: hashJson(profile) },
      },
    }),
  };
}

/** Songs that reach the chain after `like`, each in its own transaction. */
async function postNewer(f: Fixture, like: PostManifest, count: number) {
  const { client, contents } = f.chain,
    wallet = createWalletClient({
      account: web2Publisher, chain: client.chain,
      transport: http(client.chain!.rpcUrls.default.http[0]),
    });
  let nonce = await client.getTransactionCount({ address: web2Publisher.address }),
    last: Hex | undefined;
  for (let index = 0; index < count; index++) {
    const post = { ...like, postId: hashJson(["newer song", index]) as Hex, title: `Newer song ${index}` },
      bytes = new TextEncoder().encode(canonical(post)),
      pin = await preparePin(bytes, "application/json");
    contents.set(pin.uri.slice(7), bytes);
    last = await wallet.writeContract({
      address: like.postsContract as Hex, abi: postsAbi, functionName: "publishRevision",
      args: [like.communityId as Hex, post.postId, 0n, BigInt(like.configurationRevision),
        like.authorId as Hex, 0, pin.sha256, pin.uri],
      nonce: nonce++, gas: 1_000_000n, gasPrice: 1_000_000n,
    });
  }
  assert.equal((await client.waitForTransactionReceipt({ hash: last! })).status, "success");
  await f.chain.rpc("anvil_mine", ["0x40", "0x0"]);
}

test("one missing lyrics file stops nothing, and the bot still knows a song behind a hundred newer ones", { timeout: 240_000 }, async (t) => {
  const lines = Array.from({ length: 12 }, (_, line) => `We sail past island number ${line + 1}`),
    f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, lyrics: lines.join("\n") });
  t.after(f.close);
  const { env, db, fetch: call } = f.application,
    owner = await f.login(),
    operator = await f.login("controller");
  const published = async () => {
    const { submissionId } = await f.publish(owner);
    return (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId).first<{ post_id: string }>())!.post_id;
  };
  const older = await published(),
    newer = await published();
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  type View = { manifest: { postId: string; title: string }; lyricsText?: string };
  /** The feed once everything kept from before has run out. */
  const feed = async () => {
    now += 100_000;
    const response = await call("/api/feed"),
      body = (await response.json()) as { posts?: View[] };
    await Promise.all(refreshes);
    refreshes = [];
    assert.equal(response.status, 200, JSON.stringify(body));
    return Object.fromEntries(body.posts!.map((post) => [post.manifest.postId, post.lyricsText]));
  };
  const whole = { [older]: lines.join("\n"), [newer]: lines.join("\n") };
  assert.deepEqual(await feed(), whole);

  const bot = mountedBot(f);
  t.after(bot.close);
  const site = f.application.deployment.origin,
    songs = async () => {
      const list = await bot.say("/start");
      return { list, buttons: list.buttons.filter((button) => button.callback_data) };
    },
    first = await songs();
  assert.equal(first.buttons.length, 2);
  // The newest song is listed first.
  assert.match((await bot.press(first.list, first.buttons[1]!)).text, /^Say it back with a voice message:\n/);
  // This bot links no accounts, so it knows no rewards and names no song for them.
  const help = "Use /songs to practise, /stop to end a lesson, or /download to save the current song.",
    noRewards = async () => {
      const answer = await bot.say("/rewards");
      assert.deepEqual([answer.method, answer.text, answer.buttons], ["sendMessage", help, []]);
    };
  const chosen = async () => {
    const [website, download] = [await bot.say("/website"), await bot.say("/download")];
    assert.equal(website.buttons[0]?.url, `${site}/#song-${older}`, website.text);
    assert.equal(download.method, "sendAudio", download.text);
    assert.ok(download.audio);
    await noRewards();
  };
  await chosen();

  const proof = (await (await call(`/api/public/posts/${older}/proof`)).json()) as { post: PostManifest },
    file = proof.post.media.find((media) => media.role === "lyrics")!,
    cid = file.uri.slice(7),
    copy = publicIpfsCacheKey(file.uri, file.sha256),
    bytes = f.chain.contents.get(cid)!;
  assert.ok(await env.MEDIA.head(copy));
  f.chain.contents.delete(cid);
  await env.MEDIA.delete(copy);

  await t.test("the feed and the song's own page show it without lyrics", async () => {
    assert.deepEqual(await feed(), { ...whole, [older]: undefined });
    const page = await call(`/api/public/posts/${older}`),
      view = (await page.json()) as View;
    assert.deepEqual([page.status, view.manifest?.postId, view.lyricsText], [200, older, undefined]);
  });

  await t.test("the reward offers and the operator's songs are complete", async () => {
    for (const name of ["0014_reward_closure_snapshots", "0024_reward_claim_expiry", "0030_quicknet", "0032_drawing_sender"])
      await db.batch(
        (await readFile(new URL(`../apps/community-wizard/infra/migrations/${name}.sql`, import.meta.url), "utf8"))
          .replace(/--[^\n]*/g, "").split(";").map((sql) => sql.trim()).filter(Boolean)
          .map((sql) => db.prepare(sql)),
      );
    const rewards = withRewards(f),
      read = async (path: string) => {
        const response = await communityFetch(new Request(site + path, { headers: { cookie: operator.cookie } }), rewards),
          body = await response.json();
        assert.equal(response.status, 200, path + " " + JSON.stringify(body));
        return body as { offers: unknown[]; songs: { postId: string; title: string }[] };
      };
    const renamed = await operator.write(`/api/operator/songs/${older}/title`, "POST",
      JSON.stringify({ title: "Corrected title" }), { "content-type": "application/json" });
    assert.equal(renamed.status, 200);
    assert.deepEqual((await read("/api/rewards/offers")).offers, []);
    assert.deepEqual(
      (await read("/api/operator/rewards")).songs.map(({ postId, title }) => [postId, title]),
      [[newer, "Actual Web2 first song"], [older, "Corrected title"]],
    );
  });

  await t.test("the bot lists the others, and answers what needs no lyrics", async () => {
    const { buttons } = await songs();
    assert.deepEqual(buttons.map((button) => button.text), ["Actual Web2 first song"]);
    await chosen();
  });

  f.chain.contents.set(cid, bytes);
  let listed = first;
  await t.test("the song is whole again as soon as the file is back", async () => {
    assert.deepEqual(await feed(), whole);
    listed = await songs();
    assert.deepEqual(listed.buttons.map((button) => button.text), ["Actual Web2 first song", "Corrected title"]);
  });

  await t.test("a file that comes after the answer is there at the next check", async () => {
    await env.MEDIA.delete(copy);
    f.chain.slowDocuments.set(cid, 3_500);
    assert.deepEqual(await feed(), { ...whole, [older]: undefined });
    // The feed has handed over what goes on behind its answer, and that has ended.
    assert.ok(await env.MEDIA.head(copy));
    f.chain.slowDocuments.clear();
    assert.deepEqual(await feed(), whole);
  });

  await t.test("the bot finds it behind a hundred newer songs", async () => {
    await postNewer(f, proof.post, 100);
    assert.equal((await feed())[older], undefined, "the feed lists the newest hundred only");
    assert.match((await bot.press(listed.list, listed.buttons[1]!)).text, /^Say it back with a voice message:\n/);
    await chosen();
  });

  await t.test("once it is withdrawn, neither its old button nor a command reaches it", async () => {
    const withdrawn = await operator.write(`/api/operator/songs/${older}/withdraw`, "POST", "{}",
      { "content-type": "application/json" });
    assert.equal(withdrawn.status, 200);
    const oldButton = listed.buttons[1]!;
    assert.equal(oldButton.text, "Corrected title");
    assert.ok(oldButton.callback_data);
    const checkWithdrawn = async (answers: Sent[]) => {
      assert.equal(answers.length, 2, JSON.stringify(answers));
      const [notice, list] = answers as [Sent, Sent];
      assert.deepEqual(
        [notice.method, notice.text, notice.buttons],
        ["sendMessage", "This song is no longer available.", []],
      );
      assert.equal(list.method, "sendMessage");
      assert.equal(
        list.text,
        "No songs are ready yet.\n\nVoice messages go to ElevenLabs for speech recognition with provider logging enabled, and Telegram keeps its own copy.",
      );
      assert.deepEqual(list.buttons.map((button) => button.text), ["More songs"]);
      const more = list.buttons[0]!;
      assert.ok(more.callback_data);
      const rest = await bot.press(list, more);
      assert.equal(rest.method, "editMessageText");
      assert.equal(rest.message, list.message);
      assert.equal(
        rest.text,
        "Songs\n\nActual Web2 first song\n\nVoice messages go to ElevenLabs for speech recognition with provider logging enabled, and Telegram keeps its own copy.",
      );
      assert.deepEqual(rest.buttons.map((button) => button.text), ["Actual Web2 first song", "Previous songs"]);
      for (const page of [list, rest]) {
        assert.equal(page.text.includes("Corrected title"), false, page.text);
        assert.equal(
          page.buttons.some((button) =>
            button.text === "Corrected title" || button.callback_data === oldButton.callback_data),
          false,
          JSON.stringify(page.buttons),
        );
      }
    };
    await checkWithdrawn(await bot.pressMany(listed.list, oldButton, 2));
    for (const command of ["/website", "/download"])
      await checkWithdrawn(await bot.sayMany(command, 2));
    await noRewards();
  });
});

// Way to fail: a bot that slept says nothing until the chain confirms quickly again.
test("a bot that starts anew answers while the chain is only slow to confirm", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2,
      lyrics: Array.from({ length: 12 }, (_, line) => `We sail past island number ${line + 1}`).join("\n") }),
    realNow = Date.now;
  let late = 0;
  t.after(async () => {
    Date.now = realNow;
    await f.close();
  });
  Date.now = () => realNow() + late;
  await f.publish(await f.login());
  const pass = async (seconds: number) => {
    late += seconds * 1_000;
    await f.chain.rpc("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1_000)]);
    await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
  };
  await f.chain.holdSafe();
  await pass(Number(f.application.deployment.freshness.maxSafeBlockAgeSeconds) + 100);
  const bot = mountedBot(f);
  t.after(bot.close);
  const list = await bot.say("/start"),
    [song] = list.buttons.filter((button) => button.callback_data);
  assert.ok(song, list.text);
  assert.match((await bot.press(list, song)).text, /^Say it back with a voice message:\n/);
});

// Only the clock, the timers and the gateways are simulated.
test("many files that no gateway answers for cost a list one short wait, and it is kept", async (t) => {
  const copies = new Map<string, Uint8Array<ArrayBuffer>>(),
    posts = await Promise.all(Array.from({ length: 100 }, async (_, index) => {
      const id = {
          chainId: 6343, postsContract: `0x${"2".repeat(40)}` as Hex,
          communityId: hashJson("slow gateways") as Hex, postId: hashJson(["slow", index]) as Hex,
        },
        bytes = new TextEncoder().encode(canonical(createLyrics(id, `one\ntwo ${index}`))),
        pin = await preparePin(bytes, "application/json");
      copies.set(pin.uri, bytes);
      return { ...id, media: [{ role: "lyrics", ...pin }] };
    })),
    // The newest ones, so a limit on reads at a time would keep the rest waiting.
    gone = new Set(posts.slice(0, 20).map((post) => post.media[0]!.uri)),
    ports = {
      transport: () => new Promise<Response>(() => {}),
      contentCache: { read: async (uri: string) => gone.has(uri) ? undefined : copies.get(uri), write: async () => {} },
    } as unknown as Parameters<typeof readableLyrics>[1];
  const clock = (now: number) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now });
  clock(1_800_000_000_000);
  const store = new PublicResultStore({ now: Date.now, unreachable: () => false }),
    list = async () => {
      const started = Date.now();
      let texts: (string | undefined)[] | undefined;
      const work = store.renew("songs:slow", async () =>
        (await readableLyrics(posts as never, ports)).map((lyrics) => lyrics?.sourceText))
        .then((value) => { texts = value; });
      while (!texts && Date.now() - started < 120_000) {
        for (let turn = 0; turn < 200; turn++) await new Promise((done) => setImmediate(done));
        if (!texts) t.mock.timers.tick(1000);
      }
      await work;
      return { texts: texts!, seconds: (Date.now() - started) / 1000 };
    },
    all = posts.map((_, index) => `one\ntwo ${index}`),
    first = await list();
  assert.ok(first.seconds <= 6, `waited ${first.seconds} s`);
  assert.deepEqual(first.texts, all.map((text, index) => (index < 20 ? undefined : text)));
  assert.deepEqual(store.peek("songs:slow"), first.texts);
  gone.clear();
  assert.deepEqual((await list()).texts, all);

  // The first list ends here without giving back its 16 places, as one that the
  // runtime cuts off does. Then the clock is set back an hour.
  t.mock.timers.reset();
  clock(1_800_000_000_000 - 3_600_000);
  gone.add(posts[30]!.media[0]!.uri);
  ports.transport = async () => new Response(copies.get(posts[30]!.media[0]!.uri));
  const after = await readableLyrics([posts[30]] as never, ports).then(([lyrics]) => lyrics?.sourceText);
  assert.equal(after, all[30]);
});

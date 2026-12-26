// The public site while the chain confirms slowly, over the real installed
// routes and a local chain whose safe block stays behind. Guarded here: public
// pages that close with an old safe block, one that stays open past a refusal
// or on a chain that has stopped or is ahead of the clock, a kept answer that
// outlives a refusal another page has met, a removal, a sign-in or a member's
// own private take that has to wait, and an upload, a signature, a new broadcast
// or a video for the public that goes on without a young safe block, also under
// the name of a private take. A broadcast that runs already goes on. A scheduled
// job that needs no chain must not wait for one that does, and one that signs
// or publishes, as the recovery of stored broadcasts does, must wait.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { communityScheduled, communityTick, openPublicPage } from "../services/community-application.ts";
import { saveCheckedState } from "../services/public-checked-state.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other, web2Owner } from "./fixtures/web2-first-song-chain.ts";

test("public pages stay open while the chain is only slow, and nothing else does", { timeout: 300_000 }, async (t) => {
  const { f, ids, owner, renewPolicy } = await publishedClips(3),
    realNow = Date.now;
  let late = 0;
  t.after(async () => {
    Date.now = realNow;
    await f.close();
  });
  Date.now = () => realNow() + late;
  const { env, db, deployment } = f.application,
    { communityId } = f.application.configuration(),
    limit = Number(deployment.freshness.maxSafeBlockAgeSeconds);
  assert.ok(limit < 700);
  // One clip its author keeps private: its playback is no public reading.
  const [hidden, shown, revoked] = ids as [string, string, string],
    controller = await f.login("controller");
  await db
    .prepare("UPDATE community_media SET purpose='private-review',body=json_set(body,'$.purpose','private-review') WHERE id=?")
    .bind(hidden)
    .run();
  const { post_id: song } = (await db.prepare("SELECT post_id FROM media_submissions LIMIT 1").first<{ post_id: string }>())!,
    pages = [
      "/api/feed",
      "/api/public/community",
      `/api/public/songs?after=${song}`,
      "/.well-known/pirate-client.json",
      "/api/capabilities/opening",
      `/api/public/posts/${song}`,
      `/api/public/posts/${song}/audio`,
      `/api/public/posts/${song}/proof`,
      "/api/media/feed",
      `/api/media/${shown}/playback`,
    ];
  let refreshes: Promise<unknown>[] = [];
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const restart = () => { env.PUBLIC_RESULTS = createPublicResults(() => Date.now()); },
    settled = async () => {
      await Promise.allSettled(refreshes);
      refreshes = [];
    },
    read = async () => {
      const answers: Record<string, string> = {};
      for (const page of pages) {
        const response = await f.application.fetch(page);
        answers[page] = `${response.status} ${Buffer.from(await response.arrayBuffer()).toString("base64")}`;
      }
      await settled();
      return answers;
    },
    statuses = async () => Object.values(await read()).map((answer) => Number(answer.slice(0, 3))),
    /** Time passes, and only the newest block follows. */
    pass = async (seconds: number) => {
      late += seconds * 1_000;
      await f.chain.rpc("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1_000)]);
      await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
    },
    post = (path: string, body: unknown) =>
      f.application.fetch(path, {
        method: "POST",
        headers: { origin: deployment.origin, "content-type": "application/json", cookie: owner.cookie },
        body: JSON.stringify(body),
      }),
    reserve = (purpose: string, extra: object = {}) =>
      owner.write("/api/media", "POST", JSON.stringify({ purpose, ...extra }), { "content-type": "application/json" }),
    /** What needs a young safe block, and the error each one answers with. */
    strict = async () => {
      const answers = {
        "community record": await f.application.fetch("/.well-known/pirate-community.json"),
        "public video": await reserve("public-feed"),
        "public video that also names a take": await reserve("public-feed", { note: "private-review" }),
        "a request too long to be read": await reserve("private-review", { note: "x".repeat(9_000) }),
        "public video again": await owner.write(`/api/media/${shown}/retry`, "POST", ""),
        "a completeness check of the setup": await f.application.fetch("/api/capabilities",
          { headers: { "X-Pirate-Setup-Nonce": "0".repeat(64) } }),
      };
      const errors: Record<string, string | undefined> = {};
      for (const [name, response] of Object.entries(answers))
        errors[name] = ((await response.json().catch(() => ({}))) as { error?: string }).error;
      return errors;
    },
    /** Signing in and a member's own practice, and the status of each. */
    practice = async () => {
      const signIn = await post("/api/auth/challenge", { address: web2Owner.address }),
        capabilities = await f.application.fetch("/api/capabilities"),
        clip = `/api/media/${hidden}/playback`,
        own = await f.application.fetch(clip, { headers: { cookie: owner.cookie } }),
        take = (await (await reserve("private-review")).json()) as { error?: string };
      assert.notEqual((await f.application.fetch(clip)).status, 200, "a private take stays private");
      assert.notEqual((await f.application.fetch(clip, { headers: { cookie: controller.cookie } })).status, 200);
      return {
        statuses: [signIn.status, capabilities.status],
        // The clip was made private in the store only, so it has no take that
        // its access is proved with. What counts is that the answer is the same.
        own: [own.status, ((await own.json().catch(() => ({}))) as { error?: string }).error],
        take: take.error,
        offers: (await capabilities.json()) as Record<string, unknown>,
      };
    },
    /** Whether a scheduler's round looks after stored broadcasts. One whose
     * replay was never finished is the first thing it settles, without Swarm. */
    recovers = async (refusal?: RegExp) => {
      const id = crypto.randomUUID(),
        at = Date.now(),
        postId = `0x${"6".repeat(64)}`,
        live = {
          LIVE_HOST_WALLET: web2Owner.address,
          LIVE_SWARM_NODE_URL: "https://swarm-node.example",
          LIVE_SWARM_GATEWAY_URL: "https://swarm-gateway.example",
          LIVE_SWARM_POSTAGE_BATCH_ID: "22".repeat(32),
          LIVE_SWARM_FEED_PRIVATE_KEY: "11".repeat(32),
        };
      await db
        .prepare(
          `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
           SELECT ?,?,?,account_id,?,?,'ended',?,?,? FROM media_submissions LIMIT 1`,
        )
        .bind(communityId, id, crypto.randomUUID(), postId, `unfinished-${id}`,
          JSON.stringify({ id, communityId, postId, state: "ended", replayPending: true, replayUntilMs: at - 1_000 }), at, at)
        .run();
      const round = communityScheduled({ ...env, ...live });
      if (refusal) await assert.rejects(round, refusal);
      else await round.catch(() => undefined);
      const row = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id=?").bind(id).first<{ broadcast_json: string }>();
      await db.prepare("DELETE FROM live_broadcasts WHERE broadcast_id=?").bind(id).run();
      return "replayLostAtMs" in (JSON.parse(row!.broadcast_json) as object);
    },
    refused = (errors: Record<string, string | undefined>) => {
      for (const [name, error] of Object.entries(errors))
        assert.equal(error, "community_authority_unavailable", name);
    };

  restart();
  const plain = await read();
  for (const [page, answer] of Object.entries(plain)) assert.ok(answer.startsWith("200 "), page);
  for (const [name, error] of Object.entries(await strict()))
    assert.notEqual(error, "community_authority_unavailable", name);
  assert.equal(
    await saveCheckedState({ store: env.PUBLIC_RESULTS!, db, bucket: env.MEDIA, communityId }),
    "saved",
  );
  const before = await practice();
  assert.deepEqual(before.statuses, [200, 200]);
  assert.deepEqual([before.offers.upload, before.offers.publication, before.offers.waiting], [true, true, undefined]);
  const held = await f.chain.holdSafe();

  await t.test("a warm 90 s authority answer still omits communityId when publisher or dance checks fail", async () => {
    const readSession = async ({ cookie }: { cookie: string }) => {
      const response = await f.application.fetch("/api/session", { headers: { cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as Record<string, unknown>;
    };
    const healthyOwner = await readSession(owner),
      healthyController = await readSession(controller);
    assert.deepEqual([healthyOwner.publisher, healthyOwner.communityId], [true, communityId]);
    assert.deepEqual(
      [healthyController.operator, healthyController.publisher, healthyController.danceBootstrap, healthyController.communityId],
      [true, false, true, communityId],
    );

    const safeBlock = await f.chain.client.getBlock({ blockNumber: held }),
      ageNow = Math.floor(Date.now() / 1_000) - Number(safeBlock.timestamp);
    await pass(Math.max(0, limit - ageNow - 30));
    restart();
    assert.equal((await f.application.fetch("/api/feed")).status, 200);
    await settled();
    await pass(45);
    assert.ok(Math.floor(Date.now() / 1_000) - Number(safeBlock.timestamp) > limit);
    assert.ok(env.PUBLIC_RESULTS!.peek(`authority:${communityId}`));

    const staleOwner = await readSession(owner),
      staleController = await readSession(controller);
    assert.deepEqual([staleOwner.publisher, staleOwner.communityId], [false, undefined]);
    assert.deepEqual(
      [staleController.operator, staleController.publisher, staleController.danceBootstrap, staleController.communityId],
      [true, false, true, communityId],
    );

    const savedDance = env.DANCE_PRIVATE_V2_INPUTS;
    assert.ok(savedDance);
    env.DANCE_PRIVATE_V2_INPUTS = {
      ...savedDance,
      policy: { ...savedDance.policy, rulesEpoch: savedDance.policy.rulesEpoch + 1 },
    };
    try {
      const degradedDance = await readSession(controller);
      assert.deepEqual([degradedDance.danceBootstrap, degradedDance.communityId], [false, undefined]);
    } finally {
      env.DANCE_PRIVATE_V2_INPUTS = savedDance;
    }
  });

  for (const [name, seconds] of [["700 s", 700], ["several hours", 5 * 3_600]] as const)
    await t.test(`a safe block of ${name} closes no public page and opens nothing else`, async () => {
      await pass(seconds);
      assert.deepEqual(await read(), plain, "what was kept has long run out");
      await pass(20);
      assert.deepEqual(await read(), plain, "kept, and checked again behind it");
      assert.deepEqual(await read(), plain, "that check did not end it");
      restart();
      assert.deepEqual(await read(), plain, "a new process, with nothing kept");
      restart();
      assert.equal(await openPublicPage(env), "opened");
      // The chain could be a node that lags behind what is stored here.
      await db.prepare("UPDATE public_configurations SET revision=revision+1").run();
      restart();
      assert.equal(await openPublicPage(env), "nothing");
      await db.prepare("UPDATE public_configurations SET revision=revision-1").run();
      restart();
      refused(await strict());
      const slow = await practice();
      assert.deepEqual(slow.statuses, before.statuses);
      assert.deepEqual([slow.take, slow.own], [before.take, before.own], "a private take is judged as before");
      assert.deepEqual([slow.offers.upload, slow.offers.publication, slow.offers.waiting], [false, false, true]);
      assert.notEqual(slow.offers.publicVideoPublishing, true);
      assert.notEqual(slow.offers.rewards, true);
    });

  await t.test("somebody signs in while it is slow", async () => {
    const again = await f.login();
    assert.equal((await f.application.fetch("/api/session", { headers: { cookie: again.cookie } })).status, 200);
  });

  await t.test("jobs that need no chain do not wait for it", async () => {
    // Asked for above and never signed. A used one belongs to a session.
    const count = async () =>
      (await db.prepare("SELECT COUNT(*) AS n FROM login_challenges WHERE consumed=0").first<{ n: number }>())!.n;
    await db.prepare("UPDATE login_challenges SET expires_at=? WHERE consumed=0").bind(Date.now() - 2 * 86_400_000).run();
    assert.ok((await count()) > 0);
    await assert.rejects(communityTick(env), /community_authority_unavailable/);
    assert.equal(await count(), 0, "old sign-ins are deleted");
    assert.equal(await recovers(/community_authority_unavailable/), false, "stored broadcasts wait");
  });

  // The row and the files are what a start on this server's own storage leaves.
  await t.test("a broadcast that runs already goes on, and no other starts", async () => {
    const id = crypto.randomUUID(),
      setupId = crypto.randomUUID(),
      postId = `0x${"5".repeat(64)}`,
      slug = "slow-chain-live",
      at = Date.now(),
      { account_id: accountId } = (await db.prepare("SELECT account_id FROM media_submissions LIMIT 1").first<{ account_id: string }>())!;
    await db
      .prepare(
        `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
         VALUES(?,?,?,?,?,?,'live',?,?,?)`,
      )
      .bind(communityId, id, setupId, accountId, postId, slug, JSON.stringify({
        schema: "pirate.community-live-broadcast/1", id, setupId, communityId, accountId, postId, slug,
        title: "Slow chain live", state: "live", startedAtMs: at, updatedAtMs: at, replayUntilMs: at + 86_400_000,
        playlistPath: `/api/public/live/${postId}/live.m3u8`,
      }), at, at)
      .run();
    const upload = async (name: string, text: string, as = owner) =>
        (await as.write(`/api/live/broadcast/${id}/file/${name}`, "PUT", text, { "content-length": String(text.length) })).status,
      watch = async (path: string) => {
        const response = await f.application.fetch(path);
        return [response.status, await response.text()];
      },
      state = async () => (JSON.parse((await watch(`/api/public/live/${postId}`))[1] as string) as { broadcast: { state: string } }).broadcast.state;
    assert.equal(await upload("live.m3u8", "#EXTM3U\n"), 201);
    assert.equal(await upload("segment-1.m4s", "first segment"), 201);
    assert.notEqual(await upload("segment-2.m4s", "not the host", controller), 201);
    assert.deepEqual(await watch(`/api/public/live/${postId}/live.m3u8`), [200, "#EXTM3U\n"]);
    assert.deepEqual(await watch(`/api/public/live/${postId}/segment-1.m4s`), [200, "first segment"]);
    assert.equal((await watch(`/api/public/live-post/${slug}`))[0], 200);
    assert.equal(await state(), "live");
    const start = await owner.write("/api/live/setup", "POST", JSON.stringify({ requestId: "slow-chain-start-1", title: "Another" }),
      { "content-type": "application/json" });
    assert.deepEqual([start.status, await start.json()], [503, { error: "community_authority_unavailable" }]);
    const end = await owner.write(`/api/live/broadcast/${id}/end`, "POST", "{}", { "content-type": "application/json" });
    assert.equal(end.status, 200, await end.clone().text());
    assert.equal(await state(), "ended");
    assert.deepEqual(await watch(`/api/public/live/${postId}/segment-1.m4s`), [200, "first segment"], "its replay");
    // The feed names broadcasts too. What follows compares with the first answers.
    await db.prepare("DELETE FROM live_broadcasts WHERE broadcast_id=?").bind(id).run();
  });

  await t.test("a chain that has stopped is not a slow one", async () => {
    restart();
    late += (limit + 60) * 1_000;
    assert.ok((await statuses()).every((status) => status === 503));
    assert.equal(await recovers(/community_authority_unavailable/), false, "stored broadcasts wait");
    await pass(0);
    assert.deepEqual(await read(), plain);
  });

  await t.test("nor is one whose newest block is from the future", async () => {
    late -= 3_600_000;
    restart();
    assert.ok((await statuses()).every((status) => status === 503));
    restart();
    assert.equal(await openPublicPage(env), "nothing");
    late += 3_600_000;
    restart();
    assert.deepEqual(await read(), plain);
  });

  await t.test("a configuration changed meanwhile ends it, until the chain confirms the new one", async () => {
    await f.chain.nextRevision();
    await pass(20);
    // One page serves what was kept, and the check behind it is refused.
    assert.equal((await f.application.fetch("/api/feed")).status, 200);
    await settled();
    assert.ok((await statuses()).every((status) => status === 503), "that ends what every page had kept");
    restart();
    assert.ok((await statuses()).every((status) => status === 503), "nor does a new process open it");
    f.chain.lagCalls(true);
    restart();
    assert.ok((await statuses()).every((status) => status >= 500), "nor a node that does not have it yet");
    f.chain.lagCalls(false);
    refused(await strict());
    const closed = await practice();
    assert.deepEqual([...closed.statuses, closed.own[0]], [503, 503, 503], "nor does practice go on with the old one");
    assert.equal(await recovers(/community_(authority_unavailable|configuration_changed)/), false, "stored broadcasts wait");
    f.chain.releaseSafe();
    await f.chain.rpc("anvil_mine", ["0x80", "0x0"]);
    renewPolicy();
    assert.ok((await statuses()).every((status) => status === 200));
  });

  let slowMember: { authorId: string; coverRef: string } | undefined;

  await t.test("the author and the community owner take away while it is slow", async () => {
    await f.chain.holdSafe();
    await pass(700);
    assert.ok((await statuses()).every((status) => status === 200));
    const json = { "content-type": "application/json" },
      title = await controller.write(`/api/operator/songs/${song}/title`, "POST", JSON.stringify({ title: "Other" }), json);
    assert.deepEqual([title.status, await title.json()], [503, { error: "community_authority_unavailable" }]);
    // What a page opened now asks before it offers any of this.
    const ask = async (path: string, { cookie }: { cookie: string }) => {
        const response = await f.application.fetch(path, { headers: { cookie } });
        assert.equal(response.status, 200, `${path} ${await response.clone().text()}`);
        return (await response.json()) as Record<string, unknown>;
      },
      session = await ask("/api/session", controller),
      author = await ask("/api/session", owner),
      own = (await ask("/api/media", owner)) as { items: { id: string }[] };
    assert.deepEqual([session.operator, session.publisher, session.danceBootstrap], [true, false, false]);
    assert.deepEqual([author.operator, author.publisher, author.danceBootstrap], [undefined, false, false]);
    assert.equal(session.communityId, undefined);
    assert.equal(author.communityId, undefined);
    assert.ok(own.items.some(({ id }) => id === shown), "the author finds the clip");
    assert.equal((await f.application.fetch("/api/media")).status, 401);
    for (const [remove, page] of [
      [() => owner.write(`/api/media/${shown}`, "DELETE", ""), `/api/media/${shown}/playback`],
      [() => controller.write(`/api/media/${revoked}/revoke`, "POST", ""), `/api/media/${revoked}/playback`],
      [() => controller.write(`/api/operator/songs/${song}/withdraw`, "POST", "{}", json), `/api/public/posts/${song}/audio`],
    ] as const) {
      assert.equal((await f.application.fetch(page)).status, 200, page);
      const response = await remove();
      assert.ok(response.ok, `${page} ${await response.text()}`);
      assert.ok([404, 410].includes((await f.application.fetch(page)).status), page);
    }
    const { items } = (await (await f.application.fetch("/api/media/feed")).json()) as { items: unknown[] };
    assert.deepEqual(items, []);
    // Its link says the same as the feed, which no longer lists it.
    const gone = await f.application.fetch(`/api/public/posts/${song}`),
      { posts } = (await (await f.application.fetch("/api/feed")).json()) as { posts: unknown[] };
    assert.deepEqual([gone.status, await gone.json(), posts], [404, { error: "public_song_not_found" }, []]);

    // Blocking, listing blocked accounts and removing profile pictures stay usable while slow.
    const profilesSql = await readFile(
      new URL("../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url),
      "utf8",
    );
    await db.batch(
      profilesSql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
    const member = await f.login("other");
    const rgba = { publicConsent: true, width: 1, height: 2, rgbaBase64: "AQID/wQFBv8=" };
    const saved = await member.write(
      "/api/profile/owner",
      "PUT",
      JSON.stringify({
        mutationId: crypto.randomUUID(),
        expectedRevision: 0,
        displayName: "Slow chain member",
        bio: null,
        avatarRef: null,
        coverRef: null,
        uploads: { avatar: rgba, cover: { ...rgba, width: 2, height: 1 } },
      }),
      json,
    );
    assert.equal(saved.status, 200, await saved.clone().text());
    const { profile: memberProfile } = (await saved.json()) as {
      profile: { authorId: string; revision: number; avatarRef: string; coverRef: string };
    };
    const memberAuthorId = memberProfile.authorId;
    slowMember = { authorId: memberAuthorId, coverRef: memberProfile.coverRef };

    // A non-controller is still refused on every operator profile route.
    for (const denied of [
      await f.application.fetch("/api/profile/operator/blocked", { headers: { cookie: owner.cookie } }),
      await f.application.fetch(`/api/profile/operator/block/${memberAuthorId}`, { headers: { cookie: owner.cookie } }),
      await owner.write(`/api/profile/operator/block/${memberAuthorId}`, "POST", JSON.stringify({ blocked: true }), json),
      await owner.write(
        "/api/profile/operator/remove-media",
        "POST",
        JSON.stringify({ mediaRef: memberProfile.avatarRef, expectedRevision: 1 }),
        json,
      ),
    ]) {
      assert.deepEqual([denied.status, await denied.json()], [403, { error: "profile_operator_required" }]);
    }

    assert.deepEqual(
      await ask(`/api/profile/operator/block/${memberAuthorId}`, controller),
      { blocked: false },
    );
    const blockedRes = await controller.write(
      `/api/profile/operator/block/${memberAuthorId}`,
      "POST",
      JSON.stringify({ blocked: true }),
      json,
    );
    assert.deepEqual([blockedRes.status, await blockedRes.json()], [200, { blocked: true }]);
    assert.deepEqual(
      await ask("/api/profile/operator/blocked", controller),
      { accounts: [{ authorId: memberAuthorId, displayName: "Slow chain member" }] },
    );
    assert.deepEqual(
      await ask(`/api/profile/operator/block/${memberAuthorId}`, controller),
      {
        blocked: true,
        revision: 1,
        avatarRef: memberProfile.avatarRef,
        coverRef: memberProfile.coverRef,
      },
    );
    const removedAvatar = await controller.write(
      "/api/profile/operator/remove-media",
      "POST",
      JSON.stringify({ mediaRef: memberProfile.avatarRef, expectedRevision: 1 }),
      json,
    );
    assert.deepEqual([removedAvatar.status, await removedAvatar.json()], [200, { revision: 2 }]);
    const unblockedRes = await controller.write(
      `/api/profile/operator/block/${memberAuthorId}`,
      "POST",
      JSON.stringify({ blocked: false }),
      json,
    );
    assert.deepEqual([unblockedRes.status, await unblockedRes.json()], [200, { blocked: false }]);
    assert.deepEqual(await ask("/api/profile/operator/blocked", controller), { accounts: [] });
  });

  await t.test("the community owner still reads that the chain cannot be read, and nobody else does", async () => {
    await communityTick(env).catch(() => undefined);
    await pass(65);
    const jobs = async ({ cookie }: { cookie: string }) => {
      const response = await f.application.fetch("/api/notifications", { headers: { cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      const { items } = (await response.json()) as { items: { kind: string; job?: string }[] };
      return items.flatMap(({ kind, job }) => (kind === "site_job_failing" ? [job] : []));
    };
    assert.deepEqual(await jobs(controller), ["authority"]);
    assert.deepEqual(await jobs(owner), []);
    assert.equal((await f.application.fetch("/api/notifications")).status, 401);
  });

  await t.test("operator profile moderation checks current authority live when configuration changes while slow", async () => {
    assert.ok(slowMember);
    const json = { "content-type": "application/json" };
    await f.chain.nextRevision();
    await pass(20);
    for (const refusedRes of [
      await f.application.fetch("/api/profile/operator/blocked", { headers: { cookie: controller.cookie } }),
      await f.application.fetch(`/api/profile/operator/block/${slowMember.authorId}`, { headers: { cookie: controller.cookie } }),
      await controller.write(`/api/profile/operator/block/${slowMember.authorId}`, "POST", JSON.stringify({ blocked: true }), json),
      await controller.write(
        "/api/profile/operator/remove-media",
        "POST",
        JSON.stringify({ mediaRef: slowMember.coverRef, expectedRevision: 2 }),
        json,
      ),
    ]) {
      assert.equal(refusedRes.status, 503);
      assert.deepEqual(await refusedRes.json(), { error: "community_configuration_changed" });
    }
  });

  await t.test("once the safe block is young again, stored broadcasts are looked after", async () => {
    await pass(20);
    f.chain.releaseSafe();
    await f.chain.rpc("anvil_mine", ["0x80", "0x0"]);
    renewPolicy();
    assert.equal(await recovers(), true);
  });
});

// Guarded here: a community without any activity that stores no revision, and so
// shows the songs of a revoked publisher again when a node lags behind it.
test("a songs-only community never goes back to an earlier configuration", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 }),
    realNow = Date.now;
  let late = 0,
    refreshes: Promise<unknown>[] = [];
  t.after(async () => {
    Date.now = realNow;
    await f.close();
  });
  Date.now = () => realNow() + late;
  await f.publish(await f.login());
  const { env, db } = f.application,
    { communityId, publisher, postsContract } = f.application.configuration();
  assert.equal(env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON, undefined);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const restart = () => { env.PUBLIC_RESULTS = createPublicResults(() => Date.now()); },
    feed = async () => {
      const response = await f.application.fetch("/api/feed"),
        body = (await response.json()) as { posts?: unknown[]; error?: string };
      await Promise.allSettled(refreshes);
      refreshes = [];
      return [response.status, body.posts?.length ?? body.error];
    },
    stored = async () =>
      (await db.prepare("SELECT revision FROM public_configurations ORDER BY revision").all<{ revision: number }>())
        .results.map(({ revision }) => revision);

  // Every installation has the table of clips, also one that shows none.
  const clips = await readFile(
    new URL("../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url), "utf8");
  await db.batch(clips.replace(/--[^\n]*/g, "").split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
    .map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
  // The release before this one stored no revision for such a community.
  await db.prepare("DELETE FROM public_configurations").run();
  restart();
  assert.deepEqual(await feed(), [200, 1]);
  assert.deepEqual(await stored(), [1], "the first reading after the upgrade stores it");
  assert.equal((await f.application.fetch("/api/capabilities/opening")).status, 200);
  assert.equal(await saveCheckedState({ store: env.PUBLIC_RESULTS!, db, bucket: env.MEDIA, communityId }), "saved");

  const before = await f.chain.rpc("evm_snapshot", []);
  await f.chain.nextRevision({
    publisher: web2Other.address.toLowerCase() as typeof publisher,
    publisherRevocations: [{ postsContract, publisher, fromBlock: "0" }],
  });
  restart();
  assert.deepEqual(await feed(), [200, 0]);
  assert.deepEqual(await stored(), [1, 2]);

  // Now the chain is a node that has nothing of the second revision.
  assert.equal(await f.chain.rpc("evm_revert", [before]), true);
  const refused = [503, "web2_configuration_cache_changed"];
  restart();
  assert.deepEqual(await feed(), refused, "with a young safe block");
  await f.chain.holdSafe();
  late += 700_000;
  await f.chain.rpc("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1_000)]);
  await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
  restart();
  assert.deepEqual(await feed(), refused, "and with an old one");
  restart();
  assert.equal(await openPublicPage(env), "nothing");
  assert.deepEqual(await stored(), [1, 2]);
});

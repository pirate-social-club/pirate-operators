// What the chain has proved about the public page, saved for the next process.
// Over the real installed routes and a local chain, on a fake clock for the
// reuse only. Guarded here: a removed clip or song that a saved state still
// fits, private data in the saved object, a refusal that a restart forgets, and
// a damaged or foreign object that is used.
import assert from "node:assert/strict";
import test from "node:test";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import {
  fittingState,
  loadCheckedState,
  saveCheckedState,
  type CheckedState,
} from "../services/public-checked-state.ts";
import { warmDuring } from "../services/public-result-warmup.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";

/** Each way a clip stops being public, as its own row then says it. */
const REMOVALS = {
  withdrawn: "state='withdrawn',body=json_set(body,'$.state','withdrawn')",
  revoked: "state='revoked',body=json_set(body,'$.state','revoked')",
  expired: "expires_at=1,body=json_set(body,'$.expiresAt',1)",
  "made private": "purpose='private-review',body=json_set(body,'$.purpose','private-review')",
} as const;

test("the last checked state outlives the process and fits only what is unchanged", { timeout: 300_000 }, async (t) => {
  const kinds = Object.keys(REMOVALS) as (keyof typeof REMOVALS)[],
    // One clip for each removal, one that stays, one without the public consent.
    { f, ids } = await publishedClips(kinds.length + 2);
  t.after(f.close);
  const { env, db } = f.application,
    { communityId } = f.application.configuration(),
    bucket = env.MEDIA,
    unconsented = ids.at(-1)!,
    staying = ids.at(-2)!,
    proved = ids.slice(0, -1);
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  const store = createPublicResults(() => now),
    save = () => saveCheckedState({ store, db, bucket, communityId, now: () => now }),
    load = () => loadCheckedState(bucket, communityId, () => {}),
    loaded = async () => {
      const state = await load();
      assert.ok(state);
      return state;
    },
    fitting = async () => {
      const { songs, clips } = await fittingState(db, await loaded());
      return { songs: songs.length, clips: clips.map((clip) => clip.id) };
    },
    check = async () => {
      for (const path of ["/api/feed", "/api/media/feed"])
        assert.equal((await f.application.fetch(path)).status, 200);
      await Promise.all(refreshes);
      refreshes = [];
    };
  await check(); // Bring the song index up to the chain first.
  env.PUBLIC_RESULTS = store;
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  await db
    .prepare("UPDATE community_media SET body=json_remove(body,'$.publicationConsent') WHERE id=?")
    .bind(unconsented)
    .run();

  await t.test("nothing is saved before a check has proved anything", async () => {
    assert.equal(await save(), "unchanged");
    assert.equal(await load(), undefined);
  });

  await t.test("a complete check is saved with the block of each proof, and nothing private", async () => {
    await check();
    assert.equal(await save(), "saved");
    const state = await loaded(),
      text = JSON.stringify(state),
      head = await f.chain.client.getBlockNumber({ cacheTime: 0 });
    assert.deepEqual(state.clips.map((clip) => clip.id), proved);
    assert.equal(state.songs.posts.length, 1);
    assert.deepEqual(state.configuration.value, JSON.parse(JSON.stringify(f.application.configuration())));
    for (const block of [state.configuration.block, state.songs.block, ...state.clips.map((clip) => clip.block)]) {
      const number = BigInt(block.number);
      assert.ok(number > 0n && number <= head);
      assert.equal((await f.chain.client.getBlock({ blockNumber: number })).hash, block.hash);
    }
    const { results } = await db.prepare("SELECT account_id,body FROM community_media").all<{ account_id: string; body: string }>();
    for (const { account_id, body } of results)
      for (const secret of [account_id, (JSON.parse(body) as { renditionKey: string }).renditionKey])
        assert.ok(!text.includes(secret), secret);
    assert.ok(!text.includes(unconsented));
    assert.deepEqual(await fitting(), { songs: 1, clips: proved });
  });

  await t.test("a state saved before a clip's local copy was deleted still fits after it", async () => {
    const before = await loaded(),
      repository = new MediaRepository(db, communityId);
    await repository.noteTrimmed(await repository.get(staying));
    assert.equal((await repository.get(staying)).renditionTrimmed, true);
    assert.deepEqual(await fitting(), { songs: 1, clips: proved });
    assert.equal(await save(), "unchanged");
    assert.deepEqual(await loaded(), before);
  });

  await t.test("unchanged content is written again only after 10 minutes, for its newer blocks", async () => {
    const first = await loaded();
    assert.equal(await save(), "unchanged");
    for (let minute = 1; minute < 10; minute++) {
      now += 60_000;
      await check();
      assert.equal(await save(), "unchanged", `minute ${minute}`);
    }
    assert.deepEqual(await loaded(), first);
    await f.chain.rpc("anvil_mine", ["0x1", "0x0"]);
    now += 60_000;
    await check();
    assert.equal(await save(), "saved");
    const second = await loaded();
    assert.ok(BigInt(second.songs.block.number) > BigInt(first.songs.block.number));
    assert.deepEqual(await fitting(), { songs: 1, clips: proved });
  });

  await t.test("a failing save fails neither the tick nor hides its error, and is made up for", async () => {
    const failing = <T extends object>(target: T, ...names: string[]) =>
        new Proxy(target, {
          get(real, name) {
            if (names.includes(String(name))) return () => { throw new Error("storage failed"); };
            const value: unknown = Reflect.get(real, name);
            return typeof value === "function" ? value.bind(real) : value;
          },
        }),
      cases = [
        { store, db, bucket: failing(bucket, "put") },
        { store, db: failing(db, "withSession"), bucket },
        { store, db: failing(db, "prepare"), bucket },
      ];
    now += 10 * 60_000;
    await check();
    for (const ports of cases) {
      const results: string[] = [],
        warm = async () => { results.push(await saveCheckedState({ ...ports, communityId, now: () => now })); };
      await warmDuring(async () => {}, warm);
      await assert.rejects(
        warmDuring(async () => { throw new Error("maintenance failed"); }, warm),
        /maintenance failed/,
      );
      assert.deepEqual(results, ["failed", "failed"]);
    }
    assert.equal(await save(), "saved", "without waiting another 10 minutes");
  });

  /** A bucket whose write or removal ends only when the test says so. */
  const slow = (method: "put" | "delete" = "put") => {
      let open!: () => void,
        reach!: () => void;
      const opened = new Promise<void>((done) => { open = done; }),
        reached = new Promise<void>((done) => { reach = done; });
      return {
        open,
        reached,
        bucket: new Proxy(bucket, {
          get(real, name) {
            const value: unknown = Reflect.get(real, name);
            if (typeof value !== "function") return value;
            return name === method
              ? async (...args: unknown[]) => { reach(); await opened; return Reflect.apply(value, real, args) as unknown; }
              : value.bind(real);
          },
        }),
      };
    },
    saveTo = (target: R2Bucket) =>
      saveCheckedState({ store, db, bucket: target, communityId, now: () => now, patience: 20 }),
    /** Until the save hangs in the bucket. The tick may give it up while it still
     * reads the database, and it takes its time from the clock only after that. */
    hangs = async ({ bucket: hanging, reached }: ReturnType<typeof slow>) => {
      assert.equal(await saveTo(hanging), "late");
      await reached;
    },
    until = async (reached: () => Promise<boolean>) => {
      for (let turn = 0; turn < 250; turn++) {
        if (await reached()) return;
        await new Promise((done) => setTimeout(done, 20));
      }
      assert.fail("not reached within 5 s");
    },
    later = async (ms: number) => { now += ms; await check(); };

  await t.test("a write that hangs holds up neither the tick nor the next one, and is not doubled", async () => {
    await later(10 * 60_000);
    const { bucket: hanging, open } = slow(),
      results: string[] = [];
    await warmDuring(async () => {}, async () => { results.push(await saveTo(hanging)); });
    await warmDuring(async () => {}, async () => { results.push(await saveTo(bucket)); });
    assert.deepEqual(results, ["late", "busy"]);
    open();
    await until(async () => (await loaded()).savedAt === now);
    await until(async () => (await save()) === "unchanged");
  });

  await t.test("a late write does not bring back what was refused meanwhile", async () => {
    await later(10 * 60_000);
    const write = slow();
    await hangs(write);
    store.refuse(`songs:${communityId}`, now);
    write.open();
    await until(async () => (await load()) === undefined);
    await later(1_000);
    await until(async () => (await save()) === "saved");
    assert.deepEqual(await fitting(), { songs: 1, clips: proved });
  });

  await t.test("a write given up as lost that still ends is replaced at the next tick", async () => {
    await later(10 * 60_000);
    const write = slow(),
      old = now;
    await hangs(write);
    await later(6 * 60_000);
    assert.equal(await save(), "saved");
    const newer = now;
    assert.equal((await loaded()).savedAt, newer);
    write.open();
    await until(async () => (await loaded()).savedAt === old);
    await until(async () => (await save()) === "saved");
    assert.equal((await loaded()).savedAt, newer);
  });

  await t.test("a removal given up as lost that still ends is made up for at the next tick", async () => {
    await later(1_000);
    store.refuse(`songs:${communityId}`, now);
    const removal = slow("delete");
    await hangs(removal);
    await later(6 * 60_000);
    assert.equal(await save(), "saved");
    removal.open();
    await until(async () => (await load()) === undefined);
    await until(async () => (await save()) === "saved");
    assert.deepEqual(await fitting(), { songs: 1, clips: proved });
  });

  await t.test("songs that changed here before an outage are not a refusal", async () => {
    const before = await loaded();
    store.drop(`songs:${communityId}`);
    f.chain.unavailable(true);
    const answer = await f.application.fetch("/api/feed");
    f.chain.unavailable(false);
    await Promise.allSettled(refreshes);
    refreshes = [];
    assert.notEqual(answer.status, 200);
    assert.equal(await save(), "unchanged");
    assert.deepEqual(await loaded(), before);
  });

  await t.test("a clip that only ran out stays, a refused one leaves at the next tick", async () => {
    const key = `playback:${communityId}:${ids[0]}`;
    await later(91_000);
    assert.notEqual(await save(), "failed");
    store.drop(key);
    assert.equal(await save(), "unchanged");
    assert.deepEqual((await fitting()).clips, proved);
    store.refuse(key, now);
    assert.equal(await save(), "saved");
    assert.deepEqual((await fitting()).clips, proved.slice(1));
    await later(91_000);
    assert.equal(await save(), "saved", "proved again");
    assert.deepEqual((await fitting()).clips, proved);
  });

  const removed = (await db
    .prepare("SELECT state,body FROM community_media WHERE id=?")
    .bind(ids[0]!)
    .first<{ state: string; body: string }>())!;
  for (const [index, kind] of kinds.entries())
    await t.test(`a clip that is ${kind} no longer fits, before any new check`, async () => {
      const id = ids[index]!;
      assert.ok((await fitting()).clips.includes(id), "it fits until then");
      await db.prepare(`UPDATE community_media SET ${REMOVALS[kind]} WHERE id=?`).bind(id).run();
      assert.deepEqual(await fitting(), { songs: 1, clips: proved.slice(index + 1) });
    });

  await t.test("another song neither ends what fits nor shows without its own check", async () => {
    const other = `0x${"ab".repeat(32)}`;
    await db
      .prepare(
        `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
         SELECT community_id,?,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,?,log_index,quarantined FROM public_post_revisions LIMIT 1`,
      )
      .bind(other, other)
      .run();
    const { songs, clips } = await fittingState(db, await loaded());
    assert.deepEqual([songs.length, clips.map((clip) => clip.id)], [1, [staying]]);
    assert.notEqual(songs[0]!.view.manifest.postId, other);
    // What is held was proved with other song rows, so it is not saved again.
    assert.equal(await save(), "unchanged");
    await db.prepare("DELETE FROM public_post_revisions WHERE post_id=?").bind(other).run();
  });

  await t.test("a song that changed here ends its own clips too", async () => {
    await db.prepare("UPDATE public_post_revisions SET quarantined=1").run();
    assert.deepEqual(await fitting(), { songs: 0, clips: [] });
    await db.prepare("UPDATE public_post_revisions SET quarantined=0").run();
    assert.deepEqual(await fitting(), { songs: 1, clips: [staying] });
  });

  await t.test("the block of the songs is known also when another check has moved their index on", async () => {
    now += 91_000;
    let asked = 0;
    const missing: { bind(): unknown; first(): Promise<null> } = { bind: () => missing, first: async () => { asked++; return null; } };
    env.DB = new Proxy(db, {
      get(target, name) {
        if (name === "prepare")
          return (sql: string) =>
            sql.startsWith("SELECT checkpoint_hash FROM chain_scan_state") ? missing : target.prepare(sql);
        const value: unknown = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      await check();
    } finally {
      env.DB = db;
    }
    assert.ok(asked > 0, "the index was asked first");
    assert.equal(await save(), "saved");
    const { block } = (await loaded()).songs;
    assert.equal((await f.chain.client.getBlock({ blockNumber: BigInt(block.number) })).hash, block.hash);
    assert.deepEqual(await fitting(), { songs: 1, clips: [staying] });
  });

  await t.test("a database restored from before a removal gets nothing back from a newer saved state", async () => {
    const { clips } = await loaded(),
      row = () => db.prepare("UPDATE community_media SET state=?,body=? WHERE id=?");
    assert.ok(!clips.some((clip) => clip.id === ids[0]), "it was saved after the removal");
    // The clip is on show again here, exactly as it was before it was withdrawn.
    await row().bind(removed.state, removed.body, ids[0]!).run();
    assert.deepEqual(await fitting(), { songs: 1, clips: [staying] });
    await db.prepare(`UPDATE community_media SET ${REMOVALS.withdrawn} WHERE id=?`).bind(ids[0]!).run();
  });

  await t.test("answers that ran out leave the saved state, a refusal ends it", async () => {
    const before = await loaded();
    now += 91_000;
    assert.equal(await save(), "unchanged");
    assert.deepEqual(await loaded(), before);
    store.refuse(`songs:${communityId}`, now);
    assert.equal(await save(), "removed");
    assert.equal(await load(), undefined);
    await check();
    assert.equal(await save(), "saved");
    assert.deepEqual(await fitting(), { songs: 1, clips: [staying] });
    store.refuse(`configuration:${communityId}`, now);
    assert.equal(await save(), "removed");
    assert.equal(await load(), undefined);
  });

  /** Proves the songs again, with `meanwhile` run once their block is chosen and
   * before they are read. Returns that block and the batches sent after it. */
  const chosen = async (meanwhile: (block: bigint) => Promise<unknown>) => {
    let block: bigint | undefined;
    const batches: { method: string; params: unknown[] }[][] = [],
      send = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (block !== undefined && typeof init?.body === "string" && init.body.startsWith("["))
        batches.push(JSON.parse(init.body) as (typeof batches)[number]);
      return send(input, init);
    };
    env.DB = new Proxy(db, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name);
        if (name !== "prepare") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.startsWith("SELECT checkpoint_hash FROM chain_scan_state")) return statement;
          return {
            bind: (...args: unknown[]) => ({
              first: async () => {
                const row = await statement.bind(...args).first();
                if (block === undefined) {
                  const height = BigInt(String(args[2])) - 1n;
                  await meanwhile(height);
                  block = height;
                }
                return row;
              },
            }),
          };
        };
      },
    });
    try {
      now += 91_000;
      const answer = await f.application.fetch("/api/feed");
      await Promise.all(refreshes);
      refreshes = [];
      assert.equal(answer.status, 200);
    } finally {
      env.DB = db;
      globalThis.fetch = send;
    }
    assert.ok(block !== undefined, "a block was chosen");
    // The song's own proof: its state, its block and its receipt, in one request.
    const proof = batches.find((calls) =>
      ["eth_call", "eth_getBlockByNumber", "eth_getTransactionReceipt"].every((method) =>
        calls.some((call) => call.method === method),
      ),
    );
    assert.ok(proof, "the songs were read in a batch");
    assert.equal(
      proof.find((call) => call.method === "eth_call")!.params[1],
      `0x${block.toString(16)}`,
      "at the chosen block",
    );
    return block;
  };
  const hashAt = async (blockNumber: bigint) =>
    (await f.chain.client.getBlock({ blockNumber })).hash;

  await t.test("the chain moves on between choosing the block and the batch: the songs keep the chosen one", async () => {
    let hash: string | undefined;
    const block = await chosen(async (height) => {
      hash = await hashAt(height);
      await f.chain.rpc("anvil_mine", ["0x5", "0x0"]);
    });
    assert.ok((await f.chain.client.getBlockNumber({ cacheTime: 0 })) >= block + 5n);
    assert.equal(await save(), "saved");
    assert.deepEqual((await loaded()).songs.block, { number: block.toString(), hash });
  });

  // Last: the song index does not go on over a replaced checkpoint by itself.
  await t.test("the chain reorganizes between choosing the block and the batch: nothing is saved under the new block", async () => {
    let before: string | undefined;
    now += 10 * 60_000; // So that unchanged content is written again, for its block.
    const block = await chosen(async (height) => {
        before = await hashAt(height);
        const head = await f.chain.client.getBlockNumber({ cacheTime: 0 });
        await f.chain.rpc("anvil_reorg", [Number(head - height) + 5, []]);
      }),
      after = await hashAt(block);
    assert.notEqual(after, before, "the chosen block was replaced");
    assert.equal(await save(), "saved");
    const state = await loaded();
    // Named by a hash the chain no longer has, so whoever asks for it finds out.
    assert.deepEqual(state.songs.block, { number: block.toString(), hash: before });
    assert.ok(!JSON.stringify(state).includes(after!), "the new block is named nowhere");
  });
});

/** Only what this module uses of a bucket. */
function shelf() {
  const objects = new Map<string, string>();
  return {
    objects,
    bucket: {
      get: async (key: string) => {
        const text = objects.get(key);
        return text === undefined
          ? null
          : { size: text.length, text: async () => text, body: { cancel: async () => {} } };
      },
    } as unknown as R2Bucket,
  };
}

test("a missing, damaged or foreign state is not used, and never an error", async () => {
  const communityId = `0x${"01".repeat(32)}`,
    key = `public-checked-state/v1/${communityId}.json`,
    hash = `0x${"cd".repeat(32)}`,
    block = { number: "12", hash },
    good = {
      schema: "pirate.public-checked-state/2",
      communityId,
      savedAt: 1,
      configuration: { value: { communityId }, block },
      songs: { block, posts: [{ view: { manifest: { postId: hash } }, row: hash }] },
      clips: [{ id: "clip", record: hash, song: hash, title: "Song", published: { sha256: hash }, block, provedAt: 1 }],
    } as unknown as CheckedState,
    { objects, bucket } = shelf(),
    load = (installed: (config: CommunityConfig) => unknown = () => {}) =>
      loadCheckedState(bucket, communityId, installed),
    given = async (value: unknown) => {
      objects.set(key, typeof value === "string" ? value : JSON.stringify(value));
      return load();
    };
  assert.equal(await load(), undefined);
  assert.deepEqual(await given(good), good);
  assert.equal(await load(() => { throw new Error("community_configuration_changed"); }), undefined);
  const text = JSON.stringify(good);
  for (const [name, value] of Object.entries({
    "cut off": text.slice(0, -5),
    empty: "",
    "not an object": "null",
    "too large": text + " ".repeat(8 * 1024 * 1024),
    "another release": { ...good, schema: "pirate.public-checked-state/1" },
    "another community": { ...good, communityId: hash },
    "another community's configuration": { ...good, configuration: { value: { communityId: hash }, block } },
    "no configuration": { ...good, configuration: undefined },
    "a block that is not a height": { ...good, songs: { ...good.songs, block: { number: "-1", hash } } },
    "a block without its hash": { ...good, clips: [{ ...good.clips[0], block: { number: "12" } }] },
    "a clip without its row": { ...good, clips: [{ ...good.clips[0], record: undefined }] },
    "a clip without the time of its proof": { ...good, clips: [{ ...good.clips[0], provedAt: undefined }] },
    "a clip without its bytes": { ...good, clips: [{ ...good.clips[0], published: undefined }] },
    "a damaged looked list": { ...good, looked: { songs: [123], clips: [] } },
  }))
    assert.equal(await given(value), undefined, name);
  // A refusal that cannot be carried out is not reported as done.
  const store = createPublicResults(() => 1_000),
    stuck = { delete: async () => { throw new Error("storage failed"); } } as unknown as R2Bucket;
  store.refuse(`songs:${communityId}`, 1_000);
  assert.equal(await saveCheckedState({ store, db: {} as D1Database, bucket: stuck, communityId }), "failed");
  const broken = { get: async () => { throw new Error("storage failed"); } } as unknown as R2Bucket;
  assert.equal(await loadCheckedState(broken, communityId, () => {}), undefined);
});

// A full page of clips, without a chain: how many are proved at a time, which
// are proved again, and that no clip runs out between two scheduler ticks.
import assert from "node:assert/strict";
import test from "node:test";
import { CommunityError } from "../packages/community/common.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { MediaError } from "../packages/community-media/validation.ts";
import { Mp3WindowFailure } from "../packages/moderation/mp3-frames.ts";
import { publicClipFeed, type PublicClipInput } from "../services/public-clips.ts";
import { warmPublicResults } from "../services/public-result-warmup.ts";
import { createPublicResults } from "../services/public-song-feed.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function page(clips: number) {
  let now = 1_000_000,
    active = 0,
    pages = 0,
    gate = Promise.resolve(),
    refreshes: Promise<unknown>[] = [];
  let listed = clips;
  const rows = Array.from({ length: clips + 1 }, (_, at) => ({ id: `clip-${at}`, purpose: "public-feed" })),
    seen = { proved: [] as string[], most: 0, mostPages: 0, checks: 0 },
    failing = new Map<string, Error>(),
    slow = new Map<string, number>(),
    all = (results: unknown[]) => ({ all: async () => ({ results }) }),
    db = {
      prepare: () => ({
        bind: (...values: unknown[]) =>
          all(rows.slice(0, Math.min(listed, values.at(-1) as number)).map((row) => ({ body: JSON.stringify(row) }))),
      }),
      withSession: () => ({
        prepare: () => ({ bind: () => all([]) }),
        batch: (reads: ReturnType<typeof all>[]) => Promise.all(reads.map((read) => read.all())),
      }),
    } as unknown as D1Database;
  const input = {
    store: createPublicResults(() => now, settle),
    db,
    communityId: "0x1",
    reads: {},
    configuration: async () => {
      seen.mostPages = Math.max(seen.mostPages, ++pages);
      return { communityId: "0x1", configurationRevision: 1 };
    },
    runtime: async () => {
      let calls = 0;
      return {
        media: {
          ports: { repository: new MediaRepository(db, "0x1") },
          provePublicClip: async (id: string) => {
            seen.proved.push(id);
            seen.most = Math.max(seen.most, ++active);
            await settle();
            await gate;
            now += slow.get(id) ?? 0;
            active--;
            const failure = failing.get(id);
            if (failure) throw failure;
            return { record: rows.find((row) => row.id === id), clip: { title: id } };
          },
        },
        current: async () => {
          seen.checks++;
          if (++calls === 2) pages--;
        },
      };
    },
    background: (work: Promise<unknown>) => { refreshes.push(work); },
  } as unknown as PublicClipInput;
  return {
    seen,
    failing,
    slow,
    pass: (ms: number) => { now += ms; },
    /** One more clip becomes ready. */
    add: () => { listed++; },
    /** How many clips are shown, and how many were proved for it. */
    async ask(options: { limit?: number; renew?: boolean } = {}) {
      const before = seen.proved.length,
        { reuse } = await publicClipFeed({ ...input, renew: options.renew }, options.limit ?? 20),
        shown: string[] = [];
      for (const row of rows.slice(0, Math.min(listed, options.limit ?? 20)))
        if (await reuse.proof(row as never)) shown.push(row.id);
      await Promise.all(refreshes);
      refreshes = [];
      return { shown: shown.length, proved: seen.proved.length - before };
    },
    /** A visitor who comes just after a warm-up has begun, whose check takes this long. */
    async besideWarmUp(ms: number) {
      let open!: () => void;
      gate = new Promise<void>((done) => { open = done; });
      const warm = warmPublicResults(async (_path, background) => {
          await publicClipFeed({ ...input, background }, 20);
          return new Response("{}");
        }, ["/api/media/feed"]),
        visitor = publicClipFeed(input, 20);
      for (let turn = 0; turn < 50; turn++) await settle();
      now += ms;
      for (let turn = 0; turn < 50; turn++) await settle();
      open();
      await Promise.all([warm, visitor]);
      await Promise.all(refreshes);
      refreshes = [];
    },
    /** Whether a visitor is answered while no proof can end. */
    async answersAtOnce() {
      let open!: () => void,
        answered = false;
      gate = new Promise<void>((done) => { open = done; });
      const asking = this.ask(),
        request = publicClipFeed(input, 20).then(() => { answered = true; });
      for (let turn = 0; turn < 50; turn++) await settle();
      const atOnce = answered;
      open();
      await Promise.all([asking, request]);
      return atOnce;
    },
  };
}

test("a page of 20 clips is proved five at a time between one opening and one closing check", async () => {
  const f = page(20);
  assert.deepEqual(await f.ask(), { shown: 20, proved: 20 });
  assert.deepEqual([f.seen.most, f.seen.checks, new Set(f.seen.proved).size], [5, 2, 20]);
});

test("a visitor's refresh leaves out clips proved less than 45 s ago, without making them younger", async () => {
  const f = page(20);
  await f.ask();
  f.pass(44_999);
  assert.deepEqual(await f.ask(), { shown: 20, proved: 0 });
  // The page was renewed just now, its clips were not: they end with their own 90 s.
  f.pass(45_002);
  assert.equal(await f.answersAtOnce(), false);
});

test("a clip left out before a tick is proved by that tick and lasts until the next one has ended", async () => {
  const f = page(20);
  await f.ask();
  f.pass(44_000);
  assert.equal((await f.ask()).proved, 0);
  f.pass(1_000); // The page is only 1 s old, its clips 45 s.
  assert.equal((await f.ask({ renew: true })).proved, 20);
  f.pass(4_999);
  assert.equal((await f.ask({ renew: true })).proved, 0);
  f.pass(60_000 + 25_000 - 1);
  assert.equal(await f.answersAtOnce(), true);
});

test("a clip left out as young is not shown past its 90 s when another one took long", async () => {
  const f = page(2);
  f.failing.set("clip-1", Object.assign(new Error("The request timed out."), { name: "TimeoutError" }));
  assert.equal((await f.ask()).shown, 1);
  f.failing.clear();
  f.slow.set("clip-1", 50_000);
  f.pass(44_000);
  // Clip 0 is 44 s old, so only clip 1 is proved, and clip 0 is 94 s old by then.
  assert.deepEqual(await f.ask(), { shown: 1, proved: 1 });
  f.slow.clear();
  assert.equal((await f.ask()).shown, 2);
});

test("a tick during the first check of a page proves no clip twice", async () => {
  const f = page(20);
  await Promise.all([f.ask(), f.ask({ renew: true })]);
  assert.deepEqual([f.seen.proved.length, f.seen.checks], [20, 2]);
  assert.equal(await f.answersAtOnce(), true);
  // A visitor's refresh that left clips out does not stand for the tick's check.
  f.pass(20_000);
  await Promise.all([f.ask(), f.ask({ renew: true })]);
  assert.equal(f.seen.proved.length, 40);
});

test("a clip that becomes ready during the first check is proved by the tick that waited", async () => {
  const f = page(3),
    first = f.ask();
  let ended = false;
  void first.then(() => { ended = true; }, () => { ended = true; });
  // Until the first check has read its list, or has failed before that.
  while (!f.seen.proved.length && !ended) await settle();
  f.add();
  await Promise.all([first, f.ask({ renew: true })]);
  assert.ok(f.seen.proved.includes("clip-3"));
  assert.deepEqual(await f.ask(), { shown: 4, proved: 0 });
});

test("a tick checks once, also when that check fails", async () => {
  const f = page(3);
  f.failing.set("clip-1", Object.assign(new Error("The request timed out."), { name: "TimeoutError" }));
  await assert.rejects(f.ask({ renew: true }), (error: unknown) =>
    error instanceof CommunityError && error.code === "public_result_busy");
  assert.equal(f.seen.proved.length, 3);
});

test("one clip's refusal or timeout leaves the other clips as they are", async () => {
  const f = page(7);
  await f.ask();
  f.failing.set("clip-1", new CommunityError("video_post_unavailable", 503));
  f.failing.set("clip-2", Object.assign(new Error("The request timed out."), { name: "TimeoutError" }));
  f.failing.set("clip-3", new MediaError("media_unavailable", 410));
  f.failing.set("clip-4", new Mp3WindowFailure("unsupported_codec"));
  f.failing.set("clip-5", new Error("Network connection lost."));
  f.failing.set("clip-6", new CommunityError("public_ipfs_unavailable", 503));
  f.pass(50_000);
  await f.ask();
  // Real refusals (CommunityError, MediaError, deterministic Mp3WindowFailure) leave at once;
  // timeout, dropped connection, and public_ipfs_unavailable keep their proofs for their 90 s.
  assert.equal((await f.ask()).shown, 4);
  f.pass(41_000);
  assert.equal((await f.ask()).shown, 1);
});

test("asking for every page size at once starts no more than two checks", async () => {
  const f = page(20);
  const answers = await Promise.all(
    Array.from({ length: 50 }, (_, at) => f.ask({ limit: at + 1 })),
  );
  assert.equal(answers.length, 50);
  assert.ok(f.seen.mostPages <= 2, `${f.seen.mostPages} pages at once`);
  assert.equal(new Set(f.seen.proved).size, 20);
});

test("a visitor in the first moment after a restart causes no second check of the page", async () => {
  const f = page(20);
  await f.besideWarmUp(10_000);
  assert.deepEqual([f.seen.proved.length, f.seen.checks, f.seen.mostPages], [20, 2, 1]);
});

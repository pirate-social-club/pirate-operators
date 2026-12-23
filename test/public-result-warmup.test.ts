import assert from "node:assert/strict";
import test from "node:test";
import { PublicResultStore } from "../services/public-result-store.ts";
import {
  warmAfterFirstAnswer,
  warmBesideOpening,
  warmDuring,
  warmPublicResults,
} from "../services/public-result-warmup.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("one tick asks once and ends when the refresh it started has", async () => {
  const asked: string[] = [];
  let refreshed!: () => void,
    ended = false;
  const tick = warmPublicResults(async (path, waitUntil) => {
    asked.push(path);
    waitUntil(new Promise<void>((done) => { refreshed = done; }));
    return new Response("{}");
  }, ["/api/feed"]).then(() => { ended = true; });
  await settle();
  assert.deepEqual([asked, ended], [["/api/feed"], false]);
  refreshed();
  await tick;
  assert.equal(asked.length, 1);
});

test("a failing answer or refresh does not fail the tick or the other paths", async () => {
  const asked: string[] = [];
  const warmed = await warmPublicResults(async (path, waitUntil) => {
    asked.push(path);
    if (path === "/a") throw new Error("chain unavailable");
    waitUntil(Promise.reject(new Error("still unavailable")));
    return new Response("{}", { status: 503 });
  }, ["/a", "/b"]);
  assert.deepEqual(asked, ["/a", "/b"]);
  assert.equal(warmed, false, "no answer was a good one");
  // One good answer is enough: a page that stays unavailable is not asked for
  // again and again.
  for (const good of ["/a", "/b"])
    assert.equal(
      await warmPublicResults(async (path) => new Response("{}", { status: path === good ? 200 : 503 }), ["/a", "/b"]),
      true,
    );
});

test("with a tick a minute, late or slow ones included, a visitor never waits", async () => {
  let now = 1_000_000,
    checks = 0;
  const store = new PublicResultStore({ now: () => now, unreachable: () => false });
  // Each check takes 10 s, and its answer is as old as its start.
  const verify = async () => {
    checks++;
    now += 10_000;
    return "songs";
  };
  const tick = () =>
    warmPublicResults(async (_path, waitUntil) =>
      new Response(await store.read("songs", verify, waitUntil)), ["/api/feed"]);
  await tick();
  for (const late of [0, 5_000, 15_000]) {
    now += 50_000 + late;
    // Just before the tick: the answer is still there.
    assert.equal(store.peek("songs"), "songs");
    const before = checks;
    await tick();
    assert.equal(checks, before + 1);
  }
});

test("work that takes longer than a minute keeps the answers warm, and its end is not held up", async () => {
  let warmed = 0,
    end!: () => void;
  const tick = warmDuring(
    () => new Promise<void>((done) => { end = done; }),
    async () => { warmed++; },
    10,
  );
  await new Promise((done) => setTimeout(done, 100));
  assert.ok(warmed >= 3, `warmed ${warmed} times`);
  end();
  await tick;
  const after = warmed;
  await new Promise((done) => setTimeout(done, 40));
  assert.equal(warmed, after, "nothing runs on after the tick");
});

test("a slow warm-up is not started twice, and failing work still fails", async () => {
  let running = 0,
    most = 0;
  await assert.rejects(
    warmDuring(
      async () => {
        await new Promise((done) => setTimeout(done, 60));
        throw new Error("maintenance failed");
      },
      async () => {
        most = Math.max(most, ++running);
        await new Promise((done) => setTimeout(done, 35));
        running--;
      },
      10,
    ),
    /maintenance failed/,
  );
  assert.deepEqual([most, running], [1, 0]);
});

test("the first good answer starts one warm-up and does not wait for it", async () => {
  const once = warmAfterFirstAnswer(),
    works: Promise<unknown>[] = [],
    background = (work: Promise<unknown>) => { works.push(work); };
  let started = 0,
    end!: () => void;
  const warm = () => {
    started++;
    return new Promise<boolean>((done) => { end = () => done(true); });
  };
  // Refused first answers, and one without a place for background work, start nothing.
  once(new Response(null, { status: 503 }), warm, background);
  once(new Response(null, { status: 404 }), warm, background);
  once(new Response("{}"), warm, undefined);
  assert.deepEqual([started, works.length], [0, 0]);
  // It returns while the warm-up still runs, and later answers start no other.
  assert.equal(once(new Response("{}"), warm, background), undefined);
  once(new Response("{}"), warm, background);
  assert.deepEqual([started, works.length], [1, 1]);
  let ended = false;
  void works[0]!.then(() => { ended = true; });
  await settle();
  assert.equal(ended, false);
  end();
  await works[0];
  once(new Response("{}"), warm, background);
  assert.equal(started, 1);
});

test("a warm-up that fails after the first answer harms nothing", async () => {
  const works: Promise<unknown>[] = [];
  warmAfterFirstAnswer()(
    new Response("{}"),
    async () => { throw new Error("chain unavailable"); },
    (work) => { works.push(work); },
  );
  assert.equal(works.length, 1);
  await works[0];
});

test("a warm-up before the registration does not use up the one after it", async () => {
  let now = 1_000_000,
    registered = false,
    asked = 0;
  const works: Promise<unknown>[] = [],
    once = warmAfterFirstAnswer(() => now),
    // The setup's own check, or the page itself: good without a registration.
    good = () =>
      once(
        new Response("{}"),
        () =>
          warmPublicResults(async () => {
            asked++;
            return new Response("{}", { status: registered ? 200 : 503 });
          }, ["/api/feed"]),
        (work) => { works.push(work); },
      );
  good();
  await works[0];
  registered = true;
  now += 10_000;
  good();
  await works[1];
  assert.deepEqual([asked, works.length], [2, 2]);
  // That one found the community, so it was the last.
  now += 3_600_000;
  good();
  assert.deepEqual([asked, works.length], [2, 2]);
});

test("the saved page is opened with the first warm-up only, and does not decide whether that found anything", async () => {
  for (const open of [async () => "opened", async () => { throw new Error("storage unavailable"); }]) {
    const order: string[] = [],
      beside = warmBesideOpening(),
      run = (good: boolean) => beside(
        () => { order.push("open"); return open(); },
        async () => { order.push("warm"); return good; });
    assert.equal(await run(false), false);
    assert.equal(await run(true), true);
    assert.deepEqual(order, ["open", "warm", "warm"]);
    assert.equal(await beside(async () => "opened", async () => { throw new Error("no answer"); }), false);
  }
});

test("while nothing can be proved, one warm-up runs at a time, with a pause after each", async () => {
  let now = 1_000_000,
    started = 0,
    end!: () => void;
  const works: Promise<unknown>[] = [],
    once = warmAfterFirstAnswer(() => now),
    good = () => {
      for (let i = 0; i < 10; i++)
        once(
          new Response("{}"),
          () => {
            started++;
            return new Promise<boolean>((done) => { end = () => done(false); });
          },
          (work) => { works.push(work); },
        );
    };
  good();
  for (let round = 1; round <= 3; round++) {
    assert.equal(started, round);
    // However long it takes, no other starts beside it, and the pause counts
    // from its end.
    now += 30_000;
    good();
    assert.equal(started, round);
    end();
    await works[round - 1];
    good();
    now += 9_999;
    good();
    assert.equal(started, round);
    now += 1;
    good();
  }
  assert.equal(started, 4);
});

test("a tick during a whole check waits for it instead of making a second one", async () => {
  for (const { took, whole, checks } of [
    { took: 9_000, whole: true, checks: 1 },
    // Too slow to last until the next tick has ended, or not a whole one.
    { took: 15_000, whole: true, checks: 2 },
    { took: 9_000, whole: false, checks: 2 },
  ]) {
    let now = 1_000_000,
      begun = 0,
      end!: () => void;
    const store = new PublicResultStore({ now: () => now, unreachable: () => false, wait: () => settle().then(() => {}) }),
      verify = async () => {
        if (++begun === 1) await new Promise<void>((done) => { end = done; });
        return { whole };
      },
      first = store.read("clips", verify, () => {}),
      tick = store.renew("clips", verify, async (page) => page.whole);
    await settle();
    assert.equal(begun, 1, "the tick waits");
    now += took;
    end();
    await Promise.all([first, tick]);
    assert.equal(begun, checks, `${took} ms, whole ${whole}`);
    // A tick that finds no check running always makes its own.
    await store.renew("clips", verify, async (page) => page.whole);
    assert.equal(begun, checks + 1);
  }
});

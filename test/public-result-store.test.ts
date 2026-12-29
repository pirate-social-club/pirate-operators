import assert from "node:assert/strict";
import test from "node:test";
import { CommunityError } from "../packages/community/common.ts";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import {
  allSongsRefused,
  clearCommunitySongsRefusal,
  isSongRefused,
  MAX_SONG_TRACKING,
  recordSongRefusal,
  songRefusalSeq,
} from "../services/public-result-local.ts";
import {
  PUBLIC_RESULT_COLD_WAIT_MS,
  PUBLIC_RESULT_OUTAGE_MAX_MS,
  PUBLIC_RESULT_OUTAGE_RETRY_MS,
  PublicResultStore,
} from "../services/public-result-store.ts";
import { warmPublicResults } from "../services/public-result-warmup.ts";

const timeout = new Error("rpc timeout"),
  refused = new Error("proof failed");

/** A store on a fake clock, with verifications the test finishes by hand. */
function setup() {
  let now = 1_000_000;
  const store = new PublicResultStore({
    now: () => now,
    unreachable: (error) => error === timeout,
    limit: 2,
    places: { clip: 8 },
    wait: () => settle(),
  });
  const runs: { resolve(value: string): void; reject(error: Error): void }[] = [];
  const verify = () =>
    new Promise<string>((resolve, reject) => runs.push({ resolve, reject }));
  return {
    store,
    runs,
    verify,
    pass: (ms: number) => { now += ms; },
    read: (key = "feed") => store.read(key, verify, () => {}),
    async hold(value: string, key = "feed") {
      const first = store.read(key, verify, () => {});
      runs.at(-1)!.resolve(value);
      assert.equal(await first, value);
    },
  };
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a verified answer is used without another check for 15 s", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(14_999);
  assert.equal(await f.read(), "one");
  assert.equal(f.runs.length, 1);
});

test("from 15 s to 90 s it is served at once while one refresh runs", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(15_000);
  assert.deepEqual(await Promise.all([f.read(), f.read(), f.read()]), ["one", "one", "one"]);
  assert.equal(f.runs.length, 2);
  f.runs[1]!.resolve("two");
  await settle();
  assert.equal(await f.read(), "two");
  assert.equal(f.runs.length, 2);
});

test("after 90 s a request waits for a real check, and simultaneous ones share it", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(90_001);
  const waiting = [f.read(), f.read()];
  assert.equal(f.runs.length, 2);
  f.runs[1]!.resolve("two");
  assert.deepEqual(await Promise.all(waiting), ["two", "two"]);
});

test("age counts from the start of the check, not its end", async () => {
  const f = setup();
  const first = f.read();
  f.pass(15_000);
  f.runs[0]!.resolve("one");
  await first;
  await f.read();
  assert.equal(f.runs.length, 2);
});

test("a failed proof drops the answer at once", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  assert.equal(await f.read(), "one");
  f.runs[1]!.reject(refused);
  await settle();
  const next = f.read();
  f.runs[2]!.reject(refused);
  await assert.rejects(next, refused);
});

test("an unreachable chain keeps the answer, but not past 90 s", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  await f.read();
  f.runs[1]!.reject(timeout);
  await settle();
  assert.equal(await f.read(), "one");
  f.runs[2]!.reject(timeout);
  await settle();
  f.pass(70_001);
  const late = f.read();
  f.runs[3]!.reject(timeout);
  await assert.rejects(late, timeout);
});

test("a check that was running when the answer was dropped cannot bring it back", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  await f.read();
  f.store.drop("feed");
  f.runs[1]!.resolve("old");
  await settle();
  const next = f.read();
  assert.equal(f.runs.length, 3);
  f.runs[2]!.resolve("new");
  assert.equal(await next, "new");
});

test("a clock that moves back forces a real check", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(-1);
  const next = f.read();
  f.runs[1]!.resolve("two");
  assert.equal(await next, "two");
  assert.equal(await f.read(), "two");
  assert.equal(f.runs.length, 2);
});

test("answers do not mix between keys, and the oldest leaves when full", async () => {
  const f = setup();
  await f.hold("a", "a");
  await f.hold("b", "b");
  await f.hold("c", "c");
  assert.equal(await f.read("b"), "b");
  assert.equal(await f.read("c"), "c");
  assert.equal(f.runs.length, 3);
  void f.read("a");
  assert.equal(f.runs.length, 4);
});

test("timeouts never renew the answer: served at 89 s, not at 91 s", async () => {
  const f = setup();
  await f.hold("one");
  for (const [ms, run] of [[60_000, 1], [29_000, 2]] as const) {
    f.pass(ms);
    assert.equal(await f.read(), "one");
    f.runs[run]!.reject(timeout);
    await settle();
  }
  f.pass(2_000);
  const late = f.read();
  assert.equal(f.runs.length, 4);
  f.runs[3]!.reject(timeout);
  await assert.rejects(late, timeout);
});

test("an answer dropped while its refresh times out stays dropped", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  await f.read();
  f.store.drop("feed");
  f.runs[1]!.reject(timeout);
  await settle();
  const next = f.read();
  assert.equal(f.runs.length, 3);
  f.runs[2]!.reject(timeout);
  await assert.rejects(next, timeout);
});

test("a refusal after a timeout still drops the answer at once", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  await f.read();
  f.runs[1]!.reject(timeout);
  await settle();
  assert.equal(await f.read(), "one");
  f.runs[2]!.reject(refused);
  await settle();
  const next = f.read();
  assert.equal(f.runs.length, 4);
  f.runs[3]!.reject(refused);
  await assert.rejects(next, refused);
});

test("a second refresh is skipped while one runs", async () => {
  const f = setup();
  const first = f.store.refresh("feed", f.verify);
  await f.store.refresh("feed", f.verify);
  assert.equal(f.runs.length, 1);
  f.runs[0]!.resolve("one");
  await first;
  assert.equal(await f.read(), "one");
});

test("a check whose visitor left does not hold up the next one for ever", async () => {
  const f = setup();
  void f.read(); // Never answered: the runtime stopped it.
  f.pass(60_001);
  const next = f.read();
  assert.equal(f.runs.length, 2);
  f.runs[1]!.resolve("one");
  assert.equal(await next, "one");
});

test("a waiting request makes its own check when the one it watched fails", async () => {
  const f = setup();
  const first = f.read(),
    second = f.read();
  assert.equal(f.runs.length, 1);
  f.runs[0]!.reject(timeout);
  await assert.rejects(first, timeout);
  await settle();
  await settle();
  assert.equal(f.runs.length, 2);
  f.runs[1]!.resolve("one");
  assert.equal(await second, "one");
});

test("the refresh behind a served answer is handed over to outlive the response", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  const handed: Promise<unknown>[] = [];
  assert.equal(await f.store.read("feed", f.verify, (refresh) => handed.push(refresh)), "one");
  assert.equal(handed.length, 1);
  f.runs[1]!.reject(refused);
  await handed[0]; // Must not reject: nobody is left to handle it.
});

test("a check that fails before it waits leaves the next one free to run", async () => {
  const f = setup();
  await assert.rejects(
    f.store.read("feed", () => { throw refused; }, () => {}),
    refused,
  );
  await f.hold("one");
});

test("20 visitors on an empty store: the first leaves, 19 are answered by at most two checks", async () => {
  const f = setup();
  void f.read(); // Its check never ends.
  const others = Array.from({ length: 19 }, () => f.read());
  f.pass(2_999);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(f.runs.length, 1, "they watch the first check for 3 s");
  f.pass(1);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(f.runs.length, 2);
  f.pass(5_000);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(f.runs.length, 2, "nobody adds a third");
  f.runs[1]!.resolve("one");
  assert.deepEqual(await Promise.all(others), Array(19).fill("one"));
});

test("a first check that was slow, not lost, still answers those who watch it", async () => {
  const f = setup();
  const all = Array.from({ length: 5 }, () => f.read());
  f.pass(3_000);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(f.runs.length, 2);
  f.runs[0]!.resolve("one");
  for (let i = 0; i < 5; i++) await settle();
  f.runs[1]!.resolve("one");
  assert.deepEqual(await Promise.all(all), Array(5).fill("one"));
});

test("a visitor during a slow first check is answered when it ends, not by their own later one", async () => {
  const f = setup();
  const warming = f.read(); // Takes 9 s.
  f.pass(1_000);
  let answered: string | undefined;
  const visitor = f.read().then((value) => { answered = value; });
  f.pass(3_000);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(f.runs.length, 2, "their own check began at second 4");
  f.pass(5_000);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(answered, undefined);
  f.runs[0]!.resolve("one");
  await warming;
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(answered, "one", "at second 9, while their own check still runs");
  f.runs[1]!.resolve("two");
  await visitor;
  assert.equal(await f.read(), "two", "the later check is kept all the same");
});

test("a visitor's own check that fails while another runs says so, and nothing is left over", async () => {
  const f = setup();
  void f.read();
  const visitor = f.read();
  f.pass(3_000);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(f.runs.length, 2);
  f.runs[1]!.reject(timeout);
  await assert.rejects(visitor, timeout);
});

test("at most eight clips are checked at once; the ninth waits for a place", async () => {
  const f = setup();
  const eight = Array.from({ length: 8 }, (_, i) => f.read(`clip:${i}`)),
    ninth = f.read("clip:8");
  await settle();
  assert.equal(f.runs.length, 8);
  void f.read("feed");
  assert.equal(f.runs.length, 9, "another kind of answer is not held up");
  f.runs[3]!.resolve("three");
  assert.equal(await eight[3], "three");
  await settle();
  await settle();
  assert.equal(f.runs.length, 10);
  f.runs[9]!.resolve("eight");
  assert.equal(await ninth, "eight");
});

test("a refresh without a free place is skipped and the answer is still served", async () => {
  const f = setup();
  await f.hold("held", "clip:held");
  for (let i = 0; i < 8; i++) void f.read(`clip:${i}`);
  f.pass(20_000);
  assert.equal(await f.read("clip:held"), "held");
  assert.equal(f.runs.length, 9);
});

test("a request that never gets a place is refused after 60 s, not held for ever", async () => {
  const f = setup();
  for (let i = 0; i < 8; i++) void f.read(`clip:${i}`);
  f.pass(30_000);
  const ninth = f.read("clip:8");
  const refusal = assert.rejects(ninth, { code: "public_result_busy", status: 503 });
  f.pass(30_000);
  for (let i = 0; i < 3; i++) await settle();
  // The first eight are given up only after 60 s, so refill their places.
  f.pass(1);
  for (let i = 10; i < 18; i++) void f.read(`clip:${i}`);
  f.pass(30_000);
  await refusal;
});

test("an answer found out of date is not served or brought back by an older check", async () => {
  const f = setup();
  await f.hold("old configuration");
  f.pass(20_000);
  await f.read(); // An older check, still running.
  f.pass(1_000);
  f.store.retire((value) => value === "old configuration", 1_021_000);
  assert.equal(f.store.peek("feed"), undefined);
  f.runs[1]!.resolve("old configuration");
  await settle();
  assert.equal(f.store.peek("feed"), undefined);
});

test("an older check that ends late neither replaces nor refuses a newer answer", async () => {
  const f = setup();
  f.store.put("feed", "new", 1_000_000);
  f.store.put("feed", "old", 999_000);
  f.store.refuse("feed", 999_000);
  assert.equal(f.store.peek("feed"), "new");
  f.store.refuse("feed", 1_000_000);
  f.store.put("feed", "old", 999_000);
  assert.equal(f.store.peek("feed"), undefined);
});

test("an incomplete answer is returned once and never stored", async () => {
  const f = setup();
  const partial = async (check: { incomplete(): void }) => {
    check.incomplete();
    return "partial";
  };
  assert.equal(await f.store.read<string>("feed", partial, () => {}), "partial");
  assert.equal(f.store.peek("feed"), undefined);
  await f.hold("one");
  f.pass(20_000);
  await f.store.refresh<string>("feed", partial);
  assert.equal(f.store.peek("feed"), "one");
});

test("while a saved state is opened a request waits a moment for it, not longer, and takes it also afterwards", async () => {
  const f = setup();
  let opened!: () => void;
  const opening = f.store.opening(() => new Promise<void>((done) => { opened = done; })),
    early = f.read();
  await settle();
  f.pass(699);
  await settle();
  assert.equal(f.runs.length, 0, "it still waits");
  f.pass(1);
  await settle();
  await settle();
  assert.equal(f.runs.length, 1, "now it checks itself");
  f.store.put("feed", "saved", 1_000_000);
  assert.equal(await early, "saved", "before its own check has ended");
  opened();
  await opening;
  f.runs[0]!.resolve("proved");
  await settle();
  assert.equal(await f.read(), "proved");
});

test("a request served by the opening it waited for starts the full check behind it", async () => {
  const f = setup();
  let opened!: () => void;
  const opening = f.store.opening(() => new Promise<void>((done) => { opened = done; })),
    request = f.read();
  await settle();
  assert.equal(f.runs.length, 0);
  f.store.put("feed", "saved", 1_000_000 - 45_000);
  f.pass(50);
  await settle();
  assert.equal(await request, "saved");
  assert.equal(f.runs.length, 1, "nobody else may come to start it");
  opened();
  await opening;
  f.runs[0]!.resolve("proved");
  await settle();
  assert.equal(await f.read(), "proved");
});

test("an opening that finds nothing holds nobody up", async () => {
  const f = setup();
  const failed = f.store.opening(async () => { throw new Error("no saved state"); }),
    request = f.read();
  await assert.rejects(failed, /no saved state/);
  await settle();
  await settle();
  assert.equal(f.runs.length, 1);
  f.runs[0]!.resolve("proved");
  assert.equal(await request, "proved");
});

test("an opened answer never replaces a check or a refusal of this process", async () => {
  const f = setup();
  await f.hold("proved");
  f.store.put("feed", "saved", 1_000_000 - 45_000);
  assert.equal(f.store.peek("feed"), "proved");
  f.store.refuse("feed", 1_000_000);
  f.store.put("feed", "saved", 1_000_000 - 45_000);
  assert.equal(f.store.peek("feed"), undefined);
  assert.ok(f.store.refused("feed"));
});

test("an opened answer never replaces a held proof, refusal, or newer drop even after 45 s", async () => {
  const f = setup();
  await f.hold("proved");
  f.pass(50_000);
  f.store.putOpened("feed", "saved", 1_050_000 - 45_000, 900_000);
  assert.equal(f.store.peek("feed"), "proved");
  f.store.putOpened("feed", "saved-future", 1_050_000 - 45_000, 2_000_000);
  assert.equal(f.store.peek("feed"), "proved");
  f.store.refuse("feed", 1_050_000);
  f.pass(50_000);
  f.store.putOpened("feed", "saved", 1_100_000 - 45_000, 900_000);
  assert.equal(f.store.peek("feed"), undefined);
  assert.ok(f.store.refused("feed"));
  await f.hold("live", "other");
  f.store.drop("other");
  f.pass(50_000);
  f.store.putOpened("other", "saved", 1_150_000 - 45_000, 900_000);
  assert.equal(f.store.peek("other"), undefined);
});

test("a refusal that began after an opened answer's provedAt forgets it even before its synthetic time", () => {
  const f = setup();
  // Opened at 1_000_000 (synthetic verifiedAt 955_000) from a state saved at 800_000.
  f.store.putOpened("feed", "saved", 1_000_000 - 45_000, 800_000);
  assert.equal(f.store.peek("feed"), "saved");
  // A check that began at 950_000 (after 800_000, before 955_000) refuses it.
  f.store.refuse("feed", 950_000);
  assert.equal(f.store.peek("feed"), undefined);
  assert.ok(f.store.refused("feed"));
  // A check that began before provedAt does not refuse an opened answer.
  f.store.putOpened("other", "saved", 1_000_000 - 45_000, 960_000);
  f.store.refuse("other", 950_000);
  assert.equal(f.store.peek("other"), "saved");
  assert.ok(!f.store.refused("other"));
});

test("a refusal by an older check than the last change here still counts, until a new proof", async () => {
  const f = setup();
  await f.hold("proved");
  f.pass(10);
  f.store.drop("feed");
  f.store.refuse("feed", 1_000_005);
  assert.ok(f.store.refused("feed"));
  f.pass(1);
  await f.hold("proved again");
  assert.ok(!f.store.refused("feed"));
});

test("remembered refusals are bounded, and the latest stay", () => {
  const f = setup();
  for (const key of ["songs", "a", "b", "songs"]) f.store.refuse(key, 1_000_000);
  assert.deepEqual(["songs", "a", "b"].map((key) => f.store.refused(key)), [true, false, true]);
});

test("old floors end by themselves so a saved page can open after a quiet night", async () => {
  const f = setup();
  await f.hold("live");
  f.store.drop("feed");
  // Within PUBLIC_RESULT_MAX_MS + LOST_MS (150 s), the floor still blocks an older saved state.
  f.pass(150_000);
  f.store.putOpened("feed", "saved", 1_150_000 - 45_000, 900_000);
  assert.equal(f.store.peek("feed"), undefined);
  // Once past 150 s, the floor expires on its own without any other drop/refuse running.
  f.pass(1);
  f.store.putOpened("feed", "saved", 1_150_001 - 45_000, 900_000);
  assert.equal(f.store.peek("feed"), "saved");
  // A real refusal still blocks opening even hours later until a real check proves it again.
  f.store.refuse("other", 1_150_001);
  f.pass(3_600_000);
  f.store.putOpened("other", "saved", 4_750_001 - 45_000, 900_000);
  assert.equal(f.store.peek("other"), undefined);
});

/** The warm-up as the server starts it, asking for this one answer. */
const warmUp = (f: ReturnType<typeof setup>) =>
  warmPublicResults(async (_path, waitUntil) => new Response(await f.store.read("feed", f.verify, waitUntil)), ["/api/feed"]);
const turns = async () => { for (let n = 0; n < 5; n++) await settle(); };

test("a visitor in the first moment shares the warm-up's check: one full check", async () => {
  const f = setup(),
    warm = warmUp(f),
    visitor = f.read();
  assert.equal(f.runs.length, 1);
  f.pass(14_999);
  await turns();
  assert.equal(f.runs.length, 1);
  f.runs[0]!.resolve("one");
  assert.equal(await visitor, "one");
  assert.equal(await warm, true);
  assert.equal(f.runs.length, 1);
});

test("a warm-up's check that hangs holds a visitor up until it is 15 s old, whenever they came", async () => {
  for (const later of [0, 10_000]) {
    const f = setup(),
      warm = warmUp(f);
    f.pass(later);
    const visitor = f.read();
    await turns();
    f.pass(14_999 - later);
    await turns();
    assert.equal(f.runs.length, 1);
    f.pass(1);
    await turns();
    assert.equal(f.runs.length, 2, "now they check themselves");
    f.runs[1]!.resolve("own");
    assert.equal(await visitor, "own");
    f.runs[0]!.resolve("late");
    assert.equal(await warm, true);
    assert.equal(f.store.peek("feed"), "own", "the late one is older");
  }
});

test("a warm-up's check that fails lets a visitor check at once", async () => {
  for (const error of [timeout, refused]) {
    const f = setup(),
      warm = warmUp(f),
      visitor = f.read();
    f.runs[0]!.reject(error);
    assert.equal(await warm, false);
    await turns();
    assert.equal(f.runs.length, 2, "no time has passed");
    f.runs[1]!.resolve("own");
    assert.equal(await visitor, "own");
  }
});

test("the wait for an opening and the one for a warm-up's check do not add up", async () => {
  const f = setup();
  let opened!: () => void;
  const opening = f.store.opening(() => new Promise<void>((done) => { opened = done; })),
    warm = warmUp(f),
    visitor = f.read();
  await turns();
  assert.equal(f.runs.length, 0);
  f.pass(700);
  await turns();
  assert.equal(f.runs.length, 1, "the warm-up's");
  f.pass(14_299);
  await turns();
  assert.equal(f.runs.length, 1);
  f.pass(1);
  await turns();
  assert.equal(f.runs.length, 2, "15 s after they came, not 15.7");
  f.runs[1]!.resolve("own");
  assert.equal(await visitor, "own");
  f.runs[0]!.resolve("late");
  opened();
  await Promise.all([opening, warm]);
});

test("beside another visitor's check a request still waits 3 s, not longer", async () => {
  const f = setup(),
    first = f.read(),
    second = f.read();
  f.pass(2_999);
  await turns();
  assert.equal(f.runs.length, 1);
  f.pass(1);
  await turns();
  assert.equal(f.runs.length, 2);
  f.runs[1]!.resolve("own");
  assert.equal(await second, "own");
  f.runs[0]!.resolve("late");
  await first;
});

test("outage mode serves the last proven answer up to 24 h at a calm retry pace, and stops past 24 h", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  let staleCalls = 0;
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true, onStale: () => staleCalls++ }), "one");
  assert.equal(staleCalls, 0, "still within 90 s");
  f.runs[1]!.reject(timeout);
  await settle();

  // Past 90 s while unreachable: served immediately as stale, without hammering during cooldown.
  f.pass(71_000);
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true, onStale: () => staleCalls++ }), "one");
  assert.equal(staleCalls, 1);
  assert.equal(f.runs.length, 3, "cooldown elapsed after 71 s -> one calm retry");
  f.runs[2]!.reject(timeout);
  await settle();

  // Within the 60 s cooldown: visitors get the kept answer without starting another check.
  f.pass(PUBLIC_RESULT_OUTAGE_RETRY_MS - 1);
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true, onStale: () => staleCalls++ }), "one");
  assert.equal(staleCalls, 2);
  assert.equal(f.runs.length, 3, "no extra retry inside cooldown");

  // Non-outage readers never see an outage-extended answer past 90 s.
  assert.equal(f.store.peek("feed"), undefined);

  // Just before 24 h: still served.
  f.pass(PUBLIC_RESULT_OUTAGE_MAX_MS - (20_000 + 71_000 + PUBLIC_RESULT_OUTAGE_RETRY_MS - 1));
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true, onStale: () => staleCalls++ }), "one");
  assert.equal(staleCalls, 3);
  f.runs[3]!.reject(timeout);
  await settle();

  // Past 24 h: hard stop, no compounding from timeouts.
  f.pass(1);
  const expired = f.store.read("feed", f.verify, () => {}, { outage: true });
  assert.equal(f.runs.length, 5);
  f.runs[4]!.reject(timeout);
  await assert.rejects(expired, timeout);
});

test("a refusal during a 24 h outage drops the answer at once", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000);
  await f.store.read("feed", f.verify, () => {}, { outage: true });
  f.runs[1]!.reject(timeout);
  await settle();
  f.pass(100_000);
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true }), "one");
  f.runs[2]!.reject(refused);
  await settle();
  assert.equal(f.store.isOutage(), false);
  const next = f.store.read("feed", f.verify, () => {}, { outage: true });
  f.runs[3]!.reject(refused);
  await assert.rejects(next, refused);
});

test("on an ordinary day after idle (> 90 s), a live check runs; if unreachable it falls back to kept answer", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(2 * 60 * 60_000); // 2 hours idle, no outage yet
  assert.equal(f.store.isOutage(), false);
  let stale = false;
  const reading = f.store.read("feed", f.verify, () => {}, { outage: true, onStale: () => { stale = true; } });
  assert.equal(f.runs.length, 2, "must ask the chain first when not in outage");
  f.runs[1]!.reject(timeout);
  assert.equal(await reading, "one");
  assert.equal(stale, true);
  assert.equal(f.store.isOutage(), true);
});

test("cold visitor with nothing stored gets a fast 503 within coldWaitMs instead of waiting 60 s", async () => {
  let now = 1_000_000;
  const store = new PublicResultStore({
    now: () => now,
    unreachable: (error) => error === timeout,
    coldWaitMs: PUBLIC_RESULT_COLD_WAIT_MS,
    wait: () => {
      now += 1_000;
      return settle();
    },
  });
  const never = () => new Promise<string>(() => {});
  const start = now;
  await assert.rejects(
    store.read("feed", never, () => {}, { outage: true }),
    (err: unknown) => err instanceof CommunityError && err.code === "community_authority_unavailable",
  );
  assert.equal(now - start, PUBLIC_RESULT_COLD_WAIT_MS);
});

test("local contention and 6 s cold deadline never declare an outage under production chainUnreachable", async () => {
  let now = 1_000_000;
  const store = new PublicResultStore({
    now: () => now,
    unreachable: chainUnreachable,
    places: { feed: 1 },
    coldWaitMs: PUBLIC_RESULT_COLD_WAIT_MS,
    wait: () => {
      now += 1_000;
      return settle();
    },
  });
  await store.read("feed:a", async () => "hour-old", () => {}, { outage: true });
  now += 60 * 60_000; // 1 hour later, no chain outage observed
  assert.equal(store.isOutage(), false);

  // Occupy the single feed place with slow local work on another key.
  let releaseBlocker!: (value: string) => void;
  const blocker = store.read(
    "feed:b",
    () => new Promise<string>((resolve) => { releaseBlocker = resolve; }),
    () => {},
  );
  let attemptedA = 0;
  await assert.rejects(
    store.read(
      "feed:a",
      async () => {
        attemptedA++;
        return "fresh";
      },
      () => {},
      { outage: true },
    ),
    (err: unknown) => err instanceof CommunityError && err.code === "community_authority_unavailable",
  );
  assert.equal(attemptedA, 0, "local contention prevented attempting feed:a");
  assert.equal(store.isOutage(), false, "contention alone must not declare a chain outage");
  releaseBlocker("b");
  await blocker;

  // A slow check that hits the 6 s local deadline must NOT enter the outage catch
  // even though production chainUnreachable accepts community_authority_unavailable.
  let releaseSlow!: (value: string) => void;
  await assert.rejects(
    store.read(
      "feed:a",
      () => new Promise<string>((resolve) => { releaseSlow = resolve; }),
      () => {},
      { outage: true },
    ),
    (err: unknown) => err instanceof CommunityError && err.code === "community_authority_unavailable",
  );
  assert.equal(store.isOutage(), false, "local 6 s deadline must not declare an outage");
  releaseSlow("slow-done");
  await settle();
});

test("bounded refused-song record escalates to allSongsRefused on overflow instead of dropping entries", async () => {
  const f = setup();
  const communityId = `0x${"11".repeat(32)}`;
  const other = `0x${"ff".repeat(32)}`;
  for (let i = 0; i < MAX_SONG_TRACKING; i++) {
    const postId = `0x${i.toString(16).padStart(64, "0")}`;
    await recordSongRefusal(f.store, communityId, postId, 1_000_000, "refused", { force: true });
  }
  assert.equal(allSongsRefused(f.store, communityId), false);
  assert.equal(isSongRefused(f.store, communityId, other), false);

  // One more distinct refused song overflows the bound -> allSongsRefused applies.
  const overflowId = `0x${MAX_SONG_TRACKING.toString(16).padStart(64, "0")}`;
  await recordSongRefusal(f.store, communityId, overflowId, 1_000_001, "refused", { force: true });
  assert.equal(allSongsRefused(f.store, communityId), true);
  assert.equal(isSongRefused(f.store, communityId, other), true);
  assert.equal(isSongRefused(f.store, communityId, `0x${"0".repeat(64)}`), true);

  // An older check seq cannot clear it; a new full proof seq begun afterwards clears it.
  const beforeSeq = songRefusalSeq(f.store, communityId) - 1;
  clearCommunitySongsRefusal(f.store, communityId, beforeSeq);
  assert.equal(allSongsRefused(f.store, communityId), true);
  clearCommunitySongsRefusal(f.store, communityId, songRefusalSeq(f.store, communityId));
  assert.equal(allSongsRefused(f.store, communityId), false);
});

test("outage cooldown applies immediately after the first unreachable result on a recently verified answer", async () => {
  const f = setup();
  await f.hold("one");
  f.pass(20_000); // Past 15 s fresh window, still within 90 s (not stale)
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true }), "one");
  assert.equal(f.runs.length, 2);
  f.runs[1]!.reject(timeout);
  await settle();

  // Eight reads over eight seconds during the 60 s cooldown must not start extra retries.
  for (let i = 0; i < 8; i++) {
    f.pass(1_000);
    assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true }), "one");
  }
  assert.equal(f.runs.length, 2, "cooldown applies right after the first unreachable result");

  // Once the 60 s cooldown elapses, the next read starts one calm retry.
  f.pass(PUBLIC_RESULT_OUTAGE_RETRY_MS - 8_000);
  assert.equal(await f.store.read("feed", f.verify, () => {}, { outage: true }), "one");
  assert.equal(f.runs.length, 3);
  f.runs[2]!.resolve("two");
  await settle();
});

test("outage retry map sweeps expired records and stays bounded by limit", async () => {
  let now = 1_000_000;
  const store = new PublicResultStore({
    now: () => now,
    unreachable: (error) => error === timeout,
    limit: 4,
    outageRetryMs: PUBLIC_RESULT_OUTAGE_RETRY_MS,
    wait: settle,
  });

  // Fail 16 distinct keys with zero cached answers; only the latest 4 may stay in the retry map.
  for (let i = 0; i < 16; i++) {
    await assert.rejects(
      store.read(`k:${i}`, async () => { throw timeout; }, () => {}, { outage: true }),
      timeout,
    );
  }
  const retryMap = (store as unknown as { retryNotBefore: Map<string, number> }).retryNotBefore;
  assert.equal(retryMap.size, 4, "retry map must be bounded by limit");

  // Advance past cooldown and note one more unreachable key: all expired records are swept.
  now += PUBLIC_RESULT_OUTAGE_RETRY_MS + 1;
  await assert.rejects(
    store.read("k:fresh", async () => { throw timeout; }, () => {}, { outage: true }),
    timeout,
  );
  assert.equal(retryMap.size, 1, "expired retry records must be swept");
});

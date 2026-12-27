import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { zeroHash, type Address, type Hex } from "viem";
import type { Leaderboard } from "../apps/web/src/shell/leaderboard/projection.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import {
  launchLeaderboard, type LaunchObservation, type LaunchReference,
} from "../services/launch-leaderboard.ts";

const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const wallet = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const day = 86400;
const monday = Date.parse("2026-12-21T17:00:00Z") / 1000;
const scope = { chainId: 6343, posts: wallet(50), communityId: hash(51) };
const song = { ...scope, postId: hash(52) };
const other = { ...song, postId: hash(53) };
const config = {
  ...scope, launchAt: monday - 60,
  policies: new Map<Hex, LaunchReference["activity"]>([
    [hash(1), "study"], [hash(2), "karaoke"], [hash(3), "dance"],
  ]),
};
const handles = new Map<string, string | null>(
  Array.from({ length: 10 }, (_, i) => [wallet(i + 1), `member-${i + 1}`]),
);
const snapshot = { complete: true, evaluatedAt: monday + day, handles, viewer: wallet(1) };

function study(id: number, completedAt = monday, member = 1) {
  return {
    activity: "study", id: hash(id), learner: wallet(member), song, version: 1,
    verified: true, outcome: "qualified", policy: hash(1), evidence: hash(90), completedAt,
  } as const;
}

// The fixture supplies decisions at the trusted reader boundary. Reopen the
// actual database without retaining any source results in the new service.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "launch-days-"));
  const open = () => openSqliteD1(join(dir, "community.sqlite"));
  let db = open();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  function service(current?: LaunchObservation) {
    return launchLeaderboard(db as unknown as D1Database, config, async () => {
      assert.ok(current, "reads must not need retained private results");
      return current;
    });
  }
  return {
    write(observation: LaunchObservation, ref: LaunchReference = observation) {
      return service(observation).reconcile({ activity: ref.activity, id: ref.id });
    },
    restart() { db.close(); db = open(); },
    service,
  };
}

test("pending survives restart, a late pass repairs the submission day, and activities share days", async t => {
  const f = fixture(t);
  const review = {
    activity: "dance", id: hash(11), version: 1, song, learner: wallet(1), verified: true,
  } as const;
  await f.write({ ...review, outcome: "pending" });
  await f.write({ ...study(11), song: other });
  await f.write({ ...study(12), activity: "karaoke", policy: hash(2),
    performanceEndedAt: monday + day - 1 });
  await f.write(study(13, monday + day));
  f.restart();
  assert.deepEqual(await f.service().pending(), [{ activity: "dance", id: hash(11) }]);
  assert.deepEqual(await f.service().read(snapshot), { kind: "unavailable" });
  assert.deepEqual(await f.service().read({ ...snapshot, postId: song.postId }), { kind: "unavailable" });
  const separate = await f.service().read({ ...snapshot, postId: other.postId });
  assert.ok(separate.kind === "ready");
  assert.equal(separate.viewer?.days, 1);
  const pass = {
    ...review, version: 2, outcome: "qualified", evidence: hash(91), policy: hash(3),
    trustedSubmittedAtMs: monday * 1000 - 1,
  } as const;
  await Promise.all([f.write(pass), f.write(pass)]);
  await f.write({ ...review, outcome: "pending" });
  f.restart();
  assert.deepEqual(await f.service().pending(), []);
  const board: Leaderboard = await f.service().read(snapshot);
  assert.deepEqual(board, {
    kind: "ready", rows: [{ handle: "member-1", rank: 1, current: 3 }],
    viewer: { handle: "member-1", rank: 1, current: 3, best: 3, days: 3,
      week: [true, true, false, false, false, false, false] },
  });
  assert.deepEqual(await f.service().read({ ...snapshot, postId: song.postId }), board);
});

test("revision order survives races and restarts without erasing independent passes", async t => {
  const f = fixture(t);
  const first = study(20);
  const invalidate = { ...first, version: 2, outcome: "invalidated", evidence: hash(92) } as const;
  await f.write(first);
  await f.write(study(21));
  await f.write({ ...study(22), song: other });
  await Promise.all([f.write(invalidate), f.write(first)]);
  f.restart();
  await f.write(first);
  const single = { ...snapshot, postId: song.postId };
  const one = await f.service().read(single);
  assert.ok(one.kind === "ready");
  assert.equal(one.viewer?.days, 1);
  await f.write({ ...invalidate, id: hash(21), outcome: "ineligible" });
  assert.deepEqual(await f.service().read(single), { kind: "ready", rows: [] });
  assert.deepEqual(await f.service().read(snapshot), one);
  await f.write({ ...invalidate, id: hash(22), song: other });
  f.restart();
  assert.deepEqual(await f.service().read(snapshot), { kind: "ready", rows: [] });
});

test("ambiguous evidence stays unresolved until a newer verified decision", async t => {
  const f = fixture(t);
  await f.write(study(30));
  await f.write({ ...study(30), evidence: hash(93), outcome: "ineligible" });
  f.restart();
  await f.write(study(30));
  assert.deepEqual(await f.service().read(snapshot), { kind: "unavailable" });
  assert.deepEqual(await f.service().pending(), [{ activity: "study", id: hash(30) }]);
  await f.write({ ...study(30), version: 2 });
  for (const changed of [{ learner: wallet(2) }, { song: other }]) {
    await assert.rejects(f.write({ ...study(30), ...changed, version: 3 }));
  }
  const result = await f.service().read(snapshot);
  assert.ok(result.kind === "ready");
  assert.equal(result.viewer?.days, 1);
});

test("no credit outside launch, evaluation, trusted source, community or policy", async t => {
  const f = fixture(t);
  await f.write(study(40, monday - 61));
  await f.write(study(41, snapshot.evaluatedAt + 1));
  await f.write({ ...study(42), outcome: "pre-policy", policy: zeroHash });
  for (const bad of [
    { verified: false }, { version: 0 }, { evidence: zeroHash }, { completedAt: NaN },
    { policy: hash(2) }, { policy: hash(99) }, { policy: zeroHash }, { outcome: "rewarded" },
    { song: { ...song, chainId: 1 } }, { song: { ...song, posts: wallet(77) } },
    { song: { ...song, communityId: hash(77) } },
  ]) await assert.rejects(f.write({ ...study(43), ...bad } as LaunchObservation));
  await assert.rejects(f.write(study(43), study(44)));
  assert.deepEqual(await f.service().read(snapshot), { kind: "ready", rows: [] });
  await f.write(study(45, config.launchAt));
  const board = await f.service().read(snapshot);
  assert.ok(board.kind === "ready");
  assert.equal(board.viewer?.days, 1);
  assert.equal(board.viewer?.current, 0);
});

test("best breaks ties, shared ranks leave gaps, exclusions take no place and viewer survives paging", async t => {
  const f = fixture(t);
  for (let member = 1; member <= 10; member++) {
    await f.write(study(100 + member, snapshot.evaluatedAt, member));
    if (member < 4) await f.write(study(200 + member, monday, member));
  }
  const view = { ...snapshot, viewer: wallet(10), handles: new Map(handles).set(wallet(1), null) };
  const result = await f.service().read(view);
  assert.ok(result.kind === "ready");
  assert.equal(result.rows.length, 8);
  assert.deepEqual(result.rows.map(row => row.rank), [1, 1, 3, 3, 3, 3, 3, 3]);
  assert.equal(result.rows[0].handle, "member-2");
  assert.equal(result.rows.at(-1)?.handle, "member-9");
  assert.equal(result.viewer?.rank, 3);
  assert.equal(result.viewer?.handle, "member-10");
  const later = await f.service().read({ ...view, evaluatedAt: monday + 3 * day });
  assert.ok(later.kind === "ready");
  assert.deepEqual(later.rows.map(row => row.current), Array(8).fill(0));
  assert.deepEqual(later.rows.map(row => row.rank), [1, 1, 3, 3, 3, 3, 3, 3]);
});

test("only approved public fields cross the read boundary, missing evidence is never an empty board", async t => {
  const f = fixture(t);
  const source = { ...study(60), accountId: "private-account", proof: "secret-proof", answers: [1, 2] };
  await f.write(source);
  f.restart();
  const service = f.service();
  assert.deepEqual(await service.read({ ...snapshot, viewer: null }), { kind: "signed-out" });
  for (const change of [
    { complete: false }, { evaluatedAt: config.launchAt - 1 }, { handles: new Map() },
    { handles: new Map([[wallet(1), wallet(1)]]) },
    { handles: new Map([[wallet(1), "@" + wallet(1)]]) },
    { handles: new Map([[wallet(1), "tag-" + hash(90)]]) },
  ]) assert.deepEqual(await service.read({ ...snapshot, ...change }), { kind: "unavailable" });
  assert.deepEqual(await service.read({ ...snapshot, handles: new Map([[wallet(1), null]]) }),
    { kind: "ready", rows: [] });
  const result = await service.read(snapshot);
  assert.deepEqual(result, {
    kind: "ready", rows: [{ rank: 1, current: 1, handle: "member-1" }],
    viewer: { rank: 1, current: 1, handle: "member-1", best: 1, days: 1,
      week: [true, false, false, false, false, false, false] },
  });
  f.restart();
  assert.deepEqual(await service.read(snapshot), { kind: "unavailable" });
});

// The terms of the guide, on the way to a posted song. How it could fail:
// 1. A Worker, a database or the site refuses or rounds one of the numbers.
// 2. A song uses more of a limit than the warning of launch-terms.ts counts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { lowLimits } from "../harness/launch-terms.ts";
import { OWNER_POST_FEE_WEI } from "../packages/release/owner-grant.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const guide = await readFile("docs/BARE-SERVER-GUIDE.md", "utf8");
const terms = JSON.parse(guide.split("### Publishing terms\n")[1]!.split("```json\n")[1]!.split("```")[0]!) as Parameters<typeof lowLimits>[0];
const { limits } = terms;
const ceilings = { songs: "10000000", pin_adds: "30000000", pin_bytes: "219902325555200", recognition_requests: "20000000", post_fee_wei: "10000000000000000000" };

test("the managed Workers accept a registration with the limits of the guide", { timeout: 120_000 }, async t => {
  const f = await managedServicesFixture({ limits });
  t.after(() => f.close());
  const prepared = await f.prepare();
  assert.equal(prepared.status, 200, await prepared.clone().text());
  const attached = await f.attach();
  assert.equal(attached.status, 200, await attached.clone().text());
  assert.equal((await f.ownerRequest()).status, 200);
});

test("a song is posted under the limits of the guide, and uses what the warning counts", { timeout: 120_000 }, async t => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true, limits });
  t.after(f.close);
  const song = await f.publish(await f.login());
  assert.equal(song.job.phase, "published");
  await f.assertPublicSong(song);
  const db = f.application.db;
  const { scope, period } = (await db.prepare("SELECT scope,period FROM spending_budgets WHERE asset='songs'").first<{ scope: string; period: string }>())!;
  const { results: budgets } = await db.prepare("SELECT asset,ceiling FROM spending_budgets WHERE scope=? AND period=?").bind(scope, period).all<{ asset: string; ceiling: string }>();
  assert.deepEqual(Object.fromEntries(budgets.map(row => [row.asset, row.ceiling])), ceilings);
  const { results: used } = await db.prepare("SELECT asset,amount FROM spending_reservations WHERE scope=? AND period=?").bind(scope, period).all<{ asset: string; amount: string }>();
  // The identification, and the check of the song's own catalog entry.
  assert.deepEqual(used.filter(row => row.asset === "recognition_requests").map(row => row.amount), ["1", "1"]);
  assert(used.filter(row => row.asset === "post_fee_wei").every(row => BigInt(row.amount) <= OWNER_POST_FEE_WEI));
  assert.equal(f.effects.pinAdds, 3);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import type { CommunitySessionView } from "../../apps/web/src/api-contract.ts";
import { blockKey } from "../../packages/community/blocks.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import { communityTick } from "../../services/community-application.ts";
import { createPublicResults } from "../../services/public-song-feed.ts";
import { installedAuthorityFixture } from "../quicknet-authority-fixture.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Controller, web2Other } from "./web2-first-song-chain.ts";

const page = "https://site.eth.limo";
const json = { "content-type": "application/json" };

export async function namedOwnerAlerts(t: TestContext) {
  const site = await web2FirstSongFixture({ origin: "https://site.hnstest", memberOrigins: [page] });
  t.after(site.close);
  const { db, deployment, env, fetch } = site.application;
  const { communityId, installationId } = deployment.directoryProfile;

  // Simulate the host's storage report. The actual scheduler must turn the
  // overdue copy into a job failure in the same process as the bell.
  const since = Date.now(), full = since - 60_000, settled = since - 120_000;
  let clock = since;
  let onRead: (() => Promise<void>) | undefined;
  env.PUBLIC_RESULTS = createPublicResults(() => clock);
  env.COMMUNITY_PIN_SERVICE = {
    async fetch(request: Request) {
      if (new URL(request.url).pathname !== "/v1/media-room") return new Response(null, { status: 404 });
      await onRead?.();
      return Response.json({ bytes: 32 * 1024 ** 3, copyOverdue: true, storagePlanFullAt: full });
    },
  } as Fetcher;
  await communityTick(env);
  clock += 61_000;

  // The first-song fixture includes the original reward tables. Add the
  // settlement time migration and two synthetic draws, without a payment service.
  const migration = await readFile(new URL(
    "../../apps/community-wizard/infra/migrations/0024_reward_claim_expiry.sql", import.meta.url,
  ), "utf8");
  await db.batch(migration.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  const profile = { ...installedAuthorityFixture().profile,
    operatorWallet: web2Controller.address.toLowerCase(), rpcUrl: "https://rpc.invalid" };
  env.REWARDS_PROFILE_JSON = JSON.stringify(profile);
  env.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON = JSON.stringify({
    schema: "pirate.community-private-practice/1", communityId, installationId,
    deploymentDigest: hashJson(deployment),
    activities: { study: null, karaoke: null, dance: null,
      rewards: { kind: "web2-song-rewards/1", profileHash: hashJson(profile) } },
  });

  async function direct(role: "controller" | "other" | "owner") {
    const user = await site.login(role);
    return {
      session: user.session as CommunitySessionView,
      notices: () => fetch("/api/notifications", { headers: { cookie: user.cookie } }),
      logout: () => user.write("/api/logout", "POST", "{}", json),
    };
  }
  async function named(wallet: typeof web2Controller) {
    const post = async (action: string, body: object, authorization?: string) => {
      const response = await fetch("/api/named/" + action, {
        method: "POST", headers: { ...json, origin: page, ...(authorization && { authorization }) },
        body: JSON.stringify({ communityId, generation: 2, ...body }),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), page);
      assert.equal(response.headers.get("set-cookie"), null);
      return response;
    };
    const challenge = await post("challenge", { address: wallet.address });
    const { id, message } = await challenge.json() as { id: string; message: string };
    const verified = await post("verify", { id, signature: await wallet.signMessage({ message }) });
    const { token } = await verified.json() as { token: string };
    const authorization = "Bearer " + token;
    const view = async () => (await post("session", {}, authorization)).json() as Promise<CommunitySessionView>;
    return {
      session: await view(), view,
      notices: () => fetch("/api/named/actions/notifications", { headers: { origin: page, authorization } }),
      directWithToken: () => fetch("/api/notifications", { headers: { authorization } }),
      logout: () => post("logout", {}, authorization),
    };
  }

  const controller = await direct("controller"), member = await direct("other");
  const winner = await db.prepare("SELECT account_id FROM community_accounts WHERE author_id=?")
    .bind(member.session.authorId).first<string>("account_id");
  assert.ok(winner);
  await db.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES(?,?)")
    .bind(profile.programId, hashJson(profile)).run();
  for (const state of ["accepted", "unclaimed"]) {
    await db.prepare(`INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,cutoff_at,
      opens_at,purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state,settled_at)
      VALUES(?,?,?,?,?,?,?,'[]',?,'{}','settled',?)`)
      .bind(profile.programId, state, state, hashText(state), settled, settled - 3600_000,
        hashText("purchase-" + state), hashText("input-" + state), settled).run();
    await db.prepare(`INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,claim_state)
      VALUES(?,?,?,?,?,'500',?)`).bind(state, profile.programId, state, winner, member.session.mossAddress, state).run();
  }

  // Wait for an authenticated request to reach storage before changing
  // authority. Propagate errors separately since a storage outage is optional.
  async function during(read: () => Promise<Response>, change: () => Promise<void>) {
    let changed: Promise<void> | undefined;
    onRead = () => changed ??= change();
    try {
      const response = await read();
      assert.ok(changed, "delivery never reached the storage read");
      await changed;
      return response;
    } finally {
      onRead = undefined;
    }
  }
  return {
    communityId, since, full, settled, controller, member, direct, during, chain: site.chain,
    controllerPage: await named(web2Controller), memberPage: await named(web2Other),
    transfer: () => site.chain.transferController(web2Other),
    block: () => db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(blockKey(winner)).run(),
    unblock: () => db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(winner)).run(),
  };
}

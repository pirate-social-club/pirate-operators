import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { keccak256, numberToHex, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import { hashJson, hashText, object } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import type { PostManifest } from "../packages/community/post-manifest.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { RewardChain, RewardsProfile } from "../packages/rewards/contracts.ts";
import { quicknetOffchainSource } from "../packages/rewards/quicknet-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { policyMaintenance } from "../deploy/linux/web2-maintenance-transition.ts";
import {
  applyWeb2PrivatePracticeToGraph, buildWeb2PrivatePracticeFromPolicy,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  communityFetch, communityScheduled, type CommunityDependencies, type CommunityEnv,
} from "../services/community-application.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { lastPrizeWallets } from "../services/community-account-block.ts";
import { heldAfterReturn, returnReleaseApi } from "../services/return-hold.ts";
import { returnPermit } from "./fixtures/return-files.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
import type { CommunityPrivateDance } from "../services/community-private-dance.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { publicIpfsCache, publicIpfsCacheKey } from "../services/public-ipfs-cache.ts";
import { quicknetOperatorAuthority } from "../services/quicknet-offchain-authority.ts";
import { communityRuntime } from "./community-runtime.ts";
import { postNewer } from "./fixtures/newer-songs.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";
import { installedEvidence } from "./quicknet-installed-evidence.ts";

// The mounted operator route and scheduled handler with the installed signer
// binding, over an in-memory chain. The key is a public throwaway constant.
const key = hashText("pirate scheduled drawing fixture, never funded");
const wallet = privateKeyToAccount(key).address.toLowerCase() as Hex;
const MINUTE = 60000;
const songKey = hashText("scheduled song");

/** Zero-value self-calls only, one block per mine(). */
function anchorChain(now: () => number) {
  type Tx = { hash: Hex; nonce: number; data: Hex; block?: number };
  const blocks = [{ ms: now(), txs: [] as Tx[] }];
  const sent: Tx[] = [];
  const state = { calls: 0, down: false, drop: false, broadcast: new Set<string>(),
    // Laid over the place of every mined transaction, or of its receipt, in the answers.
    earlyTransaction: {}, earlyReceipt: {} };
  const pool = () => sent.filter((tx) => tx.block === undefined);
  const mine = () => {
    const txs = pool();
    for (const tx of txs) tx.block = blocks.length;
    blocks.push({ ms: now(), txs });
  };
  const request: typeof fetch = async (_url, init) => {
    state.calls++;
    const { id, method, params } = JSON.parse(String(init?.body));
    if (state.down) throw Error("provider quoted " + String(init?.body));
    const last = blocks.length - 1;
    const tx = sent.find((t) => t.hash === params?.[0]);
    const place = tx && { from: wallet, to: wallet,
      blockNumber: tx.block === undefined ? null : numberToHex(tx.block),
      blockHash: tx.block === undefined ? null : hashText("anchor" + tx.block),
      transactionIndex: tx.block === undefined ? null : "0x0" };
    let result: unknown = null;
    switch (method) {
      case "eth_chainId": result = "0x18c7"; break;
      case "eth_getCode": result = "0x"; break;
      case "eth_call": result = "0x" + "1".padStart(64, "0"); break;
      case "eth_getBalance": result = "0xde0b6b3a7640000"; break;
      case "eth_estimateGas": result = "0x10000"; break;
      case "eth_getBlockByNumber": {
        const n = params[0] === "safe" || params[0] === "latest" ? last : Number(params[0]);
        result = { number: numberToHex(n), hash: hashText("anchor" + n), baseFeePerGas: "0xf4240",
          timestamp: numberToHex(Math.floor(blocks[n].ms / 1000)), transactions: blocks[n].txs.map((t) => t.hash) };
        break;
      }
      case "eth_getTransactionCount": {
        assert.equal(params[0], wallet);
        const through = params[1] === "latest" || params[1] === "pending" ? last : Number(params[1]);
        result = numberToHex(7 + sent.filter((t) => t.block === undefined
          ? params[1] === "pending" : t.block <= through).length);
        break;
      }
      case "eth_getTransactionByHash":
        if (tx) result = { ...place, ...(tx.block !== undefined && state.earlyTransaction), hash: tx.hash, chainId: "0x18c7", value: "0x0",
          nonce: numberToHex(tx.nonce), input: tx.data };
        break;
      case "eth_getTransactionReceipt":
        if (tx?.block !== undefined) result = { ...place, ...state.earlyReceipt, transactionHash: tx.hash, status: "0x1" };
        break;
      case "eth_sendRawTransaction": {
        const parsed = parseTransaction(params[0] as Hex), hash = keccak256(params[0] as Hex);
        assert.ok(parsed.nonce !== undefined && parsed.data);
        state.broadcast.add(hash);
        if (state.drop) throw Error("connection lost with " + params[0]);
        if (!tx && !sent.some((t) => t.hash === hash))
          sent.push({ hash, nonce: parsed.nonce, data: parsed.data });
        result = hash;
        break;
      }
      default: assert.fail("unexpected method " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  return { state, sent, mine, request };
}

/** With `site`, the community that published real songs, read as installed. */
async function installation(managed = true, site?: Awaited<ReturnType<typeof web2FirstSongFixture>>) {
  const f = installedAuthorityFixture(), deployment = site?.application.deployment ?? f.deployment;
  const learning = site ? { ...f.learning, karaokeOperator: { ...f.learning.karaokeOperator,
    origin: deployment.origin, rpcUrl: deployment.rpcUrl,
    issuerAddress: site.chain.current().publisher as Hex,
    communityAddress: site.chain.current().controller as Hex } } : f.learning;
  const runtime = site
    ? { db: site.application.db, media: site.application.env.MEDIA, dispose: site.close }
    : await communityRuntime(), { db } = runtime;
  try {
    for (const file of [...(site ? [] : ["0011_manual_rewards.sql"]), "0014_reward_closure_snapshots.sql",
      "0024_reward_claim_expiry.sql", "0030_quicknet.sql", "0032_drawing_sender.sql"]) {
      const sql = await readFile(new URL("../apps/community-wizard/infra/migrations/" + file, import.meta.url), "utf8");
      await db.batch(sql.replace(/--[^\n]*/g, "").split(";").map((s) => s.trim()).filter(Boolean)
        .map((s) => db.prepare(s)));
    }
    // Dance is on below, and an installed site with Dance has its tables. Its
    // triggers hold semicolons, so each statement ends before the next CREATE.
    const dance = await readFile(new URL("../apps/community-wizard/infra/migrations/0016_dance.sql", import.meta.url), "utf8");
    await db.batch(dance.replace(/--[^\n]*/g, "").split(/;\s*(?=CREATE\s|$)/).map((s) => s.trim()).filter(Boolean)
      .map((s) => db.prepare(s)));
    const op = learning.karaokeOperator, directory = deployment.directoryProfile;
    const recognition = { schema: "pirate.recognition-profile/1" as const, namespace: hashText("namespace"),
      origin: "https://recognition.example", signer: ("0x" + "3a".repeat(20)) as Hex, providerBindingSha256: hashText("provider") };
    // The song community has no learning contract yet. A drawing needs one named.
    const config = site ? { ...site.chain.current(), learningRecords: learning.contract } : parseWeb2Configuration({
      schema: "pirate.community-config/4", chainId: 6343, directory: directory.directory,
      communityKey: directory.communityKey, communityId: directory.communityId,
      installationId: directory.installationId, configurationRevision: 2, postsContract: deployment.posts.address,
      controller: op.communityAddress, publisher: op.issuerAddress,
      operatorPayments: ("0x" + "00".repeat(20)) as Hex, learningRecords: learning.contract,
      app: { origin: deployment.origin, label: "Scheduled drawing" },
      feed: { endpoint: deployment.origin + "/api/feed", signingKeyId: "fixture" },
      policies: {
        admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        moderationSigner: ("0x" + "3b".repeat(20)) as Hex, recognition: { ...recognition, sha256: hashJson(recognition) },
      },
      publisherRevocations: [],
    });
    const profile: RewardsProfile = { ...f.profile, ...(managed ? { drawingWallet: wallet } : {}),
      resultSourceHash: quicknetOffchainSource({ operator: op.address, issuer: config.publisher,
        contract: learning.contract, token: op.paymentToken }) };
    const release = buildWeb2PrivatePracticeFromPolicy(deployment, f.baseGraph.durableScope, {
      schema: "pirate.web2-private-practice-policy/1", learning,
      rewards: { profile, ...(managed ? { drawingKeyFile: "/run/pirate/drawing.key" } : {}) },
    });
    // workerd embeds each secret file as the binding of the same name.
    assert.deepEqual(release.secretBindings.filter((b) => b.path.endsWith("drawing.key")).map((b) => b.name),
      managed ? ["DRAWING_SIGNER_PRIVATE_KEY"] : []);
    const remote = Object.fromEntries(release.actors.find((a) => a.service === op.service)!
      .bindings.map((b) => [b.name, b.text]));
    const app = Object.fromEntries(release.applicationBindings.map((b) => [b.name, b.text]));
    const practice = object(JSON.parse(app.COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON!));
    const policyHash = hashText("dance policy");
    object(practice.activities).dance = { kind: "private-v2", policyHash };

    let probes = 0;
    const env = {
      ...app, DB: db, MEDIA: runtime.media, JOBS: { async send() {} },
      ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify(practice),
      KARAOKE_SIGNER_PRIVATE_KEY: hashText("inert"), SPEECH_BUDGET: {},
      ...(managed ? { DRAWING_SIGNER_PRIVATE_KEY: key } : {}),
      KARAOKE_OPERATOR: { async fetch(url: string) {
        // The minute job also asks for a step of the clean-up. That is no probe.
        if (url === "http://service/practice-cleanup") return Response.json({});
        probes++;
        return quicknetOperatorAuthority(remote);
      } },
    } as unknown as CommunityEnv;

    // Whole seconds, ahead of the database clock that guards closing.
    const cutoffAt = Math.floor(Date.now() / 1000) * 1000 + 180 * MINUTE;
    let time = cutoffAt - 60 * MINUTE;
    const now = () => time, anchors = anchorChain(now);
    let audits = 0;
    const payments = { fail: false };
    const { client, pool, opensAt, deposit } = await installedEvidence(profile, {
      outgoing: async () => [], guard: async () => null,
    } as unknown as RewardChain, cutoffAt);
    const chain: RewardChain = { ...pool, balance: async () => "500", async confirmedPosition(p) {
      audits++;
      if (payments.fail) throw Error("payment rpc down");
      return pool.confirmedPosition(p);
    } };
    const media: { tick: () => Promise<void> } = { tick: async () => {} };
    const ports: CommunityDependencies = {
      deployment, configuration: async () => config, freshConfiguration: async () => config,
      verifyLogin: async () => true, creatorHealth: async () => false, now,
      publicReads: (site ? {
        profile: publicPostsProfile(deployment), client: site.chain.client,
        transport: communityIpfsTransport(deployment), contentCache: publicIpfsCache(runtime.media),
      } : { profile: publicPostsProfile(deployment), client }) as CommunityDependencies["publicReads"],
      rewards: { chain, quicknetFetch: anchors.request,
        ...(site ? {} : { songs: async () => [{ songKey, title: "Scheduled song" }] }) },
      privateDance: async () => ({ communityId: config.communityId, privateV2: { policyHash },
        requireSpace: async () => {}, tick: () => media.tick() }) as unknown as CommunityPrivateDance,
    };
    const headers: Record<string, string> = { origin: deployment.origin, "content-type": "application/json" };
    const post = async (path: string, body: object) => {
      const response = await communityFetch(new Request(deployment.origin + path,
        { method: "POST", headers, body: JSON.stringify(body) }), env, ports);
      const text = await response.text();
      assert.equal(response.status, 200, path + " " + text);
      return { response, body: object(JSON.parse(text)) };
    };
    const { body: { id } } = await post("/api/auth/challenge", { address: profile.operatorWallet });
    const login = await post("/api/auth/verify", { id, signature: "0xab" });
    headers.cookie = login.response.headers.get("set-cookie")!.split(";")[0];
    headers["x-csrf-token"] = String(login.body.csrf);
    const read = async (path: string) => {
      const response = await communityFetch(new Request(deployment.origin + path, { headers }), env, ports);
      const text = await response.text();
      assert.equal(response.status, 200, path + " " + text);
      return object(JSON.parse(text));
    };
    const one = (sql: string) => db.prepare(sql).first<string | number>("v");
    return {
      env, ports, anchors, media, payments, one, post, read, deposit, profile, headers, origin: deployment.origin,
      owner: { context: { communityId: config.communityId, origin: deployment.origin } },
      beforeMs: cutoffAt + 9 * MINUTE, cutoffAt, opensAt,
      schedule: (change: Partial<CommunityEnv> = {}, jobs?: ScheduledJobs) =>
        communityScheduled({ ...env, ...change }, ports, jobs),
      at(ms: number) { time = ms; anchors.mine(); },
      counts: () => ({ probes, audits, rpc: anchors.state.calls }),
      kinds: async () => (await db.prepare("SELECT kind FROM reward_drawing_intents ORDER BY CAST(nonce AS INTEGER)")
        .all<{ kind: string }>()).results.map((r) => r.kind),
      fund: () => post("/api/operator/rewards/funding", { id: "funding_1", hash: deposit, logIndex: 2,
        kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" }),
      open: (song: string = songKey) => post("/api/operator/rewards/drawings",
        { action: "open", offerId: "drawing_01", songKey: song, opensAt, cutoffAt }),
      dispose: runtime.dispose,
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

test("scheduled runs attach, close and seal an opened drawing past stalled media and failing payments",
  { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  // Nothing opened: no program is claimed, no key is used and no chain is read.
  await f.schedule();
  assert.equal(await f.one("SELECT COUNT(*) AS v FROM reward_programs"), 0);
  assert.equal(f.counts().rpc, 0);
  // The accounts of the prizes are known from here on, also once Rewards is off.
  assert.deepEqual(await lastPrizeWallets(f.env.DB),
    [f.profile.operatorWallet, f.profile.payoutWallet, f.profile.drawingWallet]);

  await f.fund();
  await f.schedule();
  assert.deepEqual(await f.kinds(), []);
  await f.open();
  f.at(f.opensAt - 30 * MINUTE);
  await f.schedule();
  assert.equal(await f.one("SELECT state AS v FROM reward_offers"), "open");

  // The site came back from a copy: nothing is signed until the owner releases it.
  const back = { schema: "pirate.community-return-hold/1" as const, copySha256: "a".repeat(64), returnId: "b".repeat(64) };
  const missing = () => new Response("", { status: 404 }), permitted = () => Response.json(returnPermit(back));
  const sent = f.anchors.sent.length, hold = { answer: () => Response.json(back), permit: permitted };
  f.env.UPGRADE_HOLD = { fetch: async (url: string) => {
    if (url === "http://upgrade-hold/web2-return.json") return hold.permit();
    assert.equal(url, "http://upgrade-hold/web2-return-hold.json");
    return hold.answer();
  } } as unknown as Fetcher;
  // Nor is a prize offered that this server would not draw.
  f.at(f.opensAt + MINUTE);
  const offered = async (answer: () => Response) => {
    hold.answer = answer;
    return ((await f.read("/api/rewards/offers")).offers as { offerId: string }[]).map(({ offerId }) => offerId);
  };
  const returned = hold.answer;
  hold.permit = missing;
  assert.deepEqual(await offered(missing), ["drawing_01"], "a site that never came back");
  hold.permit = permitted;
  assert.deepEqual(await offered(missing), [], "the hold is lost");
  assert.deepEqual(await offered(() => new Response("", { status: 500 })), []);
  assert.deepEqual(await offered(returned), []);
  f.at(f.cutoffAt);
  for (const answer of [hold.answer, missing, () => Response.json({ ...back, copySha256: "c".repeat(64) }), () => new Response("{", { status: 200 }), () => new Response("", { status: 500 }),
    () => Response.json({}), () => { throw Error("unreadable"); }]) {
    hold.answer = answer;
    await f.schedule();
    await assert.rejects(f.post("/api/operator/rewards/drawings", { action: "close", offerId: "drawing_01" }),
      /community_return_drawings_held/);
    assert.equal(f.anchors.sent.length, sent);
    assert.equal(await f.one("SELECT state AS v FROM reward_offers"), "open");
  }
  // The owner is shown this drawing, releases it by name, and it goes on below.
  hold.answer = returned;
  await f.env.DB.prepare("CREATE TABLE IF NOT EXISTS karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
  let rewardsOn = false;
  const owned = (path: string, body?: object) => returnReleaseApi(new Request(f.origin + "/api/operator/return" + path,
    { headers: f.headers, ...(body && { method: "POST", body: JSON.stringify(body) }) }), f.env, { ...f.owner,
    freshController: async () => f.profile.operatorWallet, rewards: () => rewardsOn ? new RewardStore(f.env.DB, f.profile) : null, now: f.ports.now });
  // Rewards stays off until the Wizard has found the owner's approval again.
  await assert.rejects(owned("/release", { work: "drawings", offerIds: [] }), /community_return_rewards_off/);
  assert.deepEqual(await owned(""), { held: ["broadcasts", "comments", "payouts", "drawings"], drawings: [], rewardsOff: true });
  assert.equal(await heldAfterReturn(f.env, "drawings"), true);
  rewardsOn = true;
  assert.deepEqual(await owned(""), { held: ["broadcasts", "comments", "payouts", "drawings"],
    drawings: [{ offerId: "drawing_01", songKey, cutoffAt: f.cutoffAt, entries: null }] });
  for (const offerIds of [[], ["drawing_02"], ["drawing_01", "drawing_02"], "drawing_01"])
    await assert.rejects(owned("/release", { work: "drawings", offerIds }), /community_return_drawing_changed/);
  assert.equal(await heldAfterReturn(f.env, "drawings"), true);
  assert.deepEqual(await owned("/release", { work: "drawings", offerIds: ["drawing_01"] }), { held: ["broadcasts", "comments", "payouts"], drawings: [] });

  // Without its hold nobody can tell which return that release was for.
  f.at(f.cutoffAt);
  hold.answer = missing;
  await f.schedule();
  assert.equal(f.anchors.sent.length, sent);
  assert.equal(await f.one("SELECT state AS v FROM reward_offers"), "open");
  hold.answer = returned;

  // At the cutoff, media never returns and the payment reader is down.
  let release = () => {};
  f.media.tick = () => new Promise<void>((resolve) => { release = resolve; });
  f.payments.fail = true;
  const run = f.schedule();
  const failed = assert.rejects(run, (error: unknown) =>
    error instanceof Error && !/drawing/.test(error.message));
  for (let i = 0; f.anchors.sent.length < 2 && i < 400; i++) await new Promise((r) => setTimeout(r, 25));
  // One tick froze the roster and dispatched the seal, before media finished.
  assert.equal(f.anchors.sent.length, 2);
  assert.equal(await f.one("SELECT state AS v FROM reward_offers"), "closed");
  assert.deepEqual(await f.kinds(), ["open", "seal"]);
  release();
  await failed;

  // An overlapping run after an expired lease reuses the stored bytes.
  f.media.tick = async () => {};
  f.payments.fail = false;
  await Promise.all([f.schedule(), f.schedule()]);
  assert.equal(f.anchors.sent.length, 2);
  f.at(f.cutoffAt + MINUTE);
  await f.schedule();
  assert.equal(await f.one("SELECT seal_hash AS v FROM reward_anchor_slots"), f.anchors.sent[1].hash);
  assert.ok(f.anchors.sent.every((tx) => tx.nonce === 7 || tx.nonce === 8));
  assert.equal(await f.one("SELECT COUNT(*) AS v FROM reward_payments"), 0);
});

test("a drawing opens on a published song whose lyrics file cannot be read", { timeout: 180000 }, async (t) => {
  const site = await web2FirstSongFixture({ http: true, authorizationVersion: 2, lyrics: "One line\nAnother line" });
  let close = site.close;
  t.after(() => close());
  const { submissionId } = await site.publish(await site.login()),
    { db, env, fetch: call } = site.application,
    { post_id: postId } = (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId).first<{ post_id: Hex }>())!,
    { post } = await (await call(`/api/public/posts/${postId}/proof`)).json() as {
      post: { communityId: Hex; postsContract: Hex; media: { role: string; uri: string; sha256: Hex }[] } },
    file = post.media.find((media) => media.role === "lyrics")!;
  assert.ok(site.chain.contents.delete(file.uri.slice(7)));
  await env.MEDIA.delete(publicIpfsCacheKey(file.uri, file.sha256));

  const f = await installation(true, site);
  close = f.dispose;
  await f.fund();
  const song = songKeyOf({ chainId: 6343, posts: post.postsContract, communityId: post.communityId, postId });
  await f.open(song);
  assert.equal(await f.one("SELECT json_extract(terms_json,'$.songKey') AS v FROM reward_drawing_intents"), song);
  assert.deepEqual(await f.kinds(), ["open"]);
  assert.equal(f.anchors.sent.length, 1);
});

// The node answers before the block is closed and keeps that answer for ever.
test("an early answer about its transaction does not hold up a drawing", { timeout: 120000 }, async (t) => {
  const early = "0x" + "f".repeat(64);
  for (const answer of [
    { blockHash: early },
    { blockHash: null, blockNumber: null, transactionIndex: null },
  ]) {
    const f = await installation();
    t.after(f.dispose);
    const state = () => f.one("SELECT state AS v FROM reward_offers");
    await f.fund();
    await f.open();
    f.at(f.opensAt - 30 * MINUTE);
    // Another block is refused, and so is a receipt that names none yet.
    f.anchors.state.earlyTransaction = { blockHash: hashText("another block") };
    await assert.rejects(f.schedule(), { message: "reward_anchor_receipt" });
    f.anchors.state.earlyTransaction = answer;
    f.anchors.state.earlyReceipt = { blockHash: early };
    await assert.rejects(f.schedule(), { message: "reward_anchor_receipt" });
    assert.equal(await state(), null);
    // The next run takes it over by itself, and the seal after it.
    f.anchors.state.earlyReceipt = {};
    await f.schedule();
    assert.equal(await state(), "open");
    f.at(f.cutoffAt);
    await f.schedule();
    f.at(f.cutoffAt + MINUTE);
    await f.schedule();
    assert.equal(await f.one("SELECT seal_hash AS v FROM reward_anchor_slots"), f.anchors.sent[1].hash);
    assert.deepEqual(await f.kinds(), ["open", "seal"]);
    assert.equal(f.anchors.sent.length, 2);
  }
});

test("overlapping runs resend one stored seal after its deadline and release the prize once",
  { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  await f.fund();
  await f.open();
  f.at(f.opensAt - 30 * MINUTE);
  await f.schedule();
  const held = () => f.one("SELECT reserved_atomic AS v FROM reward_inventory");
  assert.equal(await held(), "500");

  // An expired lease starts a second run at the cutoff. No broadcast arrives.
  f.at(f.cutoffAt);
  f.anchors.state.drop = true;
  await Promise.all([f.schedule(), f.schedule()]);
  assert.deepEqual(await f.kinds(), ["open", "seal"]);
  assert.equal(f.anchors.sent.length, 1);

  // Past the deadline the stored seal still spends the nonce. No marker is signed.
  f.at(f.beforeMs);
  f.anchors.state.drop = false;
  await Promise.all([f.schedule(), f.schedule()]);
  f.at(f.beforeMs + MINUTE);
  await Promise.all([f.schedule(), f.schedule()]);
  assert.deepEqual(await f.kinds(), ["open", "seal"]);
  assert.equal(f.anchors.state.broadcast.size, 2);
  assert.equal(await f.one("SELECT state AS v FROM reward_offers"), "no_prize");
  assert.equal(await held(), "0");
  await f.schedule();
  assert.equal(await held(), "0");
});

test("a drawing that cannot progress is reported by code and holds nothing else",
  { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  await f.fund();
  await f.open();
  f.at(f.opensAt - 30 * MINUTE);
  await f.schedule();
  f.at(f.cutoffAt);
  let ticks = 0;
  f.media.tick = async () => { ticks++; };
  const before = f.counts().audits;

  await assert.rejects(f.schedule({ DRAWING_SIGNER_PRIVATE_KEY: undefined }), { message: "drawing_key_unavailable" });
  assert.deepEqual(await f.kinds(), ["open"]);
  f.anchors.state.down = true;
  await assert.rejects(f.schedule(), (error: unknown) => {
    assert.ok(error instanceof Error && /^[a-z_]+$/.test(error.message), String(error));
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(ticks, 2);
  assert.equal(f.counts().audits, before + 2);

  // The next good run takes the same step.
  f.anchors.state.down = false;
  await f.schedule();
  assert.deepEqual(await f.kinds(), ["open", "seal"]);
});

// Guarded here: a failing job that repeats or stops the others, one that is given
// up, a deadline job that is slowed down at once, a line in the log for every
// attempt, and a cause that nobody can see.
test("a job that keeps failing pauses alone, never gives up and is reported once",
  { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  await f.fund();
  await f.open();
  f.at(f.opensAt - 30 * MINUTE);
  await f.schedule();
  f.at(f.cutoffAt);
  let clock = 0, media = 0;
  f.media.tick = async () => { media++; };
  const log: { event: string; job: string; code?: string }[] = [],
    jobs = new ScheduledJobs(() => clock, (line) => log.push(JSON.parse(line))),
    noKey = { DRAWING_SIGNER_PRIVATE_KEY: undefined },
    lines = (job: string) => log.filter((line) => line.job === job).map(({ event, code }) => [event, code]);

  // The drawing has a deadline: the scheduler hears of it and comes back at once.
  await assert.rejects(f.schedule(noKey, jobs), { message: "drawing_key_unavailable" });
  assert.equal(media, 1);
  for (clock = 5_000; clock <= 40_000; clock += 5_000)
    await assert.rejects(f.schedule(noKey, jobs), { message: "drawing_key_unavailable" });
  assert.equal(media, 1, "the others are not repeated for it");
  assert.deepEqual(jobs.failing(), []);
  for (; clock <= 10 * MINUTE; clock += 5_000) await f.schedule(noKey, jobs).catch(() => {});
  assert.ok(media >= 10, `the others keep their minute: ${media}`);
  await f.schedule(noKey, jobs); // Now the tick itself ends well.
  assert.deepEqual(lines("drawing"), [["scheduled_job_failed", "drawing_key_unavailable"]]);
  assert.deepEqual(jobs.failing(), [{ job: "drawing", since: 0 }]);

  // A day later it is still tried, and takes the step as soon as it can.
  clock += 24 * 60 * MINUTE;
  await f.schedule({}, jobs);
  assert.deepEqual(await f.kinds(), ["open", "seal"]);
  assert.deepEqual(jobs.failing(), []);
  assert.deepEqual(lines("drawing").at(-1), ["scheduled_job_recovered", undefined]);
  assert.equal(lines("drawing").length, 2);

  // Without a deadline the pause grows, up to five minutes.
  f.payments.fail = true;
  const before = f.counts().audits, start = clock + MINUTE;
  for (clock = start; clock < start + 30 * MINUTE; clock += MINUTE) await f.schedule({}, jobs).catch(() => {});
  const tries = f.counts().audits - before;
  assert.ok(tries >= 7 && tries <= 10, `payments asked ${tries} times in half an hour`);
  assert.equal(lines("rewards").length, 1);
});

// Way to fail: payments or a drawing wait for the leaderboards, or a fault there
// ends the round, is told every minute, or is given up.
test("the count of leaderboard days holds up no payment or drawing, fails alone and is repeated",
  { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  await f.fund();
  await f.open();
  f.at(f.opensAt - 30 * MINUTE);
  let clock = 0, reads = 0, broken = true, fail = () => {};
  const log: { event: string; job: string; code?: string }[] = [],
    jobs = new ScheduledJobs(() => clock, (line) => log.push(JSON.parse(line)));
  await f.schedule({}, jobs);
  // The database does not answer the count's read of the dances, then refuses it.
  const stalled = new Promise<void>((resolve) => { fail = resolve; });
  const refused = { bind: () => refused, all: async () => {
    reads++;
    await stalled;
    throw Error("D1_ERROR: database is locked: SQLITE_BUSY");
  } };
  const DB = new Proxy(f.env.DB, { get(db, name) {
    if (name === "prepare") return (sql: string) =>
      broken && /FROM dance_reviews|JOIN dance_reviews/.test(sql) ? refused : db.prepare(sql);
    const value = Reflect.get(db, name);
    return typeof value === "function" ? value.bind(db) : value;
  } }) as CommunityEnv["DB"];
  const audits = f.counts().audits;
  f.at(f.cutoffAt);
  clock = MINUTE;
  const round = f.schedule({ DB }, jobs);
  const done = async () => reads === 1 && f.counts().audits > audits && (await f.kinds()).length === 2;
  for (let i = 0; !await done() && i < 400; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(reads, 1);
  assert.deepEqual(await f.kinds(), ["open", "seal"]);
  assert.equal(f.counts().audits, audits + 1, "the payments did not wait");
  fail();
  await round;
  clock = 2 * MINUTE;
  await f.schedule({ DB }, jobs);
  assert.equal(reads, 2, "the next round tries again");
  assert.deepEqual(log, [{ level: "error", event: "scheduled_job_failed", job: "leaderboard", code: "SQLITE_BUSY" }]);
  broken = false;
  clock = 3 * MINUTE;
  await f.schedule({ DB }, jobs);
  assert.deepEqual(log.slice(1).map(({ event, job }) => [event, job]), [["scheduled_job_recovered", "leaderboard"]]);
});

test("a Quicknet profile without a drawing wallet gains no scheduled drawing work",
  { timeout: 120000 }, async (t) => {
  const f = await installation(false);
  t.after(f.dispose);
  await f.fund();
  const before = f.counts();
  await f.schedule();
  const after = f.counts();
  // The one authority probe and one audit of the existing payment recovery.
  assert.deepEqual([after.probes - before.probes, after.audits - before.audits, after.rpc - before.rpc], [1, 1, 0]);
  await assert.rejects(f.schedule({ REWARDS_PROFILE_JSON: "{}" }), (error: unknown) =>
    error instanceof Error && !(error instanceof AggregateError));
});

test("a managed drawing is installed only with a 60 second clock that fits its seal window", () => {
  const f = installedAuthorityFixture(), clock = object(f.baseGraph.maintenanceConfiguration);
  const attempt = (managed: boolean, change: object, delayMs = 600000) => {
    const profile = { ...f.profile, quicknet: { ...f.profile.quicknet!, delayMs },
      ...(managed ? { drawingWallet: wallet } : {}) };
    const privatePractice = { schema: "pirate.web2-private-practice-policy/1" as const, learning: f.learning,
      rewards: { profile, ...(managed ? { drawingKeyFile: "/run/pirate/drawing.key" } : {}) } };
    const graph = { ...f.baseGraph, maintenanceConfiguration: { ...clock, ...change } };
    return [
      // What the controller signs, and what every launch renders.
      () => policyMaintenance({ generation: 1, target: {}, graph, privatePractice } as unknown as Web2RuntimeBindingPolicy),
      () => policyMaintenance({ generation: 1, target: {}, graph,
        privatePracticeTemplate: privatePractice } as unknown as Web2RuntimeBindingPolicy),
      () => applyWeb2PrivatePracticeToGraph(graph,
        buildWeb2PrivatePracticeFromPolicy(f.deployment, graph.durableScope, privatePractice)),
    ];
  };
  for (const check of [...attempt(true, {}), ...attempt(false, { intervalSeconds: 300 }), ...attempt(false, {}, 61000),
    // 120s lease, 30s retry and two 60s ticks fit exactly.
    ...attempt(true, {}, 330000)]) check();
  for (const intervalSeconds of [300, 61, 59, undefined])
    for (const check of attempt(true, { intervalSeconds })) assert.throws(check, /web2_drawing_requires_60s/);
  for (const check of [...attempt(true, {}, 329999), ...attempt(true, { leaseMs: 3_600_000 }),
    ...attempt(true, { retryDelaySeconds: 86400 }), ...attempt(true, { leaseMs: undefined })])
    assert.throws(check, /web2_drawing_window_too_short/);
});

test("a drawing runs for a song that a hundred newer ones pushed out of the list, never for a withdrawn one",
  { timeout: 240000 }, async (t) => {
  const site = await web2FirstSongFixture({ http: true, authorizationVersion: 2, lyrics: "One line\nAnother line" });
  let close = site.close;
  t.after(() => close());
  const owner = await site.login(), { db, fetch: call } = site.application;
  const published = async () => {
    const { submissionId } = await site.publish(owner);
    const { post_id: postId } = (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId).first<{ post_id: Hex }>())!;
    const { post } = await (await call(`/api/public/posts/${postId}/proof`)).json() as { post: PostManifest };
    return { post, postId, key: songKeyOf({ chainId: 6343, posts: post.postsContract as Hex,
      communityId: post.communityId as Hex, postId }) };
  };
  const older = await published(), withdrawn = await published(), unreadable = await published();
  await postNewer(site, older.post, 100);
  const controller = await site.login("controller");
  assert.equal((await controller.write(`/api/operator/songs/${withdrawn.postId}/withdraw`, "POST", "{}",
    { "content-type": "application/json" })).status, 200);
  const feed = await (await call("/api/feed")).json() as { posts: { manifest: { postId: string } }[] };
  assert.ok(!feed.posts.some((song) => song.manifest.postId === older.postId));

  const f = await installation(true, site);
  close = f.dispose;
  await f.fund();
  await assert.rejects(f.open(withdrawn.key), /reward_song_not_published/);
  await assert.rejects(f.open(hashText("no such song")), /reward_song_not_published/);
  assert.equal(f.anchors.sent.length, 0);
  // The operator finds it behind the newest hundred. The withdrawn one is not there.
  const { songsEnd } = await f.read("/api/operator/rewards") as { songsEnd: string };
  const behind = await f.read(`/api/operator/rewards/songs?after=${songsEnd}`) as { songs: { songKey: string }[]; next: null };
  assert.deepEqual([behind.songs.map((song) => song.songKey), behind.next], [[unreadable.key, older.key], null]);
  await f.open(older.key);
  f.at(f.opensAt - 30 * MINUTE);
  await f.schedule();
  assert.equal(await f.one("SELECT state AS v FROM reward_offers"), "open");

  f.at(f.opensAt);
  // The song's own page shows the prize, and the operator reads its title.
  const { offers } = await f.read("/api/rewards/offers") as { offers: { postId: string | null }[] };
  assert.deepEqual(offers.map((offer) => offer.postId), [older.postId]);
  const operatorPage = async () => {
    const page = await f.read("/api/operator/rewards") as {
      offers: { songKey: string }[]; songs: { songKey: string; title: string }[] };
    const titles = (key: string) => page.songs.filter((song) => song.songKey === key).map((song) => song.title);
    return { offers: page.offers.map((offer) => offer.songKey).sort(),
      older: titles(older.key), unreadable: titles(unreadable.key) };
  };
  assert.deepEqual(await operatorPage(), { offers: [older.key], older: [older.post.title], unreadable: [] });

  // Another older drawing, whose song has a lyrics file that nobody has any more. A title needs none.
  const file = unreadable.post.media.find((media) => media.role === "lyrics")!;
  assert.ok(site.chain.contents.delete(file.uri.slice(7)));
  await f.env.MEDIA.delete(publicIpfsCacheKey(file.uri, file.sha256 as Hex));
  const { results: [row] } = await db.prepare("SELECT * FROM reward_offers").all<Record<string, string | number | null>>();
  const copy = { ...row, offer_id: "drawing_02", song_key: unreadable.key }, columns = Object.keys(copy);
  await db.prepare(`INSERT INTO reward_offers(${columns}) VALUES(${columns.map(() => "?")})`)
    .bind(...Object.values(copy)).run();
  const offersOfBoth = [older.key, unreadable.key].sort();
  assert.deepEqual(await operatorPage(),
    { offers: offersOfBoth, older: [older.post.title], unreadable: [unreadable.post.title] });

  // The chain does not answer for one of them. The page itself waits 15 s at most.
  const reads = f.ports.publicReads!, client = reads.client,
    silent = await f.one(`SELECT transaction_hash AS v FROM public_post_revisions WHERE post_id='${unreadable.postId}'`);
  f.ports.publicReads = { ...reads, client: new Proxy(client, { get: (target, name) =>
    name !== "getTransactionReceipt" ? Reflect.get(target, name) : (input: { hash: Hex }) =>
      input.hash === silent ? new Promise(() => {}) : target.getTransactionReceipt(input) }) };
  const asked = performance.now();
  assert.deepEqual(await operatorPage(), { offers: offersOfBoth, older: [older.post.title], unreadable: [] });
  assert.ok(performance.now() - asked < 8_000);
  f.ports.publicReads = reads;

  // A song that can no longer be proved loses its own title and nothing else.
  await db.prepare("UPDATE public_post_revisions SET log_index=log_index+1000 WHERE post_id=?")
    .bind(unreadable.postId).run();
  assert.deepEqual(await operatorPage(), { offers: offersOfBoth, older: [older.post.title], unreadable: [] });
});

// Ways to fail: the notice depends on Dance, or comes only once posting has stopped instead of at POST_ROOM_LOW.
test("a site without Dance tells its owner when disk room falls below POST_ROOM_LOW or stops songs", { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  f.ports.privateDance = async () => null as unknown as CommunityPrivateDance;
  let clock = 0, uploads = 100 * 1024 ** 2 - 1;
  const jobs = new ScheduledJobs(() => clock, () => {});
  const host = { COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: 2 ** 40, uploads, below: 0 }) } } as unknown as Partial<CommunityEnv>;
  const look = async () => {
    clock += MINUTE;
    await f.schedule(host, jobs).catch(() => {});
    return jobs.failing().find(({ job }) => job === "media_space");
  };
  await look();
  assert.equal((await look())?.code, undefined);
  assert.ok(jobs.failing().some(({ job }) => job === "media_space"));
  // Above song room but below 5 GiB: posting still works, yet the owner's bell speaks with post_room_low.
  uploads = POST_ROOM_LOW - 1;
  assert.equal((await look())?.code, "post_room_low");
  uploads = POST_ROOM_LOW;
  assert.equal(await look(), undefined);
});

// Way to fail: every start tells the owner of a full disk, because the site runs before its host listens.
test("a host that listens a moment after the site started is no alarm", { timeout: 120000 }, async (t) => {
  const f = await installation();
  t.after(f.dispose);
  f.ports.privateDance = async () => null as unknown as CommunityPrivateDance;
  const log: string[] = [], jobs = new ScheduledJobs(() => 0, (line) => log.push(line));
  let started: number | undefined;
  await f.schedule({ COMMUNITY_PIN_SERVICE: { fetch: async () => {
    if (Date.now() - (started ??= Date.now()) < 1_000) throw new Error("ENOENT");
    return Response.json({ bytes: 2 ** 40, uploads: 2 ** 40, below: 0 });
  } } } as unknown as Partial<CommunityEnv>, jobs).catch(() => {});
  assert.ok(started);
  assert.deepEqual(log.filter((line) => line.includes("media_space")), []);
});

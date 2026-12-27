// First visible pages can wait for the whole index, miss a clip or song,
// or answer before the chain has confirmed the saved revisions. Exercise the
// mounted readers with read-only RPC data and an already indexed community.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult,
  keccak256, toHex, type Hex,
} from "viem";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { ABSENT_REGISTRATION } from "../packages/community/post-manifest.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { VIDEO_CONSENT, type MediaRecord } from "../packages/community-media/contracts.ts";
import { videoManifest } from "../packages/community-media/video-post.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { communityFetch, openPublicPage, type CommunityEnv } from "../services/community-application.ts";
import { loadCheckedState, saveCheckedState } from "../services/public-checked-state.ts";
import { warmBesideOpening, warmPublicResults } from "../services/public-result-warmup.ts";
import { createPublicResults, heldSongs } from "../services/public-song-feed.ts";
import { communityRuntime, runRetainedBatch } from "./community-runtime.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const day = 86_400_000;
const code = "0x6000";
const rpcUrl = "https://chain.example/rpc";
const gateway = "https://content.example";
const blockHash = (height: bigint) => height === 51n ? h("a") : hashText("block " + height);

async function community(db: D1Database) {
  const directory = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const { config, profile, state } = directory;
  const { communityId, postsContract, app, policies } = config;
  state.safe = 400n;
  state.safeTimestamp = state.web2ObservedAt = BigInt(Math.floor(Date.now() / 1000) - 1);
  state.web2ValidUntil = state.safeTimestamp + 3600n;
  const deployment = {
    schema: "pirate.community-deployment/2", origin: app.origin, name: app.label,
    planId: h("1").slice(2), postingPeriod: "feed", rpcUrl, ipfsGateways: [gateway],
    managedOrigin: "https://managed.example", directoryProfile: web2ProfileDocument(profile),
    posts: { address: postsContract, runtimeCodeHash: keccak256(code), deploymentBlock: "50" },
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const authorId = h("7"), accountId = crypto.randomUUID();
  const inserts = [
    db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,1)").bind(accountId, authorId),
    db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,1)").bind(crypto.randomUUID(), accountId, a("7")),
    db.prepare("INSERT INTO chain_scan_state VALUES(6343,?,?,?)").bind(postsContract, "401", blockHash(400n)),
  ];
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const { pin, bytes } of directory.records) files.set(pin.uri.slice(7), bytes);
  // MPEG-1 Layer III frames with empty payloads, as in the clip fixture.
  const audio = new Uint8Array(1600 * 384);
  for (let i = 0; i < audio.length; i += 384) audio.set([0xff, 0xfb, 0x94, 0], i);
  const audioPin = await preparePin(audio, "audio/mpeg");
  files.set(audioPin.uri.slice(7), audio);
  const posts = new Map<Hex, Hex>(), receipts = new Map<string, unknown>();
  async function index(postId: Hex, kind: 0 | 1, document: unknown) {
    const bytes = new TextEncoder().encode(canonical(document));
    const pin = await preparePin(bytes, "application/json");
    files.set(pin.uri.slice(7), bytes);
    const height = BigInt(60 + posts.size), transactionHash = hashText("receipt " + postId);
    const location = { transactionHash, blockNumber: toHex(height), blockHash: blockHash(height), transactionIndex: "0x0" };
    const log = {
      ...location, address: postsContract, logIndex: "0x0", removed: false,
      topics: encodeEventTopics({ abi: postsAbi, eventName: "PostRevisionPublished", args: { communityId, postId, authorId } }),
      data: encodeAbiParameters(
        [{ type: "uint8" }, { type: "uint64" }, { type: "uint64" }, { type: "bytes32" }, { type: "string" }],
        [kind, 1n, 1n, pin.sha256, pin.uri],
      ),
    };
    receipts.set(transactionHash, {
      ...location, from: config.publisher, to: postsContract, status: "0x1", type: "0x2",
      gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", logs: [log],
    });
    posts.set(postId, encodeFunctionResult({
      abi: postsAbi, functionName: "getPost",
      result: { authorId, kind, revision: 1n, configurationRevision: 1n, manifestSha256: pin.sha256, manifestURI: pin.uri },
    }));
    if (!kind) inserts.push(db.prepare(`INSERT INTO public_post_revisions
      (community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,
       manifest_json,block_number,block_hash,transaction_hash,log_index) VALUES(?,?,1,?,1,?,?,?,?,?,?,0)`)
      .bind(communityId, postId, authorId, pin.uri, pin.sha256, canonical(document), String(height), location.blockHash, transactionHash));
    return { manifest: pin, transactionHash };
  }
  const songs: Hex[] = [], clips: string[] = [];
  const start = Date.now() - day;
  for (let i = 0; i < 150; i++) {
    const postId = hashText("song " + i), id = crypto.randomUUID();
    songs.unshift(postId);
    clips.unshift(id);
    const { manifest } = await index(postId, 0, {
      schema: "pirate.community-post/3", chainId: 6343, postsContract, communityId, postId, authorId,
      kind: "song", revision: 1, configurationRevision: 1, publishedAt: start + i,
      title: "Song " + i, language: "en", rating: "general", media: [{ role: "audio", ...audioPin }],
      admission: {
        policyVersion: policies.admission.version, policySha256: policies.admission.sha256,
        decision: "publish", rating: "general", coverDisplayed: false, evidenceSha256: h("9"),
        automatedContent: "deferred", declarationSource: "operator_declared",
      },
      registration: ABSENT_REGISTRATION,
    });
    const video = await preparePin(new TextEncoder().encode("clip " + i), "video/mp4");
    const journal = { postId: hashText("video " + i), authorId, video, configurationRevision: 1 };
    const record: MediaRecord = {
      version: "pirate.community-media/1", id, communityId, accountId, requestId: "clip_" + i,
      revision: 1, state: "ready", purpose: "public-feed", publicConsent: true, publicationConsent: VIDEO_CONSENT,
      songKey: songKeyOf({ chainId: 6343, posts: postsContract, communityId, postId }),
      songRevision: 1, audioSha256: audioPin.sha256.slice(2), recordingSha256: video.sha256.slice(2),
      startSample: 0, durationSamples: 6 * 48_000, mediaPolicyVersion: "song-clip/1",
      publicSong: { postId, manifestSha256: manifest.sha256, durationSamples: 1600 * 1152 },
      sourceBytes: video.byteLength, createdAt: start, uploadExpiresAt: start + day,
      expiresAt: start + 30 * day, attempts: 1, readyAt: start + i,
      renditionKey: "community-media/" + communityId + "/" + id + "/rendition",
      rendition: { sha256: video.sha256.slice(2), bytes: video.byteLength, durationMs: 6000,
        width: 320, height: 240, videoCodec: "h264", audioCodec: "aac" },
    };
    record.videoPost = { ...journal, ...await index(journal.postId, 1, videoManifest(record, config, journal)) };
    inserts.push(db.prepare(`INSERT INTO community_media
      (id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
      VALUES(?,?,?,?,1,'ready','public-feed',?,?,?)`)
      .bind(id, communityId, accountId, record.requestId, record.expiresAt, record.readyAt!, JSON.stringify(record)));
  }
  await runRetainedBatch(db, inserts);
  assert.equal(posts.size, 300);

  type Call = { id: number; method: string; params?: unknown[] };
  const confirmed = new Set<Hex>();
  const reply = async ({ method, params = [] }: Call) => {
    const target = params[0] as { address?: string; to?: string; data: Hex };
    if (method === "eth_blockNumber") return toHex(state.safe + 1n);
    if (method === "eth_getBlockByNumber") {
      const height = params[0] === "latest" ? state.safe + 1n :
        params[0] === "safe" ? state.safe : BigInt(String(params[0]));
      return { number: toHex(height), hash: blockHash(height), parentHash: blockHash(height - 1n),
        timestamp: toHex(state.safeTimestamp), transactions: [] };
    }
    if (method === "eth_getLogs" && target.address === postsContract) return [];
    if (method === "eth_getCode" && params[0] === postsContract) return code;
    if (method === "eth_getTransactionReceipt" && receipts.has(String(params[0])))
      return receipts.get(String(params[0]));
    if (method === "eth_call" && target.to === postsContract) {
      const call = decodeFunctionData({ abi: postsAbi, data: target.data });
      if (call.functionName === "directory")
        return encodeFunctionResult({ abi: postsAbi, functionName: "directory", result: config.directory });
      assert.equal(call.functionName, "getPost");
      confirmed.add(call.args[1]);
      return posts.get(call.args[1]);
    }
    return directory.client.request({ method, params } as never);
  };
  let latency = 0, active = 0;
  const counts = () => ({ sent: 0, calls: 0, returned: 0, answered: 0, peak: 0, receipts: 0 });
  let countsNow = counts();
  const send: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === gateway) {
      const bytes = files.get(url.pathname.split("/").at(-1)!);
      assert.ok(bytes, "unknown content");
      return new Response(bytes);
    }
    assert.equal(url.href, rpcUrl);
    const body = JSON.parse(String(init?.body)) as Call | Call[];
    const calls = Array.isArray(body) ? body : [body];
    countsNow.sent++;
    countsNow.calls += calls.length;
    countsNow.peak = Math.max(countsNow.peak, ++active);
    try {
      if (latency) await delay(latency);
      const answers = await Promise.all(calls.map(async (call) => ({
        jsonrpc: "2.0", id: call.id, result: await reply(call),
      })));
      countsNow.returned++;
      countsNow.answered += calls.length;
      countsNow.receipts += calls.filter(c => c.method === "eth_getTransactionReceipt").length;
      return Response.json(Array.isArray(body) ? answers : answers[0]);
    } finally {
      active--;
    }
  };
  return {
    config, deployment, send, songs: songs.slice(0, 100), clips: clips.slice(0, 20),
    measure() {
      assert.equal(active, 0);
      state.safe++;
      latency = 100;
      countsNow = counts();
      confirmed.clear();
    },
    counts: () => ({ ...countsNow, distinctPosts: confirmed.size }),
  };
}

test("first home page after quiet time or restart with 300 posts", { timeout: 180_000 }, async (t) => {
  const { db, media, dispose } = await communityRuntime({ installed: true });
  t.after(dispose);
  const f = await community(db);
  const { communityId, installationId, app } = f.config;
  const original = globalThis.fetch;
  globalThis.fetch = f.send;
  t.after(() => { globalThis.fetch = original; });
  const work: Promise<unknown>[] = [];
  let offset = 0;
  const now = () => Date.now() + offset;
  const env = {
    DB: db, MEDIA: media, COMMUNITY_NAME: app.label,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(f.deployment),
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1", communityId, installationId,
      deploymentDigest: hashJson(f.deployment),
      activities: { study: null, karaoke: null, dance: { kind: "private-v2", policyHash: h("8") } },
    }),
    // Public playback requires no private renderer or posting configuration.
    DANCE_PRIVATE_V2_INPUTS: { renderer: { fetch: async () => assert.fail("unexpected render") } },
    PUBLIC_RESULTS: createPublicResults(now),
    LIVE_WAIT_UNTIL: (task: Promise<unknown>) => { work.push(task); },
  } as unknown as CommunityEnv;
  const ask = (path: string, waitUntil = env.LIVE_WAIT_UNTIL) =>
    communityFetch(new Request(app.origin + path), { ...env, LIVE_WAIT_UNTIL: waitUntil });
  const settle = async () => {
    while (work.length) await Promise.all(work.splice(0));
  };
  const save = async () => {
    const store = env.PUBLIC_RESULTS!;
    const held = heldSongs(store, communityId);
    assert.ok(held && held !== "refused" && !held.feed.opened, "full song verification completed");
    assert.equal(await saveCheckedState({ store, db, bucket: media, communityId, now }), "saved");
    const saved = await loadCheckedState(media, communityId, () => {});
    assert.deepEqual(saved?.songs.posts.map(p => p.view.manifest.postId), f.songs);
    assert.deepEqual(saved?.clips.map(p => p.id), f.clips);
  };
  const check = async (path: string, started?: number) => {
    const response = await ask(path);
    const text = await response.text();
    const result = { path, ms: started === undefined ? 0 : Math.round(performance.now() - started), ...f.counts() };
    assert.equal(response.status, 200, path + " " + text.slice(0, 250));
    const page = JSON.parse(text);
    if (path === "/api/media/feed")
      assert.deepEqual(page.items.map((p: { id: string }) => p.id), f.clips);
    else
      assert.deepEqual(page.posts.map((p: { manifest: { postId: string } }) => p.manifest.postId), f.songs);
    return result;
  };
  const feeds = ["/api/feed", "/api/media/feed"];
  // First establish a real save with all the normal proofs. Only the elapsed
  // gaps are simulated. Timers inside the application keep ticking normally.
  for (const path of feeds) await check(path);
  await settle();
  await save();
  for (const minutes of [11, 1440, 0]) {
    offset += minutes * 60_000;
    if (!minutes) env.PUBLIC_RESULTS = createPublicResults(now);
    const store = env.PUBLIC_RESULTS!;
    assert.equal(heldSongs(store, communityId), undefined);
    assert.equal(store.peek("clips:" + communityId + ":20"), undefined);
    f.measure();
    const start = performance.now();
    // A visitor coincident with the service start check gets no head start.
    if (!minutes) work.push(warmBesideOpening()(
      () => openPublicPage(env), () => warmPublicResults(ask, feeds),
    ));
    const answers = await Promise.all(["/api/public/community", "/api/media/feed", "/api/feed"]
      .map(path => check(path, start)));
    const held = heldSongs(store, communityId);
    const opened = !!held && held !== "refused" && !!held.feed.opened;
    await settle();
    const total = { ms: Math.round(performance.now() - start), ...f.counts() };
    console.log("FEED_SAMPLE", JSON.stringify({ minutes, opened, answers, total }));
    for (const answer of answers) {
      assert.ok(answer.distinctPosts >= 120, "checked the saved posts before serving");
      assert.ok(answer.ms >= 100, "waited for the chain");
    }
    assert.ok(total.receipts >= 120, "full song and video proofs");
    await save();
  }
});

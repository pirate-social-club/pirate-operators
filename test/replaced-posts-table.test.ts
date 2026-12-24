// Every state of every post, with the network replacing its block in each.
//
// The posts of one kind run one after another on one site and with one publisher,
// so each also proves that the one before it did not keep the next from posting.
//
// Ways this can fail:
// - a post that the network left out never comes back, comes back with other
//   bytes, or is charged twice;
// - a post that stands in another block never finishes, because its record
//   names the old one;
// - a post that the contract refuses in its new place reads as published for
//   ever, or stays open;
// - a withdrawn video stays public because its removal was lost or refused;
// - any of these only works in the process that made the post;
// - the nonce of any of them stays taken;
// - a post whose nonce another one took between its signature and its claim
//   stays in processing, is posted twice, or keeps its fee held;
// - after a return from a copy, a removal that the chain already has never ends;
// - a removal that was paid for and not recorded, and that the contract then
//   refuses in another block, keeps the first cost and can never be settled;
// - a returned copy that knows a refused removal, and not the one after it, is
//   done although a file of the video is still stored;
// - a post is lost after its fee was settled and before its record says that it
//   is there, because a file could not be read or removed meanwhile;
// - a video that its author withdrew before it was seen on the chain keeps its
//   nonce, or shows on the site while its bytes go out once more;
// - a song that was sent before the owner renewed the permission does the same;
// - a song that never reached the chain goes out although its public files are
//   gone, and makes the feed unreadable, or never goes out once they are back;
// - it waits although only its sound is missing or slow, which the feed does not
//   read;
// - its files were in a bucket that is gone for good, and it waits for ever,
//   shows to anyone, stops the feed, or cannot be posted again by its author.
//   The same if the owner has renewed the permission, if the site stops between
//   its end and its last send, or if the chain already has it;
// - a refused post of an earlier configuration ends while its refusal can still
//   be replaced, and nobody looks after its nonce any more.
//
// One state is not here: the catalogue had committed the song, and its answer
// was lost as well. Only the recognition service can end that one.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { keccak256, parseTransaction, type Address, type Hex } from "viem";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { VIDEO_PIN_PATH } from "../packages/community-media/video-pin.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { danceCommand } from "../packages/dance-chain/v2/wire.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { restoreReplacedPosts } from "../services/replaced-posts.ts";
import { clipHost, clipSong } from "./fixtures/published-clips.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

const verifier = "0x000000000000000000000000000000000000d202" as Address;
const CARRIES_OUT = "0x00", REFUSES = "0x60006000fd";
type Replay = { transactionHash: Hex; signedTransaction: Hex };
type Operation = { prepared_json: string; operation_id: string };
type Video = {
  state: string;
  videoPost?: { postId: Hex; transactionHash?: Hex; removed?: boolean; operation?: Operation & { retryAt: number | null; revertedHash?: Hex };
    hide?: Operation & { retryAt: number | null }; hideHistory?: { reason: string }[] };
};
const replayOf = (operation: Operation): Replay => JSON.parse(operation.prepared_json).replay;

async function site(t: TestContext, { nativeOriginal = true, ownerWindowSeconds }: { nativeOriginal?: boolean; ownerWindowSeconds?: number } = {}) {
  const f = await web2FirstSongFixture({ http: true, localStorage: true, authorizationVersion: 2, nativeOriginal, ownerWindowSeconds, song: clipSong, allowsDerivatives: true,
    // Every row mines hundreds of blocks, and the site reads its registration again and again.
    historyLimit: 20_000,
    limits: { songs: 30, pinAdds: 300, pinBytes: String(1024 ** 3), recognitionRequests: 300, postFeeWei: "9000000000000000" } });
  t.after(f.close);
  const said: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { said.push(String(line)); });
  t.mock.method(console, "error", (line: unknown) => { said.push(String(line)); });
  const { chain, effects } = f, { env, db, deployment } = f.application, { client } = chain,
    { communityId, postsContract } = chain.current(), author = await f.login(),
    transport = env.CATALOG_TRANSPORT!, waiting: object[] = [];
  Object.assign(env, { JOBS: { send: async (job: object) => { waiting.push(job); } } });
  // What a process keeps in memory hangs on this object.
  let live = env;
  const mine = (blocks = "0x100") => chain.mine({ method: "anvil_mine", params: [blocks, "0x0"] });
  const deliver = (body: object) =>
    communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, live);
  /** The pauses before anything is sent or looked at again are over. */
  const minutesPass = () => db.batch([
    db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'outdated-resend:%'"),
    // Between the two looks at the files of a lost bucket.
    db.prepare(`UPDATE transaction_guards SET guard_id=substr(guard_id,1,length(guard_id)-13)||(CAST(substr(guard_id,-13) AS INTEGER)-300000)
      WHERE guard_id LIKE 'files-unread:%'`),
    // A run that failed keeps its lease for three minutes. The tick holds a song
    // of a lost bucket for longer than its two looks take.
    db.prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE phase NOT IN ('published','failed') AND COALESCE(lease_token,'') NOT LIKE 'files-lost:%'"),
    ...["operation", "hide"].map((key) => db.prepare(
      `UPDATE community_media SET body=json_replace(body,'$.videoPost.${key}.retryAt',1) WHERE json_type(body,'$.videoPost.${key}.retryAt')='integer'`)),
  ]);
  const posting = () => firstSongRuntime(env, chain.current(), async () => chain.current(), deployment).posting;
  /** Lets the site work until `over`. With `quiet`, only its tick works. */
  const settle = async (what: string, over: () => Promise<unknown>, quiet = false) => {
    let errors: string[] = [];
    for (let run = 0; run < 14; run++) {
      if (await over()) return;
      await minutesPass();
      errors = await communityScheduled(live).then(() => [], (error: unknown) =>
        (error instanceof AggregateError ? error.errors : [error]).map((each) => String(each instanceof Error ? each.stack : each).slice(0, 500)));
      const jobs = waiting.splice(0);
      if (!quiet) for (const job of jobs) await deliver(job);
      await mine("0x40");
    }
    assert.fail(`${what} does not end: ${errors.join("\n")}\n${said.slice(-6).join("\n")}`);
  };
  /** A new process knows only the database. */
  const restart = () => { live = new Proxy(env, {}); };
  const receipt = (hash: Hex) => client.getTransactionReceipt({ hash }).catch(() => null);
  const mark = async () => {
    await chain.holdSafe();
    return chain.rpc("evm_snapshot", []);
  };
  const undo = async (snapshot: unknown) => {
    assert.equal(await chain.rpc("evm_revert", [snapshot]), true);
    waiting.length = 0;
    await mine();
  };
  /** Without the gateway: the network does this, not the site. */
  const include = async (raw: Hex) => {
    const hash = await client.sendRawTransaction({ serializedTransaction: raw });
    return client.waitForTransactionReceipt({ hash });
  };

  // Songs. Each stops where the row says.
  const operation = async (id: string) => (await db.prepare(
    `SELECT e.operation_id,e.status,e.result_json,e.prepared_json,r.status AS fee,r.actual FROM external_operations e
     LEFT JOIN spending_reservations r ON r.reservation_id=e.operation_id||':fee' AND r.asset='post_fee_wei' WHERE e.job_id=? AND e.step='publication'`,
  ).bind(id).first<Operation & { status: string; result_json: string; fee: string; actual: string }>())!;
  const phase = async (id: string) => (await loadJob(db, id)).phase;
  const view = async (id: string) => {
    const response = await f.application.fetch(`/api/jobs/${id}`, { headers: { cookie: author.cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as { phase: string; errorCode: string | null };
  };
  const stopped = new Error("this is the state");
  type SongState = "sent and not confirmed" | "catalogue entry not asked for" | "catalogue silent" | "stopped before the last write" | "published";
  const song = async (state: SongState) => {
    let id = "", snapshot: unknown;
    const run = f.publish(author, {
      stopWhenPostUnconfirmed: state === "sent and not confirmed",
      async deliver(job, work) {
        id = job;
        if (await phase(job) === "publication" && snapshot === undefined) {
          snapshot = await mark();
          if (state === "sent and not confirmed") chain.dropNextBroadcast();
        }
        if (await phase(job) === "catalog_confirm" && state === "catalogue entry not asked for") throw stopped;
        if (state === "catalogue silent")
          env.CATALOG_TRANSPORT = async (request) => {
            if (new URL(request.url).pathname !== "/v1/reservations/commit") return transport(request);
            throw stopped;
          };
        await work();
        const kept = await db.prepare("SELECT state FROM publication_catalog_obligations WHERE job_id=?").bind(job).first<string>("state");
        if (state === "catalogue silent" && kept === "receipt") throw stopped;
      },
    });
    await run.catch((error: unknown) => { if (error !== stopped) throw error; });
    env.CATALOG_TRANSPORT = transport;
    if (state === "stopped before the last write")
      await db.prepare("UPDATE publication_jobs SET phase='catalog_confirm',due_at=0,progress_json=json_remove(progress_json,'$.catalog_confirm') WHERE job_id=?").bind(id).run();
    waiting.length = 0;
    return { id, snapshot, hash: replayOf(await operation(id)).transactionHash, raw: replayOf(await operation(id)).signedTransaction };
  };
  const published = async (id: string) => {
    assert.equal((await view(id)).phase, "published");
    const { status, result_json, prepared_json, fee, actual } = await operation(id), included = await receipt(replayOf({ prepared_json, operation_id: "" }).transactionHash);
    assert.deepEqual([status, fee, actual], ["confirmed", "settled", (included!.gasUsed * included!.effectiveGasPrice).toString()]);
    assert.equal(JSON.parse(result_json).blockHash, included!.blockHash);
  };

  // Videos and their removal.
  const { unposted, installPolicy } = await (async () => {
    chain.releaseSafe();
    await f.publish(author);
    waiting.length = 0;
    return clipHost(f);
  })();
  const video = async (id: string) =>
    JSON.parse((await db.prepare("SELECT body FROM community_media WHERE id=?").bind(id).first<string>("body"))!) as Video;
  const show = async (id: string) => {
    for (let run = 0; run < 4 && (await video(id)).state !== "ready"; run++) {
      await deliver({ kind: "community-media/1", communityId, mediaId: id });
      await mine("0x2");
    }
  };
  /** Without `signs` nothing is there to remove yet. */
  const withdraw = async (id: string, signs = true) => {
    const response = await author.write(`/api/media/${id}`, "DELETE", "");
    assert.equal(response.status, 200, await response.clone().text());
    // The answer does not wait for the chain.
    for (let look = 0; signs && look < 100 && !(await video(id)).videoPost?.hide; look++) await new Promise((resolve) => setTimeout(resolve, 100));
    await mine("0x2");
  };
  /** The site stopped after it had signed this post and before it claimed the
   * nonce, so another post can take it. `noted`: it had noted a send already. */
  const unclaim = async (hash: Hex, id?: string, noted = true) => {
    await db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'publisher:%' AND substr(guard_id,-66)=?").bind(hash).run();
    if (id && !noted)
      await db.prepare("UPDATE community_media SET body=json_set(body,'$.videoPost.operation.retryAt',json('null')) WHERE id=?").bind(id).run();
  };
  /** No public file can be read once a post has been sent from here on. */
  const unreadable = () => {
    const sent = effects.broadcasts, { contents } = chain;
    contents.get = (cid) => effects.broadcasts > sent ? undefined : Map.prototype.get.call(contents, cid);
    return () => { contents.get = Map.prototype.get; };
  };
  /** The storage does not confirm that it removed a file. */
  const unremovable = () => {
    const service = env.COMMUNITY_PIN_SERVICE!;
    env.COMMUNITY_PIN_SERVICE = { async fetch(request: Request) {
      if (new URL(request.url).pathname !== VIDEO_PIN_PATH) return service.fetch(request as never);
      const body = new Uint8Array(await request.clone().arrayBuffer()), length = new DataView(body.buffer).getUint32(0),
        { message } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
      return message.action === "pin" ? service.fetch(request as never) : new Response(null, { status: 503 });
    } } as unknown as Fetcher;
    return () => { env.COMMUNITY_PIN_SERVICE = service; };
  };
  const feeOf = (each: Operation) => db.prepare("SELECT status FROM spending_reservations WHERE reservation_id=?")
    .bind(each.operation_id + ":fee").first<string>("status");
  /** What a visitor gets: whether the feed has the video, and its playback. */
  const seen = async (id: string) => {
    const feed = await f.application.fetch("/api/media/feed");
    assert.equal(feed.status, 200, await feed.clone().text());
    const { items } = await feed.json() as { items: { id: string }[] };
    return [items.some((item) => item.id === id), (await f.application.fetch(`/api/media/${id}/playback`)).status];
  };
  const fees = async (id: string) => {
    const { operation, unsentCreate } = (await video(id)).videoPost! as { operation?: Operation; unsentCreate?: Operation };
    const actual = (each?: Operation) => each && db.prepare("SELECT actual FROM spending_reservations WHERE reservation_id=? AND status='settled'")
      .bind(each.operation_id + ":fee").first<string>("actual");
    return [await actual(unsentCreate), await actual(operation)];
  };
  /** 0 while the chain does not have the video at all. */
  const revision = async (id: string) => client.readContract({ address: postsContract, abi: postsAbi, functionName: "getPost",
    args: [communityId, (await video(id)).videoPost!.postId] }).then((post) => post.revision, (error: unknown) => {
    if (String(error).includes("UnknownPost")) return 0n;
    throw error;
  });

  // A command of the Dance contract, journaled as sendDanceCommand does it.
  await chain.rpc("anvil_setCode", [verifier, CARRIES_OUT]);
  let commands = 0;
  const dance = async (confirmed: boolean) => {
    const address = web2Publisher.address.toLowerCase() as Address, nonce = await client.getTransactionCount({ address });
    const { data } = danceCommand({ chainId: 6343n, verifier, communityId }, "bindIdentity", address, hashText(`command ${commands++}`), {
      expectedOwnerEpoch: 1n, expectedConfigurationRevision: BigInt(chain.current().configurationRevision), accountCommitment: hashText("account"),
      wallet: web2Other.address, expectedIdentityEpoch: 0n, sourceGroupId: hashText("source"), sourceBindingGroupEpoch: 0n, sourceCurrentGroupEpoch: 0n,
      destinationGroupId: hashText("destination"), destinationGroupEpoch: 0n, createSingleton: true, active: true,
    });
    const payload = { publisher: address, verifier, data }, id = hashJson(payload),
      raw = await web2Publisher.signTransaction({ type: "legacy", chainId: 6343, nonce, to: verifier, data, gas: 200_000n, gasPrice: await client.getGasPrice(), value: 0n }),
      hash = keccak256(raw);
    await db.batch([
      publisherNonce(db.withSession("first-primary"), address, nonce).claim(hash, "exclusive"),
      db.prepare("INSERT INTO dance_outbox(command_id,community_id,subject_id,kind,payload_json,local_integrity_hash,status) VALUES(?,?,?,'canonical_v2',?,?,?)")
        .bind(id, communityId, id, canonical(payload), id, confirmed ? "latest" : "unknown"),
      db.prepare("INSERT INTO dance_transaction_attempts(attempt_id,command_id,nonce,raw_transaction,transaction_hash) VALUES(?,?,?,?,?)")
        .bind(id, id, String(nonce), raw, hash),
    ]);
    if (confirmed) await include(raw);
    return { id, raw, hash };
  };
  const danceState = (id: string) => db.prepare("SELECT status FROM dance_outbox WHERE command_id=?").bind(id).first<string>("status");
  const settleDance = async (what: string, over: () => Promise<unknown>) => {
    for (let run = 0; run < 4; run++) {
      if (await over()) return;
      await minutesPass();
      await restoreReplacedPosts(posting(), { danceVerifier: verifier });
      await mine("0x40");
    }
    assert.fail(`${what} does not end`);
  };
  /** Every post was looked after. */
  const quiet = async () => {
    chain.releaseSafe();
    await mine();
    for (let run = 0; run < 3; run++) await restoreReplacedPosts(posting(), { danceVerifier: verifier, history: async () => [] });
    // The last nonce this site knows. A returned copy does not know the later ones.
    const claims = (await db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'publisher:%:nonce:%'").all<{ guard_id: string }>()).results,
      next = 1 + Math.max(...claims.map(({ guard_id }) => Number(guard_id.split(":").at(-2)))),
      guards = (await db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'settled-posts:%'").all<{ guard_id: string }>()).results;
    assert.deepEqual(guards.map(({ guard_id }) => Number(guard_id.split(":").at(-1))), [next]);
    const before = chain.rpcMethods.length;
    await restoreReplacedPosts(posting(), { danceVerifier: verifier });
    assert.equal(chain.rpcMethods.length, before, "a settled site asks the chain nothing");
  };
  return { f, chain, effects, client, db, minutesPass, settle, settleDance, restart, receipt, deliver, mark, undo, include, mine, song, phase, view, published,
    operation, unposted, installPolicy, unclaim, fees, unreadable, unremovable, feeOf, seen, author, communityId, video, show, withdraw, revision, dance, danceState, quiet };
}

const songStates = ["sent and not confirmed", "catalogue entry not asked for", "catalogue silent", "stopped before the last write", "published"] as const;

type Site = Awaited<ReturnType<typeof site>>;
const back = async (s: Site, hash: Hex) => (await s.receipt(hash))?.status === "success";
/** Nothing is left behind, and nothing holds up the next post. */
const ended = async (s: Site) => {
  await s.quiet();
  assert.equal(await s.phase((await s.song("published")).id), "published", "and the next song is posted");
};
/** The network takes the posts in where the contract refuses them. Before a
 * community's registration or activation is there it refuses every post. */
const refuse = async (s: Site, snapshot: unknown, raws: Hex[]) => {
  const { chain } = s, { postsContract } = chain.current();
  await s.undo(snapshot);
  const code = await chain.rpc("eth_getCode", [postsContract, "latest"]);
  await chain.rpc("anvil_setCode", [postsContract, REFUSES]);
  for (const raw of raws) assert.equal((await s.include(raw)).status, "reverted");
  await chain.rpc("anvil_setCode", [postsContract, code]);
  await s.mine();
  chain.releaseSafe();
};

test("a song that the network left out or moved comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const state of songStates) {
    const { id, hash, raw, ...first } = await s.song(state), open = state === "sent and not confirmed";
    let { snapshot } = first;
    const again = async () => {
      await s.undo(snapshot);
      assert.equal(await s.receipt(hash), null);
      if (!open) assert.equal((await s.view(id)).phase, "publication", `${state}: its author does not read that it is posted`);
      snapshot = await s.mark();
    };
    if (!open) {
      await again();
      await s.settle(`${state}, lost`, () => back(s, hash), true);
      await again();
      s.restart();
      await s.settle(`${state}, lost before a restart`, () => back(s, hash), true);
      await again();
    }
    // At last the network itself puts it into another block.
    if (state !== "sent and not confirmed") await s.include(raw);
    await s.mine();
    if (state === "published") await s.settle(`${state}, moved`, async () =>
      JSON.parse((await s.operation(id)).result_json).blockHash === (await s.receipt(hash))!.blockHash);
    await s.settle(state, async () => await s.phase(id) === "published");
    await s.settle(`${state}, its receipt`, async () =>
      (await s.operation(id)).actual === String((await s.receipt(hash))!.gasUsed * (await s.receipt(hash))!.effectiveGasPrice), true);
    await s.published(id);
  }
  await ended(s);
});

test("a video that the network left out comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const state of ["sent", "shown"] as const) {
    const id = await s.unposted();
    let snapshot = await s.mark();
    if (state === "sent") chain.dropNextBroadcast();
    await s.show(id);
    const { hash } = { hash: replayOf((await s.video(id)).videoPost!.operation!).transactionHash };
    for (const restarted of state === "sent" ? [false] : [false, true]) {
      await s.undo(snapshot);
      snapshot = await s.mark();
      if (restarted) s.restart();
      await s.settle(`a video that was ${state}`, async () => await back(s, hash) && (await s.video(id)).state === "ready");
    }
    assert.equal(await s.revision(id), 1n);
  }
  await ended(s);
});

test("a removal that the network left out comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const [state, both, dropped] of [
    ["its removal sent", false, true], ["its removal finished", false, false],
    ["video and removal lost, removal sent", true, true], ["video and removal lost, removal finished", true, false],
  ] as const)
    for (const restarted of [false, true]) {
      const id = await s.unposted();
      let snapshot = await s.mark();
      await s.show(id);
      if (!both) snapshot = await s.mark();
      if (dropped) chain.dropNextBroadcast();
      await s.withdraw(id);
      // The first sweep sends the removal, and the next one confirms it.
      if (!dropped) await s.settle(`${state}: at first`, async () => (await s.video(id)).videoPost!.removed);
      await s.undo(snapshot);
      if (restarted) s.restart();
      await s.settle(state, async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
      assert.equal((await s.video(id)).videoPost!.hideHistory, undefined, "nothing was signed again");
    }
  await ended(s);
});

test("a Dance command that the network left out comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const confirmed of [false, true]) {
    let snapshot = await s.mark();
    const { id, hash } = await s.dance(confirmed);
    for (const restarted of [false, true]) {
      await s.undo(snapshot);
      snapshot = await s.mark();
      if (restarted) s.restart();
      await s.settleDance("a Dance command", async () => await back(s, hash) && await s.danceState(id) === "latest");
    }
  }
  await ended(s);
});

test("a song that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const [index, state] of songStates.entries()) {
    const { id, raw, snapshot } = await s.song(state);
    await refuse(s, snapshot, [raw]);
    if (state !== "sent and not confirmed") assert.equal((await s.view(id)).phase, "publication", state);
    if (index % 2) s.restart();
    await s.settle(`${state}, refused`, async () => await s.phase(id) === "failed");
    const { phase, errorCode } = await s.view(id);
    assert.deepEqual([phase, errorCode], ["failed", "publication_configuration_outdated"], state);
    const { status, fee, actual } = await s.operation(id), { gasUsed, effectiveGasPrice } = (await s.receipt(keccak256(raw)))!;
    assert.deepEqual([status, fee, actual], ["failed", "settled", (gasUsed * effectiveGasPrice).toString()], state);
  }
  await ended(s);
});

test("a video that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const state of ["sent", "shown", "removal sent", "removed"] as const) {
    const id = await s.unposted(), snapshot = await s.mark();
    if (state === "sent") chain.dropNextBroadcast();
    await s.show(id);
    if (state === "removal sent" || state === "removed") await s.withdraw(id);
    if (state === "removed") await s.settle("a removal, at first", async () => (await s.video(id)).videoPost!.removed);
    const { operation, hide } = (await s.video(id)).videoPost!;
    await refuse(s, snapshot, [operation!, ...(hide ? [hide] : [])].map((each) => replayOf(each).signedTransaction));
    await s.settle(`a video, ${state}, refused`, async () => (await s.video(id)).videoPost!.operation!.revertedHash);
    assert.equal((await s.video(id)).state, hide ? "withdrawn" : "expired");
    assert.equal(await s.revision(id), 0n);
  }
  await ended(s);
});

test("a removal that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  // Only the removal is refused: the video is still there and has to go.
  for (const finished of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const snapshot = await s.mark();
    await s.withdraw(id);
    if (finished) await s.settle("a removal, at first", async () => (await s.video(id)).videoPost!.removed);
    await refuse(s, snapshot, [replayOf((await s.video(id)).videoPost!.hide!).signedTransaction]);
    assert.equal(await s.revision(id), 1n);
    await s.settle("a refused removal", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
    assert.deepEqual((await s.video(id)).videoPost!.hideHistory?.map(({ reason }) => reason), ["reverted"]);
  }
  await ended(s);
});

test("a Dance command that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const confirmed of [false, true]) {
    const snapshot = await s.mark(), { id, raw } = await s.dance(confirmed);
    await s.undo(snapshot);
    await chain.rpc("anvil_setCode", [verifier, REFUSES]);
    assert.equal((await s.include(raw)).status, "reverted");
    await chain.rpc("anvil_setCode", [verifier, CARRIES_OUT]);
    await s.mine();
    chain.releaseSafe();
    await s.settleDance("a refused Dance command", async () => await s.danceState(id) === "canceled");
  }
  await ended(s);
});

test("a post whose nonce the removal of another video took comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain, db } = s;
  /** Another video, and the wish to remove it at once after the next post. */
  const shown = async () => {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    assert.equal(await s.revision(id), 1n);
    return id;
  };
  const gone = async (id: string) => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed;
  for (const noted of [false, true])
    for (const outdated of [false, true]) {
      const old = await shown(), id = await s.unposted(), what = `a video, ${noted ? "" : "not "}noted${outdated ? ", outdated" : ""}`;
      chain.dropNextBroadcast();
      await s.show(id);
      const first = (await s.video(id)).videoPost!.operation!;
      await s.unclaim(replayOf(first).transactionHash, id, noted);
      await s.withdraw(old);
      if (outdated) {
        await chain.nextRevision();
        s.installPolicy(chain.current().configurationRevision);
      }
      s.restart();
      await s.settle(`${what}: the removal`, () => gone(old));
      if (outdated) {
        await s.settle(what, async () => (await s.video(id)).state === "expired" && (await s.video(id)).videoPost!.removed);
        assert.equal(await s.revision(id), 0n);
        continue;
      }
      await s.settle(what, async () => (await s.video(id)).state === "ready");
      assert.equal(await s.revision(id), 1n);
      const { gasUsed, effectiveGasPrice } = (await s.receipt(replayOf((await s.video(id)).videoPost!.operation!).transactionHash))!;
      assert.deepEqual(await s.fees(id), ["0", (gasUsed * effectiveGasPrice).toString()], "only the one that was sent is paid for");
      assert.equal(await s.receipt(replayOf(first).transactionHash), null);
      await s.withdraw(id);
      await s.settle(`${what}: and it can be removed`, () => gone(id));
    }

  const old = await shown(), song = await s.song("sent and not confirmed");
  await s.unclaim(song.hash);
  await s.withdraw(old);
  await s.settle("the removal", () => gone(old));
  await s.settle("a song", async () => await s.phase(song.id) === "failed");
  assert.equal((await s.view(song.id)).errorCode, "publication_nonce_taken");
  const { status, fee, actual } = await s.operation(song.id);
  assert.deepEqual([status, fee, actual], ["failed", "settled", "0"]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM spending_reservations WHERE asset='post_fee_wei' AND status='reserved'").first<number>("n")), 0);
  await ended(s);
});

test("a removal that the chain has and a returned copy does not know comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { db } = s;
  for (const withdrawn of [true, false]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const row = (await db.prepare("SELECT * FROM community_media WHERE id=?").bind(id).first<Record<string, string | number>>())!;
    await s.withdraw(id);
    await s.settle("the removal, at first", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
    const hide = (await s.video(id)).videoPost!.hide!;
    // The copy is older than the signed removal.
    const record = { ...JSON.parse(String(row.body)), ...(withdrawn ? { state: "withdrawn", erasePending: true } : {}) },
      columns = Object.entries({ ...row, state: record.state, body: JSON.stringify(record) }).filter(([name]) => name !== "id");
    await db.batch([
      db.prepare(`UPDATE community_media SET ${columns.map(([name]) => `${name}=?`).join(",")} WHERE id=?`).bind(...columns.map(([, value]) => value), id),
      db.prepare("DELETE FROM transaction_guards WHERE substr(guard_id,-66)=?").bind(replayOf(hide).transactionHash),
    ]);
    s.restart();
    const sent = s.effects.broadcasts;
    if (!withdrawn) assert.equal((await s.author.write(`/api/media/${id}`, "DELETE", "")).status, 200);
    await s.settle(`a returned copy, ${withdrawn ? "withdrawn before" : "removed after"}`, async () => {
      const { videoPost, erasePending } = await s.video(id) as Video & { erasePending?: boolean };
      return videoPost!.removed && erasePending === false;
    });
    assert.equal(s.effects.broadcasts, sent, "nothing is signed or sent again");
    assert.equal(await s.revision(id), 2n);
  }
  await ended(s);
});

test("a video that was paid for and not recorded when its block went comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const restarted of [false, true]) {
    const id = await s.unposted(), snapshot = await s.mark(), readable = s.unreadable();
    await s.show(id);
    const { operation, transactionHash } = (await s.video(id)).videoPost!, hash = replayOf(operation!).transactionHash;
    assert.deepEqual([(await s.video(id)).state, transactionHash, await s.feeOf(operation!)], ["publishing", undefined, "settled"]);
    await s.undo(snapshot);
    assert.equal(await s.receipt(hash), null);
    if (restarted) s.restart();
    await s.settle("the paid video", () => back(s, hash));
    readable();
    await s.settle("the paid video, shown", async () => (await s.video(id)).state === "ready");
    assert.equal(await s.revision(id), 1n);
  }
  await ended(s);
});

test("a removal that was paid for and not recorded when its block went comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const restarted of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    const snapshot = await s.mark(), removable = s.unremovable();
    await s.withdraw(id);
    const hide = (await s.video(id)).videoPost!.hide!;
    await s.settle("the fee of a removal", async () => await s.feeOf(hide) === "settled");
    assert.notEqual((await s.video(id)).videoPost!.removed, true);
    await s.undo(snapshot);
    assert.equal(await s.revision(id), 1n);
    if (restarted) s.restart();
    await s.settle("the paid removal", async () => await s.revision(id) === 2n);
    removable();
    await s.settle("the paid removal, recorded", async () => (await s.video(id)).videoPost!.removed);
    assert.equal((await s.video(id)).videoPost!.hideHistory, undefined, "nothing was signed again");
  }
  await ended(s);
});

test("a video that its author withdrew while it was lost fills its nonce and never shows", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const included of [false, true]) {
    const id = await s.unposted(), snapshot = await s.mark();
    if (!included) chain.dropNextBroadcast();
    // Included, its first delivery already finds it.
    await (included ? s.deliver({ kind: "community-media/1", communityId: s.communityId, mediaId: id }).then(() => {}) : s.show(id));
    const hash = replayOf((await s.video(id)).videoPost!.operation!).transactionHash;
    assert.equal(!!(await s.receipt(hash)), included);
    // The site has seen this one, and then its block is replaced.
    if (included) { await s.mine("0x2"); await s.undo(snapshot); }
    assert.equal((await s.video(id)).videoPost!.transactionHash, included ? hash : undefined);
    await s.withdraw(id, false);
    s.restart();
    let filled = 0;
    await s.settle("a withdrawn video", async () => {
      assert.deepEqual(await s.seen(id), [false, 410], "no visitor sees it");
      const revision = await s.revision(id);
      if (revision === 1n) filled++;
      return revision === 2n && (await s.video(id)).videoPost!.removed;
    });
    assert.ok(filled > 0, "its bytes did fill the nonce before the removal");
    assert.equal(await back(s, hash), true);
    assert.equal((await s.video(id)).state, "withdrawn");
  }
  await ended(s);
});

test("a song that was lost when the owner renewed the permission comes to its end", { timeout: 600_000 }, async (t) => {
  // The fixture's installed original names the first permission, and only an
  // upgrade of the host replaces it. Without it, a renewal is enough.
  const s = await site(t, { nativeOriginal: false, ownerWindowSeconds: 120 }), { expiresAt } = s.f.application.grant,
    { id, hash } = await s.song("sent and not confirmed"), left = expiresAt * 1000 - Date.now();
  assert.ok(left > 0, "SETUP TOO SLOW: the song was lost only after the end. Nothing was tested.");
  // The next permission starts where this one ends.
  await new Promise((resolve) => setTimeout(resolve, left + 1000));
  await s.f.installOwnerWindow({ validFrom: expiresAt, expiresAt: expiresAt + 3600 });
  s.restart();
  await s.settle("the song of the earlier permission", () => back(s, hash));
  // Its own run refuses the new permission, so its catalogue entry stays open.
  await s.settle("its record", async () => (await s.operation(id)).status === "confirmed");
  assert.equal((await s.view(id)).errorCode, "publication_outdated_posted");
  const { status, fee } = await s.operation(id);
  assert.deepEqual([status, fee], ["confirmed", "settled"]);
  await ended(s);
});

test("a removal that was paid for and not recorded, and then refused, comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const restarted of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const snapshot = await s.mark(), removable = s.unremovable();
    await s.withdraw(id);
    const hide = (await s.video(id)).videoPost!.hide!, paid = () => s.db.prepare("SELECT actual FROM spending_reservations WHERE reservation_id=?")
      .bind(hide.operation_id + ":fee").first<string>("actual");
    await s.settle("the fee of a removal", async () => await s.feeOf(hide) === "settled");
    assert.notEqual((await s.video(id)).videoPost!.removed, true);
    const first = await paid();
    await refuse(s, snapshot, [replayOf(hide).signedTransaction]);
    if (restarted) s.restart();
    removable();
    await s.settle("the refused removal", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
    const refusal = (await s.receipt(replayOf(hide).transactionHash))!, cost = (refusal.gasUsed * refusal.effectiveGasPrice).toString();
    assert.equal(refusal.status, "reverted");
    assert.notEqual(cost, first, "the two blocks cost something different");
    assert.equal(await paid(), cost, "the owner's limit counts what the chain charged");
  }
  await ended(s);
});

test("a returned copy that knows only a refused removal is done once the files are removed", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { db } = s, id = await s.unposted();
  await s.show(id);
  await s.mine();
  const snapshot = await s.mark();
  await s.withdraw(id);
  const refused = (await s.video(id)).videoPost!.hide!;
  await refuse(s, snapshot, [replayOf(refused).signedTransaction]);
  const row = (await db.prepare("SELECT * FROM community_media WHERE id=?").bind(id).first<Record<string, string | number>>())!,
    { results: settled } = await db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'settled-posts:%'").all<{ guard_id: string }>();
  assert.notEqual(JSON.parse(String(row.body)).videoPost.removed, true);
  await s.settle("the next removal", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
  const next = (await s.video(id)).videoPost!.hide!;
  assert.notEqual(replayOf(next).transactionHash, replayOf(refused).transactionHash);
  // The copy is older than the second signed removal.
  const columns = Object.entries(row).filter(([name]) => name !== "id");
  await db.batch([
    db.prepare(`UPDATE community_media SET ${columns.map(([name]) => `${name}=?`).join(",")} WHERE id=?`).bind(...columns.map(([, value]) => value), id),
    db.prepare("DELETE FROM transaction_guards WHERE substr(guard_id,-66)=?").bind(replayOf(next).transactionHash),
    db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'settled-posts:%'"),
    ...settled.map(({ guard_id }) => db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1)").bind(guard_id)),
  ]);
  s.restart();
  const sent = s.effects.broadcasts, removable = s.unremovable();
  let looks = 0;
  await s.settle("a removal without its files", async () => {
    assert.notEqual((await s.video(id)).videoPost!.removed, true, "a file is still stored");
    return ++looks > 4;
  });
  removable();
  await s.settle("a removal with its files", async () => {
    const { videoPost, erasePending } = await s.video(id) as Video & { erasePending?: boolean };
    return videoPost!.removed && erasePending === false;
  });
  assert.equal(s.effects.broadcasts, sent, "nothing is signed or sent again");
  assert.equal(await s.revision(id), 2n);
  // The copy does not know the last nonce that the chain has used. After the
  // next song it does, and then nothing is left behind.
  assert.equal(await s.phase((await s.song("published")).id), "published", "and the next song is posted");
  await s.quiet();
});

test("a refused post of earlier settings ends only once its refusal is safe", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const kind of ["song", "video", "removal"] as const) {
    let id = "", raw: Replay;
    if (kind === "song") {
      ({ id } = await s.song("sent and not confirmed"));
      raw = replayOf(await s.operation(id));
    } else {
      id = await s.unposted();
      if (kind === "removal") await s.show(id);
      chain.dropNextBroadcast();
      await (kind === "video" ? s.show(id) : s.withdraw(id));
      const { operation, hide } = (await s.video(id)).videoPost!;
      raw = replayOf(kind === "video" ? operation! : hide!);
    }
    chain.releaseSafe();
    await chain.nextRevision();
    s.installPolicy(chain.current().configurationRevision);
    await s.mine();
    const snapshot = await s.mark(), hash = raw.transactionHash;
    const over = async () => {
      if (kind === "song") return await s.phase(id) === "failed";
      const { state, videoPost } = await s.video(id);
      return kind === "video" ? state === "expired" : !!videoPost!.hideHistory;
    };
    await s.settle(`a ${kind} of earlier settings`, async () => (await s.receipt(hash))?.status === "reverted");
    let looks = 0;
    await s.settle(`a refused ${kind}, not safe`, async () => {
      assert.equal(await over(), false, `a ${kind} ended although its refusal can still go`);
      return ++looks > 3;
    });
    await s.undo(snapshot);
    assert.equal(await s.receipt(hash), null);
    s.restart();
    await s.settle(`a refused ${kind}, lost`, async () => (await s.receipt(hash))?.status === "reverted");
    chain.releaseSafe();
    await s.settle(`a refused ${kind}, safe`, over);
    if (kind !== "removal") continue;
    await s.settle("the next removal", async () => {
      assert.deepEqual(await s.seen(id), [false, 410], "the site shows it to nobody meanwhile");
      return await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed;
    });
  }
  await ended(s);
});

const feedOf = async (s: Site) => {
  const response = await s.f.application.fetch("/api/feed");
  assert.equal(response.status, 200, await response.clone().text());
  return response.text();
};
const publicationOf = async (s: Site, id: string) => (JSON.parse((await s.db
  .prepare("SELECT request_json FROM external_operations WHERE job_id=? AND step='publication'").bind(id).first<string>("request_json"))!) as {
    publication: { manifestURI: string; postId: Hex } }).publication;

for (const state of ["lost", "lost, with the site stopped before its last send", "lost, under an earlier permission", "never sent", "on the chain already"] as const)
  test(`a song whose bucket is gone ends: ${state}`, { timeout: 600_000 }, async (t) => {
    const earlier = state === "lost, under an earlier permission",
      s = await site(t, earlier ? { nativeOriginal: false, ownerWindowSeconds: 120 } : {}), { chain } = s,
      { expiresAt } = s.f.application.grant, { id, hash, raw } = await s.song("sent and not confirmed"),
      { postId } = await publicationOf(s, id), sent = state !== "never sent";
    if (earlier) {
      const left = expiresAt * 1000 - Date.now();
      assert.ok(left > 0, "SETUP TOO SLOW: the song was lost only after the end. Nothing was tested.");
      await new Promise((resolve) => setTimeout(resolve, left + 1000));
      await s.f.installOwnerWindow({ validFrom: expiresAt, expiresAt: expiresAt + 3600 });
    }
    if (!sent) await s.unclaim(hash);
    if (state === "on the chain already") assert.equal((await s.include(raw)).status, "success");
    await s.f.replaceStorage();
    s.restart();
    if (state === "lost, with the site stopped before its last send") {
      chain.dropNextBroadcast();
      await s.settle("the song", async () => await s.phase(id) === "failed");
      assert.equal(await s.receipt(hash), null);
      s.restart();
    }
    const over = async () => await s.phase(id) === "failed" && (await s.operation(id)).fee === "settled" && (!sent || await back(s, hash));
    await s.settle("the song whose bucket is gone", over);
    assert.equal((await s.view(id)).errorCode, "publication_storage_replaced");
    const included = await s.receipt(hash), { status, actual } = await s.operation(id);
    assert.deepEqual([status, actual, !!included],
      ["failed", included ? (included.gasUsed * included.effectiveGasPrice).toString() : "0", sent]);
    assert.equal((await feedOf(s)).includes(postId), false, "nobody is shown it");

    const again = await s.song("published"), shown = await feedOf(s);
    await s.published(again.id);
    assert.ok(shown.includes((await publicationOf(s, again.id)).postId), "its author posts it again");
    assert.equal(shown.includes(postId), false);
    await s.quiet();
    assert.deepEqual([(await s.operation(id)).status, (await s.operation(id)).actual], ["failed", actual], "it stays ended and is paid for once");
  });

// Ways to fail: the site stops between the fee and the end of the song, or the song's
// own run takes it back while the chain is asked. Then a song goes out with its fee
// booked as 0, or one that goes out is called lost.
for (const happens of ["the site stops after the first write", "its own run has it again"] as const)
  test(`an unsent song of a gone bucket keeps its fee true when ${happens}`, { timeout: 600_000 }, async (t) => {
    const s = await site(t), { db, chain, f: { application: { env } } } = s,
      { id, hash, raw } = await s.song("sent and not confirmed"), kept = [...chain.contents];
    await feedOf(s); // The index has the earlier songs, so the tick ends only this one.
    await s.unclaim(hash);
    await s.f.replaceStorage();
    await communityScheduled(env).catch(() => {}); // The first look.
    assert.notEqual(await s.phase(id), "failed");
    await s.minutesPass();

    // The write that ends the song or settles its fee, whichever is first.
    let asked: string[] = [], met: string | null | undefined, stopped = false;
    const alive = () => { if (stopped) throw new Error("the site has stopped"); },
      DB = {
        prepare(query: string) { alive(); asked.push(query); return db.prepare(query); },
        withSession(constraint?: string) { alive(); return db.withSession(constraint); },
        async batch(statements: D1PreparedStatement[]) {
          alive();
          const first = met === undefined && asked.some((query) => /SET status='(settled|failed)'/.test(query));
          asked = [];
          if (first) met = await db.prepare("SELECT lease_token FROM publication_jobs WHERE job_id=? AND lease_until<=?")
            .bind(id, Date.now() + 60_000).first<string>("lease_token");
          if (first && happens === "its own run has it again") {
            await db.prepare("UPDATE publication_jobs SET lease_token='own-run',lease_until=? WHERE job_id=?").bind(Date.now() + 180_000, id).run();
            await publisherNonce(db.withSession("first-primary"), chain.current().publisher, parseTransaction(raw).nonce!).claim(hash, "observe").run();
          }
          const results = await db.batch(statements);
          if (first && happens === "the site stops after the first write") stopped = true;
          return results;
        },
      } as unknown as D1Database;
    await communityScheduled({ ...env, DB }).catch(() => {});
    assert.equal(met, "files-lost:" + id, "the tick had taken this song to end it");
    const ends = happens === "the site stops after the first write";
    if (ends) for (const [cid, bytes] of kept) chain.contents.set(cid, bytes);
    else {
      assert.notEqual(await s.phase(id), "failed", "a song that its own run has is not called lost");
      assert.equal((await s.operation(id)).fee, "reserved");
    }
    s.restart();
    await s.settle("the song", async () => await s.phase(id) === "failed" && (await s.operation(id)).fee === "settled" && (ends || await back(s, hash)));
    const included = await s.receipt(hash);
    assert.equal(!!included, !ends, "it goes out only if its own run claimed the nonce");
    assert.equal((await s.operation(id)).actual, included ? (included.gasUsed * included.effectiveGasPrice).toString() : "0");
    assert.equal((await s.view(id)).errorCode, "publication_storage_replaced");
    await s.published((await s.song("published")).id);
  });

test("a song whose sound alone cannot be read goes out all the same", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { contents } = s.chain, { id, hash } = await s.song("sent and not confirmed"),
    { manifestURI, postId } = await publicationOf(s, id), { media } = JSON.parse(Buffer.from(contents.get(manifestURI.slice(7))!).toString()) as { media: { role: string; uri: string }[] },
    cid = media.find(({ role }) => role === "audio")!.uri.slice(7), bytes = contents.get(cid)!;
  contents.delete(cid);
  s.restart();
  await s.settle("the song without its sound", () => back(s, hash));
  await feedOf(s);
  contents.set(cid, bytes);
  await s.settle("the song itself", async () => await s.phase(id) === "published");
  await s.published(id);
  assert.ok((await feedOf(s)).includes(postId), "the feed shows it");
  await ended(s);
});

test("a signed song whose files are gone waits for them, or leaves its nonce to the next post", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { contents } = s.chain, feed = () => feedOf(s);
  for (const claimed of [true, false]) {
    const { id, hash } = await s.song("sent and not confirmed");
    assert.equal(await s.receipt(hash), null);
    if (!claimed) await s.unclaim(hash);
    const { manifestURI, postId } = await publicationOf(s, id),
      manifest = Buffer.from(contents.get(manifestURI.slice(7))!).toString();
    const files = [manifestURI, ...manifest.match(/ipfs:\/\/[A-Za-z0-9]+/g)!].map((uri) => uri.slice(7));
    assert.ok(files.length > 1 && files.every((cid) => contents.has(cid)));
    const kept = files.map((cid) => [cid, contents.get(cid)!] as const);
    for (const cid of files) contents.delete(cid);
    s.restart();
    if (claimed) {
      let looks = 0;
      await s.settle("a song without files", async () => {
        assert.equal(await s.receipt(hash), null, "it is not sent without its files");
        await feed();
        return ++looks > 4;
      });
      for (const [cid, bytes] of kept) contents.set(cid, bytes);
      await s.settle("the song with its files", () => back(s, hash));
      await s.settle("its receipt", async () => (await s.operation(id)).status === "confirmed");
      assert.equal((await s.operation(id)).fee, "settled");
      await s.settle("the song itself", async () => await s.phase(id) === "published");
    }
    const next = await s.song("published");
    assert.equal(await s.phase(next.id), "published", "and the next song is posted");
    if (!claimed) {
      await s.settle("a song without files that lost its nonce", async () => await s.phase(id) === "failed");
      assert.equal((await s.view(id)).errorCode, "publication_nonce_taken");
      assert.equal(await s.receipt(hash), null);
    }
    const nextPost = (await s.view(next.id) as { postId?: string }).postId!, shown = await feed();
    assert.ok(shown.includes(nextPost), "the feed shows the next song");
    assert.equal(shown.includes(postId), claimed, "and the other one only with its files");
  }
  await ended(s);
});

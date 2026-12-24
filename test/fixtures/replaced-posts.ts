// What the four replaced-posts tests share. They take every state of every post,
// with the network replacing its block in each.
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
import type { TestContext } from "node:test";
import { keccak256, type Address, type Hex } from "viem";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import { VIDEO_PIN_PATH } from "../../packages/community-media/video-pin.ts";
import { loadJob } from "../../packages/community/publication-store.ts";
import { publisherNonce } from "../../packages/community/publisher-nonce.ts";
import { danceCommand } from "../../packages/dance-chain/v2/wire.ts";
import { communityQueue, communityScheduled } from "../../services/community-application.ts";
import { firstSongRuntime } from "../../services/first-song-runtime.ts";
import { restoreReplacedPosts } from "../../services/replaced-posts.ts";
import { clipHost, clipSong } from "./published-clips.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { web2Other, web2Publisher } from "./web2-first-song-chain.ts";

export const verifier = "0x000000000000000000000000000000000000d202" as Address;
export const CARRIES_OUT = "0x00";
export const REFUSES = "0x60006000fd";
export type Replay = { transactionHash: Hex; signedTransaction: Hex };
type Operation = { prepared_json: string; operation_id: string };
export type Video = {
  state: string;
  videoPost?: { postId: Hex; transactionHash?: Hex; removed?: boolean; operation?: Operation & { retryAt: number | null; revertedHash?: Hex };
    hide?: Operation & { retryAt: number | null }; hideHistory?: { reason: string }[] };
};
export const replayOf = (operation: Operation): Replay => JSON.parse(operation.prepared_json).replay;

export async function site(t: TestContext, { nativeOriginal = true, ownerWindowSeconds }: { nativeOriginal?: boolean; ownerWindowSeconds?: number } = {}) {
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

export const songStates = ["sent and not confirmed", "catalogue entry not asked for", "catalogue silent", "stopped before the last write", "published"] as const;

type Site = Awaited<ReturnType<typeof site>>;
export const back = async (s: Site, hash: Hex) => (await s.receipt(hash))?.status === "success";
/** Nothing is left behind, and nothing holds up the next post. */
export const ended = async (s: Site) => {
  await s.quiet();
  assert.equal(await s.phase((await s.song("published")).id), "published", "and the next song is posted");
};
/** The network takes the posts in where the contract refuses them. Before a
 * community's registration or activation is there it refuses every post. */
export const refuse = async (s: Site, snapshot: unknown, raws: Hex[]) => {
  const { chain } = s, { postsContract } = chain.current();
  await s.undo(snapshot);
  const code = await chain.rpc("eth_getCode", [postsContract, "latest"]);
  await chain.rpc("anvil_setCode", [postsContract, REFUSES]);
  for (const raw of raws) assert.equal((await s.include(raw)).status, "reverted");
  await chain.rpc("anvil_setCode", [postsContract, code]);
  await s.mine();
  chain.releaseSafe();
};

export const feedOf = async (s: Site) => {
  const response = await s.f.application.fetch("/api/feed");
  assert.equal(response.status, 200, await response.clone().text());
  return response.text();
};
export const publicationOf = async (s: Site, id: string) => (JSON.parse((await s.db
  .prepare("SELECT request_json FROM external_operations WHERE job_id=? AND step='publication'").bind(id).first<string>("request_json"))!) as {
    publication: { manifestURI: string; postId: Hex } }).publication;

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
// - the nonce of any of them stays taken.
//
// One state is not here: the catalogue had committed the song, and its answer
// was lost as well. Only the recognition service can end that one.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { keccak256, type Address, type Hex } from "viem";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { danceCommand } from "../packages/dance-chain/v2/wire.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { registrationSettled } from "../services/posting-reliance.ts";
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

async function site(t: TestContext) {
  const f = await web2FirstSongFixture({ http: true, localStorage: true, authorizationVersion: 2, nativeOriginal: true, song: clipSong, allowsDerivatives: true,
    limits: { songs: 30, pinAdds: 300, pinBytes: String(1024 ** 3), recognitionRequests: 300, postFeeWei: "9000000000000000" } });
  t.after(f.close);
  const said: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { said.push(String(line)); });
  t.mock.method(console, "error", () => {});
  const { chain, effects } = f, { env, db, deployment } = f.application, { client } = chain,
    { communityId, postsContract } = chain.current(), author = await f.login(),
    transport = env.CATALOG_TRANSPORT!, waiting: object[] = [];
  Object.assign(env, { JOBS: { send: async (job: object) => { waiting.push(job); } } });
  const mine = (blocks = "0x100") => chain.mine({ method: "anvil_mine", params: [blocks, "0x0"] });
  const deliver = (body: object) =>
    communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, env);
  /** The pauses before anything is sent or looked at again are over. */
  const minutesPass = () => db.batch([
    db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'outdated-resend:%'"),
    db.prepare("UPDATE publication_jobs SET due_at=0 WHERE phase NOT IN ('published','failed')"),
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
      errors = await communityScheduled(env).then(() => [], (error: unknown) =>
        (error instanceof AggregateError ? error.errors : [error]).map((each) => String(each instanceof Error ? each.stack : each).slice(0, 500)));
      const jobs = waiting.splice(0);
      if (!quiet) for (const job of jobs) await deliver(job);
      await mine("0x40");
    }
    assert.fail(`${what} does not end: ${errors.join("\n")}\n${said.slice(-6).join("\n")}`);
  };
  /** A new process knows only the database. */
  const restart = () => registrationSettled(chain.profile.communityId);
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
  const withdraw = async (id: string) => {
    const response = await author.write(`/api/media/${id}`, "DELETE", "");
    assert.equal(response.status, 200, await response.clone().text());
    await mine("0x2");
  };
  const revision = async (id: string) => (await client.readContract({ address: postsContract, abi: postsAbi, functionName: "getPost",
    args: [communityId, (await video(id)).videoPost!.postId] })).revision;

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
  /** Nothing is marked as lost any more, and every post was looked after. */
  const quiet = async () => {
    chain.releaseSafe();
    await mine();
    for (let run = 0; run < 3; run++) await restoreReplacedPosts(posting(), { danceVerifier: verifier, history: async () => [] });
    const next = await client.getTransactionCount({ address: web2Publisher.address }),
      guards = (await db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'lost-post:%' OR guard_id LIKE 'settled-posts:%'").all<{ guard_id: string }>()).results;
    assert.deepEqual(guards.map(({ guard_id }) => Number(guard_id.split(":").at(-1))), [next]);
    const before = chain.rpcMethods.length;
    await restoreReplacedPosts(posting(), { danceVerifier: verifier });
    assert.equal(chain.rpcMethods.length, before, "a settled site asks the chain nothing");
  };
  return { f, chain, effects, client, db, settle, settleDance, restart, receipt, mark, undo, include, mine, song, phase, view, published,
    operation, unposted, installPolicy, video, show, withdraw, revision, dance, danceState, quiet };
}

const songStates = ["sent and not confirmed", "catalogue entry not asked for", "catalogue silent", "stopped before the last write", "published"] as const;

type Site = Awaited<ReturnType<typeof site>>;
const back = async (s: Site, hash: Hex) => (await s.receipt(hash))?.status === "success";
/** Nothing is left behind, and nothing holds up the next post. */
const ended = async (s: Site) => {
  await s.quiet();
  assert.equal(await s.phase((await s.song("published")).id), "published", "and the next song is posted");
};
function approvals(s: Site) {
  const { chain, client } = s;
  let activation: Hex | undefined;
  /** The owner's next approval. The post after it is signed for it. */
  const approve = async () => {
    const snapshot = await s.mark(), from = await client.getBlockNumber();
    await chain.nextRevision();
    s.installPolicy(chain.current().configurationRevision);
    const { transactions } = await client.getBlock({ blockNumber: from + 1n });
    assert.equal(transactions.length, 1);
    activation = await chain.rpc("eth_getRawTransactionByHash", [transactions[0]]) as Hex;
    chain.releaseSafe();
    return snapshot;
  };
  /** The network takes in the posts first and the approval after them. */
  const refuse = async (snapshot: unknown, raws: Hex[]) => {
    await s.undo(snapshot);
    for (const raw of raws) assert.equal((await s.include(raw)).status, "reverted");
    assert.equal((await s.include(activation!)).status, "success");
    await s.mine();
    chain.releaseSafe();
  };
  return { approve, refuse };
}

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
  const { approve, refuse } = approvals(s);
  for (const [index, state] of songStates.entries()) {
    // Before the song: one that is not signed yet ends when the approval arrives.
    const snapshot = await approve(), { id, raw } = await s.song(state);
    await refuse(snapshot, [raw]);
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
  const s = await site(t), { approve, refuse } = approvals(s);
  for (const state of ["sent", "shown", "removal sent", "removed"] as const) {
    const id = await s.unposted(), snapshot = await approve();
    if (state === "sent") chain.dropNextBroadcast();
    await s.show(id);
    if (state === "removal sent" || state === "removed") await s.withdraw(id);
    if (state === "removed") await s.settle("a removal, at first", async () => (await s.video(id)).videoPost!.removed);
    const { operation, hide } = (await s.video(id)).videoPost!;
    await refuse(snapshot, [operation!, ...(hide ? [hide] : [])].map((each) => replayOf(each).signedTransaction));
    await s.settle(`a video, ${state}, refused`, async () => (await s.video(id)).videoPost!.operation!.revertedHash);
    assert.equal((await s.video(id)).state, hide ? "withdrawn" : "expired");
    assert.equal(await s.revision(id).catch(() => 0n), 0n);
  }
  await ended(s);
});

test("a removal that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { approve, refuse } = approvals(s);
  // Only the removal is refused: the video is still there and has to go.
  for (const finished of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const snapshot = await approve();
    await s.withdraw(id);
    if (finished) await s.settle("a removal, at first", async () => (await s.video(id)).videoPost!.removed);
    await refuse(snapshot, [replayOf((await s.video(id)).videoPost!.hide!).signedTransaction]);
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

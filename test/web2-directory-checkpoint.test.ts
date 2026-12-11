import test from "node:test";
import assert from "node:assert/strict";
import { web2DirectoryFixture, h } from "./fixtures/web2-directory.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import { memoryWeb2HistoryCheckpoints } from "../packages/community/web2-directory-checkpoint.ts";

// Failure cases: a warm read walking the Directory from its deployment block,
// a checkpoint surviving a reorganization of the block it names, a checkpoint
// saved from a read that failed, retained events accepted without their
// receipt, a later revision missed after the checkpoint, an RPC node whose safe
// head trails the checkpoint, and one community's history serving another.
// Contract state, receipts, code and the final head confirmation are live in
// every case; a checkpoint only narrows the log search.

const deployed = 50n;

test("a verified checkpoint confines the next log search to blocks at or after it", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const cold = await read(), contracts = f.state.contractReadBlocks.length, receipts = f.state.queries.length;
  assert.deepEqual(f.state.logRanges, [[deployed, cold.blockNumber]]);

  f.state.logRanges.length = 0;
  f.state.safe = 5_000_000n;
  const warm = await read();
  assert.deepEqual(f.state.logRanges, [[cold.blockNumber, 5_000_000n]], "the deployment block is not walked again");
  assert.deepEqual(warm.config, cold.config);
  assert.deepEqual(warm.history, cold.history);
  assert.deepEqual(warm.configurationEvidence, cold.configurationEvidence);
  assert.equal(f.state.contractReadBlocks.length, contracts * 2, "contract state is read again in full");
  assert.equal(f.state.queries.length, receipts * 2, "every retained event proves its receipt again");

  f.state.logRanges.length = 0;
  f.state.safe = 5_000_100n;
  await read();
  assert.deepEqual(f.state.logRanges, [[5_000_000n, 5_000_100n]], "the checkpoint moves with each verified head");
});

test("a revision published after the checkpoint is found, authenticated and becomes current", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const [later] = f.records.splice(1);
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  assert.equal(first.config.configurationRevision, 1);

  later!.block = 90n;
  f.state.safe = 100n;
  f.records.push(later!);
  f.state.logRanges.length = 0;
  const second = await read();
  assert.equal(second.config.configurationRevision, 2);
  assert.deepEqual(second.history.map((c) => c.configurationRevision), [1, 2]);
  assert.deepEqual(f.state.logRanges, [[first.blockNumber, 100n]]);

  f.state.logRanges.length = 0;
  f.state.safe = 110n;
  assert.equal((await read()).config.configurationRevision, 2);
  assert.deepEqual(f.state.logRanges, [[100n, 110n]]);
});

test("a reorganized checkpoint block rewinds the search to the deployment block", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  await read();
  f.state.hash = h("e");
  f.state.safe = 80n;
  f.state.logRanges.length = 0;
  const replaced = await read();
  assert.deepEqual(f.state.logRanges, [[deployed, 80n]]);
  assert.equal(replaced.configurationEvidence.log.blockHash, h("e"), "no event from the abandoned chain is retained");
  f.state.logRanges.length = 0;
  f.state.safe = 81n;
  await read();
  assert.deepEqual(f.state.logRanges, [[80n, 81n]], "the replacement chain starts its own checkpoint");
});

test("a checkpoint block replaced above every retained event still rewinds the search", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const first = await read();
  // Both events keep their blocks and receipts, so only the block hash can tell.
  f.state.blockHashes.set(first.blockNumber, h("e"));
  f.state.safe = 80n;
  f.state.logRanges.length = 0;
  assert.equal((await read()).config.configurationRevision, 2);
  assert.deepEqual(f.state.logRanges, [[deployed, 80n]], "nothing found under the abandoned block is trusted");
  f.state.logRanges.length = 0;
  f.state.safe = 81n;
  await read();
  assert.deepEqual(f.state.logRanges, [[80n, 81n]]);
});

test("a reorganization that removes a retained revision stops serving it", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  await read();
  // Same checkpoint hash, but the node no longer holds revision 2's receipt.
  const [removed] = f.records.splice(1);
  f.state.safe = 80n;
  f.state.logRanges.length = 0;
  const rewound = await read();
  assert.equal(rewound.config.configurationRevision, 1);
  assert.deepEqual(f.state.logRanges, [[deployed, 80n]], "the search restarts at the deployment block");
  f.records.push({ ...removed!, block: 90n });
  f.state.safe = 100n;
  assert.equal((await read()).config.configurationRevision, 2);
});

test("chain state ahead of the retained history forces a search from the deployment block", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const [hidden] = f.records.splice(1);
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  await read();
  // Revision 2 is claimed by state but its event sits below the checkpoint.
  f.records.push(hidden!);
  f.state.safe = 80n;
  f.state.logRanges.length = 0;
  assert.equal((await read()).config.configurationRevision, 2);
  assert.deepEqual(f.state.logRanges.at(-1), [deployed, 80n]);
  // Claimed state with no event anywhere still refuses.
  f.records.pop();
  f.records.push({ ...hidden!, block: 5_000n });
  await assert.rejects(read(), /configuration_history_missing/);
});

test("a read that fails authentication leaves no checkpoint behind", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  f.state.receiptMissing = true;
  await assert.rejects(read());
  f.state.receiptMissing = false;
  f.state.logRanges.length = 0;
  await read();
  assert.deepEqual(f.state.logRanges, [[deployed, f.state.safe]]);

  const broken = await web2DirectoryFixture(1, "reorg"), empty = memoryWeb2HistoryCheckpoints();
  await assert.rejects(
    readWeb2Community(broken.client, broken.profile, broken.policy, broken.transport, undefined, empty),
    /directory_cache_provenance_changed|directory_chain_reorganized/,
  );
  assert.equal(empty.load(broken.profile), undefined);
});

test("a retained event is never accepted without its live receipt", async () => {
  const f = await web2DirectoryFixture(1), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  await read();
  f.state.receiptMissing = true;
  await assert.rejects(read());
  f.state.receiptMissing = false;
  f.state.receiptStatus = "0x0";
  await assert.rejects(read());
});

test("a node whose safe head trails the checkpoint serves its own verified history", async () => {
  const f = await web2DirectoryFixture(2), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  f.state.safe = 500n;
  await read();
  f.state.safe = 400n;
  f.state.logRanges.length = 0;
  const trailing = await read();
  assert.equal(trailing.blockNumber, 400n);
  assert.equal(trailing.config.configurationRevision, 2);
  assert.ok(f.state.logRanges.every(([from]) => from > deployed), "a trailing node does not force a cold walk");
  f.state.safe = 600n;
  f.state.logRanges.length = 0;
  await read();
  assert.deepEqual(f.state.logRanges, [[500n, 600n]], "a trailing node does not move the checkpoint back");
});

test("checkpoints are selected by the complete profile and stay bounded", async () => {
  const f = await web2DirectoryFixture(1), checkpoints = memoryWeb2HistoryCheckpoints(1);
  await readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  assert.ok(checkpoints.load(f.profile));
  for (const patch of [{ chainId: 1 }, { directory: "0x" + "9".repeat(40) }, { communityId: h("9") }, { installationId: h("9") },
    { directoryCodeHash: h("9") }, { deploymentBlock: 49n }])
    assert.equal(checkpoints.load({ ...f.profile, ...patch } as typeof f.profile), undefined);
  checkpoints.save({ ...f.profile, communityId: h("9") } as typeof f.profile, { through: 1n, blockHash: h("a"), logs: [] });
  assert.equal(checkpoints.load(f.profile), undefined, "the oldest community leaves a full store");
});

test("retained events cannot be changed through a returned configuration", async () => {
  const f = await web2DirectoryFixture(1), checkpoints = memoryWeb2HistoryCheckpoints();
  const read = () => readWeb2Community(f.client, f.profile, f.policy, f.transport, undefined, checkpoints);
  const cold = await read();
  (cold.config as { publisher: string }).publisher = "0x" + "9".repeat(40);
  const saved = checkpoints.load(f.profile)!;
  assert.throws(() => Object.assign(saved.logs[0]!.args, { uri: "ipfs://changed" }), TypeError);
  assert.equal((await read()).config.publisher, f.config.publisher);
});

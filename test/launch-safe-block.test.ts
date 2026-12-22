// A real HTTP JSON-RPC endpoint serves scripted safe blocks to the real client.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { megaethReadClient } from "../packages/community/chain.ts";
import { checkPrompt, waitForConnect, waitForStaging } from "../harness/launch-safe-block.ts";
import { refused, runLaunch } from "./fixtures/launch-cli.ts";

const NOW = 1_800_000_000;
type Block = readonly [number: number, age: number];

/** Each read takes the next block. The last one repeats. */
async function chain(t: TestContext, blocks: readonly Block[], chains: readonly string[] = ["0x18c7"],
  now: () => number = () => NOW, tag: "safe" | "latest" = "safe") {
  let blockReads = 0, chainReads = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
    let reply: object;
    if (call.method === "eth_chainId") {
      reply = { result: chains[Math.min(chainReads++, chains.length - 1)] };
    } else if (call.method === "eth_getBlockByNumber" && call.params?.[0] === tag && blocks.length) {
      const [number, age] = blocks[Math.min(blockReads++, blocks.length - 1)]!;
      reply = { result: { number: "0x" + number.toString(16), hash: "0x" + "1".repeat(64),
        timestamp: "0x" + (now() - age).toString(16), transactions: [] } };
    } else reply = { error: { code: -32000, message: "synthetic failure" } };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...reply }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const lines: string[] = [];
  return {
    url, lines,
    /** Label, block number and age of each printed line. */
    seen: () => lines.map((line) => {
      const [label, , number, , age] = line.split(" ");
      return [label, Number(number), Number(age)];
    }),
    ports: { client: megaethReadClient(undefined, url), now: () => NOW * 1000,
      pause: async () => {}, line: (text: string) => { lines.push(text); } },
  };
}

test("Connect ignores the block already there and needs two reads of a newer one", async (t) => {
  const f = await chain(t, [[10, 5], [10, 5], [10, 5], [11, 148], [11, 149]]);
  await waitForConnect(f.ports);
  assert.deepEqual(f.seen(), [["waiting_for_new_block", 10, 5], ["connect_allowed", 11, 149]]);
  // Read 149 seconds after the block, so one second is left.
  assert.match(f.lines[1]!, / invite_before 2027-01-15T08:00:01\.000Z$/);
});

test("Connect holds at 150 seconds and then waits for another new block", async (t) => {
  // Block 11 passes the limit between its two reads. It must not be accepted later.
  const f = await chain(t, [[10, 300], [11, 149], [11, 150], [11, 10], [12, 20], [12, 21]]);
  await waitForConnect(f.ports);
  assert.deepEqual(f.seen(), [["waiting_for_new_block", 10, 300], ["connect_held", 11, 150],
    ["connect_allowed", 12, 21]]);
});

test("Connect holds when the second read goes back to the old block", async (t) => {
  const f = await chain(t, [[10, 60], [11, 5], [10, 60], [11, 6], [11, 7]]);
  await waitForConnect(f.ports);
  assert.deepEqual(f.seen(), [["waiting_for_new_block", 10, 60], ["connect_held", 10, 60],
    ["connect_allowed", 11, 7]]);
});

test("Connect stops on a changed chain, an untrusted clock or a failed read", async (t) => {
  const changed = await chain(t, [[10, 5], [11, 5]], ["0x18c7", "0x1"]);
  await assert.rejects(waitForConnect(changed.ports), { code: "chain_mismatch" });
  const ahead = await chain(t, [[10, 5], [11, -1]]);
  await assert.rejects(waitForConnect(ahead.ports), { code: "safe_clock_invalid" });
  const failed = await chain(t, []);
  await assert.rejects(waitForConnect(failed.ports), { code: "safe_read_failed" });
  for (const f of [changed, ahead, failed])
    assert.ok(f.lines.every((line) => line.startsWith("waiting_for_new_block ")));
});

test("later prompts follow the staging policy without an earlier operator cutoff", async (t) => {
  for (const [age, allowed] of [[0, true], [400, true], [401, true], [600, true], [601, false]] as const) {
    const f = await chain(t, [[10, age]]);
    assert.equal(await checkPrompt(f.ports), allowed);
    assert.deepEqual(f.seen(), [[allowed ? "prompt_allowed" : "prompt_held", 10, age]]);
  }
});

test("staging can start on an existing fresh block and waits only for a stale read", async (t) => {
  const f = await chain(t, [[10, 601], [11, 470]]);
  await waitForStaging(f.ports);
  assert.deepEqual(f.seen(), [["prompt_held", 10, 601], ["prompt_allowed", 11, 470]]);
  const changed = await chain(t, [[10, 601], [11, 470]], ["0x18c7", "0x1"]);
  await assert.rejects(waitForStaging(changed.ports), { code: "chain_mismatch" });
});

test("the safe-block command reports each outcome through its exit code", async (t) => {
  const clock = () => Math.floor(Date.now() / 1000);
  const run = async (command: string, blocks: readonly Block[], chains?: readonly string[]) =>
    runLaunch("launch-safe-block.ts", [command, "--rpc", (await chain(t, blocks, chains, clock)).url]);

  // The setup endpoint exposes only a static latest block and no safe tag.
  const setup = async (age: number) => runLaunch("launch-safe-block.ts", [
    "setup", "--rpc", (await chain(t, [[10, age]], undefined, clock, "latest")).url,
  ]);
  const fresh = await setup(1);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.match(fresh.stdout, /^setup_allowed latest_block 10 /);
  const stale = await setup(700);
  assert.equal(stale.code, 2);
  assert.match(stale.stdout, /^setup_held latest_block 10 /);

  const connect = await run("connect", [[10, 20], [11, 5]]);
  assert.equal(connect.code, 0, connect.stderr);
  assert.match(connect.stdout, /^waiting_for_new_block safe_block 10 .+\nconnect_allowed safe_block 11 .+\n$/);

  const allowed = await run("prompt", [[10, 500]]);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.match(allowed.stdout, /^prompt_allowed safe_block 10 /);

  const unattended = await run("staging", [[10, 470]]);
  assert.equal(unattended.code, 0, unattended.stderr);
  assert.match(unattended.stdout, /^prompt_allowed safe_block 10 /);

  const held = await run("prompt", [[10, 601]]);
  assert.equal(held.code, 2);
  assert.match(held.stdout, /^prompt_held safe_block 10 /);

  assert.deepEqual(await run("prompt", [[10, 20]], ["0x1"]), refused("chain_mismatch"));
  assert.deepEqual(await runLaunch("launch-safe-block.ts", ["prompt", "--rpc", "http://rpc.example/"]),
    refused("safe_rpc_invalid"));
});

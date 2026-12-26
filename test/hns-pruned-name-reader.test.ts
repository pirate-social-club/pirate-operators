// Opt in by naming this file in draft.yml on a disposable hosted runner.
// Preload the isolated image from harness/hns-mixed-delegation-regtest.ts.
// The offline lane cannot pull it. Missing inputs must fail an explicit trial.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { readTrustedHsdAnchor, type HnsTrustedNodeConfig } from "../deploy/linux/hns-custody-gather.ts";

const packaging = "pirate-hsd-regtest:hns-import-plan";
const root = "exampletld";
const selected = process.env.RUN === "lane-tests.mjs run root" && !!process.env.GITHUB_STEP_SUMMARY;
const budget = 20 * 60_000;

type Chain = { chain: string; blocks: number; bestblockhash: string; pruned: boolean; pruneheight: number | null };
type Header = { height: number; hash: string; time: number };
type Request = { method: string; params: unknown[] };
type Reply = { result: unknown; error?: { message: string } | null };

let deadline = Infinity;

function docker(args: string[], input = "", timeout = 60_000) {
  if (args[0] !== "rm") {
    timeout = Math.min(timeout, deadline - Date.now());
    assert.ok(timeout > 0, "regtest exceeded its time budget");
  }
  const run = spawnSync("docker", ["--host=unix:///var/run/docker.sock", ...args], {
    input, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
  });
  // Never dump a command, block, wallet response or container log on failure.
  if (run.status !== 0) throw new Error(`local Docker ${args[0]} failed or timed out`);
  return run.stdout.trim();
}

// Each container has only its own loopback. Relay real HTTP over stdin/stdout,
// batching block replay in order without publishing ports or joining a bridge.
const relay = `
  (async () => {
    const requests = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const replies = [];
    for (const request of requests) {
      const response = await fetch("http://127.0.0.1:" + process.argv[1] + "/", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
        headers: {"content-type": "application/json"}, body: JSON.stringify(request)
      });
      if (!response.ok) process.exit(1);
      replies.push(await response.json());
    }
    process.stdout.write(JSON.stringify(replies));
  })().catch(() => process.exit(1));
`;

function batch(id: string, requests: Request[], port = 14037): Reply[] {
  const replies = JSON.parse(docker(["exec", "-i", id, "node", "-e", relay, String(port)], JSON.stringify(requests)));
  assert.equal(replies.length, requests.length);
  return replies;
}

function result<T>(reply: Reply, method: string): T {
  if (reply.error || !("result" in reply)) throw new Error(`HSD ${method} failed`);
  return reply.result as T;
}

function rpc<T>(id: string, method: string, ...params: unknown[]): T {
  return result<T>(batch(id, [{ method, params }])[0], method);
}

async function ready(id: string, pruned: boolean) {
  for (let attempt = 0; attempt < 30; attempt++) {
    let state: Chain;
    try {
      state = rpc<Chain>(id, "getblockchaininfo");
    } catch {
      await sleep(250);
      continue;
    }
    assert.equal(state.chain, "regtest");
    assert.equal(state.pruned, pruned);
    if (pruned) {
      docker(["exec", id, "node", "-e", `
        require("node:net").connect(14039, "127.0.0.1")
          .on("connect", () => process.exit(1))
          .on("error", err => process.exit(err.code === "ECONNREFUSED" ? 0 : 1));
      `]);
    }
    return;
  }
  assert.fail("HSD regtest RPC did not start");
}

function config(id: string, oldHeader?: string): HnsTrustedNodeConfig {
  return {
    nodeUrl: "http://127.0.0.1:14037/", expectedNetwork: "regtest", useSafeTree: true,
    maxBlockHeaderAgeSeconds: 3600,
    fetcher: async (_, init) => {
      const request: Request = JSON.parse(String(init?.body));
      if (request.method === "getnameinfo" || request.method === "getnameresource") {
        assert.deepEqual(request.params, [root, true]);
      }
      if (oldHeader && request.method === "getblockheader") request.params = [oldHeader, true];
      return Response.json(batch(id, [request])[0]);
    },
  };
}

function resource(octet: number) {
  return { records: [
    { type: "GLUE4", ns: `ns1.${root}.`, address: `192.0.2.${octet}` },
    { type: "DS", keyTag: 12345, algorithm: 13, digestType: 2, digest: "42".repeat(32) },
  ] };
}

test("pruned HSD keeps committed name reads across restart", {
  skip: !selected && "requires the hosted offline named lane with isolated HSD 8.0.0",
  timeout: budget + 90_000,
}, async (t) => {
  deadline = Date.now() + budget;
  assert.ok(Object.values(networkInterfaces()).flat().every((entry) => entry?.internal),
    "requires an offline runner namespace");
  const image = docker(["image", "ls", "--no-trunc", "--format", "{{.ID}}", packaging]);
  assert.match(image, /^sha256:[a-f0-9]{64}$/, `missing preloaded ${packaging} (HSD 8.0.0), no pull allowed`);
  const { version, first, keep, interval } = JSON.parse(docker([
    "run", "--rm", "--network=none", "--pull=never", "--entrypoint=node", image, "-e", `
      const net = require("hsd/lib/protocol/networks").regtest;
      console.log(JSON.stringify({version: require("hsd/package.json").version,
        first: net.block.pruneAfterHeight + 1, keep: net.block.keepBlocks, interval: net.names.treeInterval}));
    `,
  ]));
  assert.equal(version, "8.0.0");
  assert.ok([first, keep, interval].every(n => Number.isSafeInteger(n) && n > 0));
  assert.ok(first + keep <= 12_000 && interval === 5, "unsupported regtest window");

  async function start(role: "fixture" | "control" | "reader") {
    const pruned = role === "reader";
    const id = docker([
      "run", "-d", "--network=none", "--pull=never", "--log-driver=none", "--entrypoint=node", image,
      "node_modules/hsd/bin/hsd", "--network=regtest", "--memory=false", "--prefix=/tmp/regtest",
      "--listen=false", "--no-auth=true", "--log-level=none", `--prune=${pruned}`,
      ...(role === "fixture" ? ["--wallet-no-auth=true"] : ["--no-wallet=true"]),
    ]);
    t.after(() => { docker(["rm", "-fv", id], "", 15_000); });
    await ready(id, pruned);
    return id;
  }

  const fixture = await start("fixture");
  const control = await start("control");
  const reader = await start("reader");
  function wallet<T>(method: string, ...params: unknown[]): T {
    return result<T>(batch(fixture, [{ method, params }], 14039)[0], method);
  }
  const address = wallet<string>("getnewaddress");
  let height = 0;
  let tip = "";
  function advance(count: number) {
    while (count > 0) {
      const size = Math.min(count, 200);
      const hashes = rpc<string[]>(fixture, "generatetoaddress", size, address);
      assert.equal(hashes.length, size);
      const blocks = batch(fixture, hashes.map(hash => ({ method: "getblock", params: [hash, false] })));
      const submissions = blocks.map(block => ({ method: "submitblock", params: [result<string>(block, "getblock")] }));
      for (const id of [control, reader]) {
        for (const reply of batch(id, submissions)) assert.ok(result(reply, "submitblock") === null, "block rejected");
      }
      tip = hashes[size - 1];
      height += size;
      count -= size;
    }
  }

  advance(first);
  const old = tip;
  const body = rpc<string>(reader, "getblock", old, false);
  assert.match(body, /^[0-9a-f]{400,}$/);
  assert.ok(body === rpc(control, "getblock", old, false));
  t.diagnostic(`HSD ${version} regtest body present at ${height}, retention ${keep}`);
  advance(keep + 120);

  // Follow the disposable auction and update sequence in the mixed-delegation
  // fixture only after pruning, so the name stays inside its renewal window.
  wallet("sendopen", root);
  advance(6);
  wallet("sendbid", root, 1, 2);
  advance(5);
  wallet("sendreveal", root);
  advance(10);
  wallet("sendupdate", root, resource(1));
  advance(15);

  async function compare(phase: string, expected: number) {
    const state = rpc<Chain>(reader, "getblockchaininfo");
    assert.equal(state.pruned, true);
    assert.equal(state.blocks, height);
    assert.equal(state.bestblockhash, tip);
    assert.ok(state.pruneheight !== null && state.pruneheight >= first);
    const missing = batch(reader, [{ method: "getblock", params: [old, false] }])[0];
    assert.ok(missing.result == null);
    assert.equal(missing.error?.message, "Block not available (pruned data)");
    assert.ok(body === rpc(control, "getblock", old, false));
    const recent = rpc<string>(reader, "getblock", tip, false);
    assert.match(recent, /^[0-9a-f]{400,}$/);
    assert.ok(recent === rpc(control, "getblock", tip, false));
    const header = rpc<Header>(control, "getblockheader", tip, true);
    assert.equal(header.height, height);
    assert.equal(header.hash, tip);
    assert.deepEqual(rpc(reader, "getblockheader", tip, true), header);
    const info = rpc(control, "getnameinfo", root, true);
    assert.ok(isDeepStrictEqual(info, rpc(reader, "getnameinfo", root, true)), "safe name disagreement");
    const reference = await readTrustedHsdAnchor(config(control), root);
    const observed = await readTrustedHsdAnchor(config(reader), root);
    assert.deepEqual(observed, reference);
    assert.deepEqual(observed.resource, resource(expected));
    const { anchor } = observed;
    assert.equal(anchor.chainHeight, height);
    assert.equal(anchor.bestBlockHash, tip);
    assert.equal(anchor.blockTimeSeconds, header.time);
    assert.equal(anchor.safeRead, true);
    assert.equal(anchor.nameState, "CLOSED");
    t.diagnostic(`${phase} height ${height}, pruned through ${state.pruneheight}, recent body and safe reads agree, resource ${anchor.resourceSha256}`);
    return anchor;
  }

  async function change(from: number, to: number) {
    wallet("sendupdate", root, resource(to));
    advance(1);
    for (const id of [reader, control]) {
      assert.deepEqual(rpc(id, "getnameresource", root, false), resource(to));
    }
    const previous = await compare("pending", from);
    advance(2 * interval);
    const committed = await compare("committed", to);
    assert.notEqual(committed.resourceSha256, previous.resourceSha256);
    return committed;
  }

  await compare("initial", 1);
  const before = await change(1, 2);
  docker(["stop", "--signal=SIGINT", "--time=30", reader]);
  assert.equal(docker(["inspect", "--format", "{{.State.ExitCode}}", reader]), "0");
  await assert.rejects(readTrustedHsdAnchor(config(reader), root), { code: "hns_custody_hsd_unreachable" });
  docker(["start", reader]);
  await ready(reader, true);
  assert.deepEqual(await compare("restarted", 2), before);
  await assert.rejects(readTrustedHsdAnchor(config(reader, old), root), { code: "hns_custody_hsd_tip_changed" });
  await assert.rejects(readTrustedHsdAnchor({ ...config(reader), expectedNetwork: "main" }, root),
    { code: "hns_custody_hsd_network_mismatch" });
  await assert.rejects(readTrustedHsdAnchor({ ...config(reader), clock: () => before.blockTimeSeconds + 3601 }, root),
    { code: "hns_custody_hsd_header_stale" });
  await change(2, 3);
});

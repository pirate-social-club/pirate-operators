import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type { Hex } from "viem";
import { quicknetCodec, quicknetReader } from "../packages/rewards/quicknet.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

// Public 6343 RPC capture. The expected runtime pin and third word are
// independent of both the fixture parser and production codec.
const vector = JSON.parse(readFileSync(
  new URL("./fixtures/quicknet-6343-37893625.json", import.meta.url), "utf8",
));
const pin = "0x3c6fe6443c7bf40a02dbfa9a57140534799d086df5869fdfd2cfce82beac2bca";
const output = "0x3d3b540b3ea4799232c582f7ae8d2d54b76c577c876d6c976f26279dc7a4ccb7";
const address = "0x4e1673dcaa38136b5032f27ef93423162af977cc";
const height = "0x24235f9";
const profile = {
  ...rewardTestProfile,
  mode: "quicknet-6343" as const,
  ticketWallet: "",
  quicknet: {
    numerator: "1", denominator: "2", prizeAtomic: "500", delayMs: 50000,
    verifierCodeHash: pin,
  },
};

test("6343 safe block 37893625 verifies round 34933571 and rejects the adjacent round", async () => {
  let reveals = 0, calls = 0;
  const rpc: typeof fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    switch (method) {
      case "eth_chainId":
        result = "0x18c7";
        break;
      case "eth_getBlockByNumber":
        assert.ok(["safe", height].includes(params[0]));
        result = { ...vector.block, transactions: [] };
        break;
      case "eth_getCode":
        assert.deepEqual(params, [address, height]);
        result = vector.code;
        break;
      case "eth_call": {
        const expected = calls++ < 2 ? vector.positive : vector.neighbor;
        assert.deepEqual(params, [{ to: address, data: expected.data }, height]);
        result = expected.raw;
        break;
      }
      default:
        assert.fail("unexpected RPC " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  const read = quicknetReader(profile, async (network, round) => {
    assert.equal(network, "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971");
    assert.equal(round, reveals++ === 0 ? "34933571" : "34933572");
    return vector.signature;
  }, rpc);
  const proof = await read("34933571");
  assert.equal(proof.blockNumber, "37893625");
  assert.equal(proof.blockHash, "0xe32a8c131d96d21875fb9656722cf4ea324fa450ed595a6d6f1153e8497536d8");
  assert.equal(proof.chainOutput, output);
  assert.equal(proof.verifierCodeHash, pin);
  assert.deepEqual(await read("34933571", proof), proof);
  assert.equal(reveals, 1);
  await assert.rejects(read("34933572"), /reward_round_unverified/);
  assert.equal(calls, 3);
});

test("production reader rejects substituted pins and noncanonical verifier return data", () => {
  assert.throws(() => quicknetReader({
    ...profile,
    quicknet: { ...profile.quicknet, verifierCodeHash: output },
  }, async () => vector.signature), /reward_verifier_changed/);
  const raw = vector.positive.raw as Hex;
  for (const invalid of [
    raw.slice(0, -2), raw + "00", raw.slice(0, 65) + "2" + raw.slice(66),
  ]) assert.throws(() => quicknetCodec.decode(invalid as Hex));
});

test("public relay contributes only an exact round signature to the pinned verifier", async () => {
  const { relaySignature } = await import("../services/quicknet-relay.ts");
  const chain = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
  const record = { round: 34933571, signature: vector.signature.slice(2), randomness: output };
  const read = relaySignature(async (url, init) => {
    assert.equal(String(url), "https://api.drand.sh/" + chain + "/public/34933571");
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.credentials, "omit");
    return Response.json(record);
  });
  assert.equal(await read(chain, "34933571", async () => true), vector.signature);
  for (const response of [
    Response.json({ ...record, round: 34933572 }),
    Response.json({ ...record, signature: "00" }),
    Response.json(record, { status: 302 }),
    Response.json({ ...record, padding: "x".repeat(8192) }),
  ]) await assert.rejects(relaySignature(async () => response)(chain, "34933571", async () => true), /reward_relay/);
});

// Ways several sources could fail, each covered below:
//  1. A source that hangs keeps the others from being asked.
//  2. A well-formed wrong value decides a drawing, or stops the search.
//  3. An empty 200 counts as an answer.
//  4. Nobody answers and nothing is logged, or one failure logs many lines.
//  5. A site that allows only the first source connects to another.
//  6. A silent chain is blamed on the sources.
const round = "34933571";
const sources = ["https://api.drand.sh", "https://api2.drand.sh", "https://api3.drand.sh"];
const right = () => Response.json({ round: Number(round), signature: vector.signature.slice(2) });
const wrong = () => Response.json({ round: Number(round), signature: "ab".repeat(48) });
const empty = () => new Response("", { headers: { "content-type": "application/json" } });
const hangs = () => new Promise<Response>(() => {});

async function reader(t: TestContext, relays: Array<() => Response | Promise<Response>>, options: {
  wrongValue?: "unverified" | "reverted"; silentChain?: boolean; allowed?: string[];
} = {}) {
  const { relaySignature } = await import("../services/quicknet-relay.ts");
  const asked: string[] = [], lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => { lines.push(line); });
  const network = async (url: string) => {
    const { origin } = new URL(url);
    asked.push(origin);
    return relays[sources.indexOf(origin)]!();
  };
  let request: typeof fetch = async (url) => network(String(url));
  if (options.allowed) {
    // The installed egress policy itself, with only its outgoing side recorded.
    const policy = (await import(new URL("../deploy/linux/egress-policy.worker.mjs", import.meta.url).href)).default;
    t.mock.method(globalThis, "fetch", async (outgoing: Request) => network(outgoing.url));
    request = (url, init) => policy.fetch(new Request(url, init), { ALLOWED_ORIGINS: JSON.stringify(options.allowed) });
  }
  const rpc: typeof fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "eth_call") {
      if (options.silentChain) return new Response("", { status: 503 });
      const good = params[0].data === vector.positive.data;
      if (!good && options.wrongValue === "reverted")
        return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted" } });
      return Response.json({ jsonrpc: "2.0", id, result: good ? vector.positive.raw : vector.neighbor.raw });
    }
    return Response.json({ jsonrpc: "2.0", id, result: method === "eth_chainId" ? "0x18c7"
      : method === "eth_getCode" ? vector.code : { ...vector.block, transactions: [] } });
  };
  // A pending timer keeps this process alive while a source hangs.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  return { read: quicknetReader(profile, relaySignature(request), rpc), asked, lines };
}

test("a source that hangs, is empty or lies is passed over and never decides", async (t) => {
  for (const [name, relays, wrongValue, used] of [
    ["hangs", [hangs, right, right], undefined, 2],
    ["empty, then unverified", [empty, wrong, right], "unverified", 3],
    ["reverted", [wrong, right, right], "reverted", 2],
  ] as const) await t.test(name, async (t) => {
    const f = await reader(t, [...relays], { wrongValue });
    const started = Date.now();
    const proof = await f.read(round);
    assert.ok(Date.now() - started < 8000);
    assert.equal(proof.signature, vector.signature);
    assert.equal(proof.chainOutput, output);
    assert.deepEqual(f.asked, sources.slice(0, used));
    assert.deepEqual(f.lines, []);
    // A replay uses the stored signature and asks nobody.
    assert.deepEqual(await f.read(round, proof), proof);
    assert.equal(f.asked.length, used);
  });
});

test("one line is logged when no source gives a value the chain accepts", async (t) => {
  const f = await reader(t, [() => new Response("", { status: 502 }), empty, wrong]);
  await assert.rejects(f.read(round), { code: "reward_relay_unavailable", status: 503 });
  assert.equal(f.lines.length, 1);
  const line = JSON.parse(f.lines[0]!);
  assert.equal(line.event, "reward_round_no_source");
  assert.equal(line.round, round);
  assert.deepEqual(Object.keys(line.failed), sources);
});

test("a site that allows only the first source keeps to it", async (t) => {
  await t.test("it answers", async (t) => {
    const f = await reader(t, [right, right, right], { allowed: [sources[0]!] });
    assert.equal((await f.read(round)).chainOutput, output);
    assert.deepEqual(f.asked, [sources[0]]);
    assert.deepEqual(f.lines, []);
  });
  await t.test("it is down", async (t) => {
    const f = await reader(t, [empty, right, right], { allowed: [sources[0]!] });
    await assert.rejects(f.read(round), { code: "reward_relay_unavailable" });
    assert.deepEqual(f.asked, [sources[0]]);
  });
});

test("a chain that does not answer is not blamed on the sources", async (t) => {
  const f = await reader(t, [right, right, right], { silentChain: true });
  await assert.rejects(f.read(round), (error: Error & { code?: unknown }) => error.code !== "reward_relay_unavailable");
  assert.deepEqual(f.asked, [sources[0]]);
  assert.deepEqual(f.lines, []);
});

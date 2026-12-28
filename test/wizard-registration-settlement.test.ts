// The real Wizard setup, registrar service, store and schema on SQLite. The
// registration is really signed and dispatched once. Only the RPC is simulated.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  numberToHex,
  parseTransaction,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import { allOperations, loadEnrollment, redeemEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import type { Enrollment } from "../packages/community/hosted-enrollment.ts";
import { executeHostedOperation, type HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import { directoryV3Abi, web2Binding } from "../packages/community/web2-directory.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";
import { hostedOriginFixture } from "./fixtures/web2-hosted-origin.ts";

const READ_MS = 20;
const REGISTERED = 70n;

function registrationLogs(e: Enrollment, base: Record<string, unknown>) {
  const { profile, config, uri, registrarRevision } = e.plan;
  const log = (eventName: "CommunityBound" | "OriginConfigured" | "ConfigurationPublished" | "RegistrarConsumed",
    logIndex: Hex, values: unknown[]) => {
    const event = directoryV3Abi.find((x) => x.type === "event" && x.name === eventName);
    assert(event?.type === "event");
    return {
      ...base, address: profile.directory, logIndex, removed: false,
      topics: encodeEventTopics({ abi: directoryV3Abi, eventName, args: { communityId: profile.communityId } } as never),
      data: encodeAbiParameters(event.inputs.filter((x) => !("indexed" in x && x.indexed)), values as never),
    };
  };
  return [
    log("CommunityBound", "0x0", [web2Binding(profile)]),
    log("OriginConfigured", "0x1", [1n, { sha256Digest: hashText(config.app.origin), revision: 1n, controllerRevision: 1n }]),
    log("ConfigurationPublished", "0x2", [1n, config.controller, config.publisher, config.operatorPayments,
      config.learningRecords, hashText(canonical(config)), uri]),
    log("RegistrarConsumed", "0x3", [registrarRevision, 1n]),
  ];
}

/** An unfunded registration that is included at block 70 while safe is 60. */
async function included(t: TestContext) {
  const f = await hostedOriginFixture(t);
  const registrar = privateKeyToAccount(generatePrivateKey()), registrarAddress = registrar.address.toLowerCase() as Hex;
  const db = openSqliteD1(join(f.directory, "registrar.sqlite"));
  t.after(async () => db.close());
  await db.exec(await readFile(new URL("../packages/community/schema/hosted-enrollment.sql", import.meta.url), "utf8"));

  const chain = { safe: 60n, latest: 75n, sends: [] as Hex[], mined: undefined as Enrollment | undefined,
    registered: REGISTERED, fork: "b" };
  // Heights up to safe are shared by every fork.
  const hash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, n <= 60n ? "b" : chain.fork)}`;
  const mined = () => {
    if (!chain.mined) return null;
    const raw = chain.sends[0]!, tx = parseTransaction(raw);
    const at = { blockHash: hash(chain.registered), blockNumber: numberToHex(chain.registered), transactionIndex: "0x0", transactionHash: keccak256(raw) };
    return {
      transaction: { type: "0x2", hash: at.transactionHash, blockHash: at.blockHash, blockNumber: at.blockNumber,
        transactionIndex: "0x0", from: registrar.address, to: tx.to, input: tx.data, value: "0x0", nonce: "0x0",
        gas: numberToHex(tx.gas!), maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x0", chainId: "0x18c7" },
      receipt: { ...at, type: "0x2", from: registrar.address, to: tx.to, status: "0x1", contractAddress: null,
        gasUsed: "0xc350", cumulativeGasUsed: "0xc350", effectiveGasPrice: "0x1", logsBloom: "0x" + "0".repeat(512),
        logs: registrationLogs(chain.mined, at) },
    };
  };
  const client = createPublicClient({ transport: custom({ async request({ method, params }: { method: string; params?: any }) {
    if (method === "eth_chainId") return "0x18c7";
    if (method === "eth_getCode") return directoryV3Runtime;
    if (method === "eth_getTransactionCount") return "0x0";
    // The account validator accepts; the registration simulation returns nothing.
    if (method === "eth_call") return params[0].to ? "0x" : "0x01";
    if (method === "eth_sendRawTransaction") { chain.sends.push(params[0]); return keccak256(params[0]); }
    if (method === "eth_getTransactionReceipt") return mined()?.receipt ?? null;
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "safe" ? chain.safe : params[0] === "latest" ? chain.latest : BigInt(params[0]);
      const tx = n === chain.registered ? mined()?.transaction : undefined;
      return { number: numberToHex(n), hash: hash(n), timestamp: numberToHex(f.state.now), baseFeePerGas: "0x1",
        transactions: tx ? [params[1] ? tx : tx.hash] : [] };
    }
    throw Error("unexpected RPC " + method);
  } }, { retryCount: 0 }) });

  f.inputs.policy = { ...f.inputs.policy, registrar: registrarAddress, globalCeiling: "1000000" };
  const pinned = new Map<string, Uint8Array>();
  f.inputs.pinConfiguration = async ({ uri, bytes }) => { pinned.set(uri, bytes); };
  const runtime: HostedRuntime = {
    db: db as unknown as D1Database, policy: f.inputs.policy, client, now: () => f.state.now,
    registrar: { address: registrarAddress, signTransaction: (tx) => registrar.signTransaction(tx) },
    funder: { address: f.inputs.policy.funder, signTransaction: async () => assert.fail("unexpected funding") },
    readConfiguration: async (uri) => new Response(pinned.get(uri) as BodyInit),
  };
  const service = createHostedEnrollmentService(runtime);
  const requests: string[] = [], fail = { next: 0 };
  f.inputs.transport = async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path === "/status" && fail.next > 0) {
      fail.next--;
      return Response.json({ error: "hosted_unavailable" }, { status: 503 });
    }
    return service(new Request(String(url), { method: init!.method, headers: init!.headers, body: init!.body }));
  };
  const open = () => f.open({ settlementReadMs: READ_MS });
  let setup = await open();
  t.after(() => setup.settled());
  const act = (action: string, body: object = {}) => setup.send(action, { revision: setup.snapshot().revision, ...body });

  await act("prepare", { controller: "0x" + "4".repeat(40), publisher: "0x" + "5".repeat(40), noticeAccepted: true,
    communityAddress: { kind: "ens", name: "sound.eth" } });
  const prepared = await act("authorize", { signature: "0x01" });
  const id = (prepared.challenge as { message: { enrollmentId: Hex } }).message.enrollmentId;
  const enrollment = await loadEnrollment(runtime.db, id);
  assert.equal(enrollment.allowanceId, null);
  await redeemEnrollment(runtime.db, enrollment, f.state.now, { kind: "ordinary" });
  await executeHostedOperation(runtime, enrollment, "registration");
  chain.mined = enrollment;
  const view = await act("registration-status");
  assert.equal(view.enrollmentStep, "registered", "inclusion lets setup continue");

  const ledger = async () => {
    const [op] = await allOperations(runtime.db, id);
    const budget = await db.prepare("SELECT reserved,spent FROM spending_budgets").first<{ reserved: string; spent: string }>();
    return { state: op!.state, attempts: op!.attempts, ...budget };
  };
  const reads = () => requests.filter((path) => path === "/status").length;
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await done()) return true;
      await wait(READ_MS);
    }
    return false;
  };
  return {
    chain, fail, ledger, reads, requests, until, act, view,
    snapshot: () => setup.snapshot(),
    journal: () => readFile(f.journal, "utf8"),
    async restart() { await setup.settled(); setup = await open(); },
  };
}
const RESERVED = { state: "dispatched", attempts: 1, reserved: "100000", spent: "0" };
const SETTLED = { state: "consumed", attempts: 1, reserved: "0", spent: "100000" };

test("an unfunded included registration settles at safe without a page, a journal write or a second send", async (t) => {
  const f = await included(t);
  assert.deepEqual(await f.ledger(), RESERVED);
  const journal = await f.journal(), before = f.reads();
  assert(!journal.includes("settlementPending"), "the pending flag never enters the journal or installation draft");

  await wait(READ_MS * 5);
  assert.deepEqual(await f.ledger(), RESERVED, "nothing settles before safe");
  assert.equal(f.snapshot().busy, false);
  f.fail.next = 2;
  f.chain.safe = 72n;
  assert(await f.until(async () => (await f.ledger()).state === "consumed"), "the reservation must settle once safe");
  assert.deepEqual(await f.ledger(), SETTLED);
  assert(f.reads() > before);

  // Reads end with settlement, and none of them moved the operator's revision.
  await wait(READ_MS * 3);
  const settled = f.reads();
  await wait(READ_MS * 10);
  assert.equal(f.reads(), settled);
  assert.equal(await f.journal(), journal);
  assert.equal(f.snapshot().revision, f.view.revision);
  assert.equal(f.chain.sends.length, 1);
  assert(!f.requests.includes("/redeem") && !f.requests.includes("/initial-topup"));
  t.diagnostic(JSON.stringify({ sends: f.chain.sends.length, reads: settled, ...(await f.ledger()) }));
});

test("a restarted Wizard finishes the settlement it left behind", async (t) => {
  const f = await included(t);
  await f.restart();
  const journal = await f.journal();
  f.chain.safe = 72n;
  assert(await f.until(async () => (await f.ledger()).state === "consumed"), "the reservation must settle after a restart");
  assert.deepEqual(await f.ledger(), SETTLED);
  assert.equal(await f.journal(), journal);
  assert.equal(f.chain.sends.length, 1);
});

test("an unreachable registrar never blocks or stops setup", async (t) => {
  const f = await included(t);
  f.fail.next = Number.MAX_SAFE_INTEGER;
  await wait(READ_MS * 5);
  assert.equal(f.snapshot().enrollmentStep, "registered");
  assert.equal(f.snapshot().controllerAuthorized, true);
  assert.equal(f.snapshot().busy, false);
  f.fail.next = 0;
  assert.equal((await f.act("registration-status")).enrollmentStep, "registered", "the operator's revision is still current");
  assert.equal(f.chain.sends.length, 1);
});

test("the journal follows the same registration to a new block, then keeps the settled one", async (t) => {
  const f = await included(t);
  type Saved = { revision: number; enrollment: { operations: { state: string; transactionHash: Hex;
    receipt: { blockNumber: string; blockHash: Hex } }[] } };
  const saved = async () => JSON.parse(await f.journal()) as Saved;
  const first = await saved(), [before] = first.enrollment.operations, enrollment = f.chain.mined;
  assert(before);

  // The replacement chain has no registration yet. Setup keeps what it knows
  // and keeps asking, although nothing is reported as pending settlement.
  f.chain.mined = undefined;
  f.chain.fork = "c";
  const reads = f.reads();
  assert(await f.until(() => f.reads() > reads + 2));
  assert.deepEqual(await saved(), first);
  assert.deepEqual(await f.ledger(), RESERVED);

  f.chain.mined = enrollment;
  f.chain.registered = 73n;
  assert(await f.until(async () => (await saved()).enrollment.operations[0]!.receipt.blockNumber === "73"));
  const moved = await saved(), [after] = moved.enrollment.operations;
  assert.deepEqual({ ...after, receipt: null }, { ...before, receipt: null }, "only the receipt can change");
  assert.deepEqual({ ...moved, enrollment: null }, { ...first, enrollment: null });
  assert.equal(f.snapshot().revision, f.view.revision);

  f.chain.safe = 74n;
  assert(await f.until(async () => (await f.ledger()).state === "consumed"));
  assert.deepEqual(await f.ledger(), SETTLED);
  assert.deepEqual(await saved(), moved);
  assert.equal(f.chain.sends.length, 1);
  assert(!f.requests.includes("/redeem"));
});
